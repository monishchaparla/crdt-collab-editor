import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Doc, SyncClient } from '@cce/crdt';
import { startServer, type SyncServer } from '../src/server.ts';
import { SqliteStorage } from '../src/storage.ts';

const waitFor = async (cond: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function server(dbPath = ':memory:', extra: Partial<Parameters<typeof startServer>[0]> = {}): Promise<SyncServer> {
  const s = await startServer({ port: 0, storage: new SqliteStorage(dbPath), ...extra });
  cleanup.push(() => s.close().catch(() => {}));
  return s;
}

function client(port: number, rid: string, docId = 'doc1', doc = new Doc(rid)): SyncClient {
  const c = new SyncClient({ url: `ws://127.0.0.1:${port}`, docId, doc, user: { name: rid, color: '#e4572e' } });
  cleanup.push(() => c.disconnect());
  return c.connect();
}

const tmpDb = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cce-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'test.db');
};

describe('sync server', () => {
  it('two clients converge through the server', async () => {
    const s = await server();
    const a = client(s.port, 'a');
    const b = client(s.port, 'b');
    await Promise.all([a.whenSynced(), b.whenSynced()]);
    a.insert(0, 'hello');
    await waitFor(() => b.doc.toString() === 'hello');
    b.insert(5, ' world');
    a.insert(0, '> ');
    await waitFor(() => a.doc.toString() === b.doc.toString() && a.doc.length === 13);
    expect(a.doc.toString()).toBe('> hello world');
    await waitFor(() => a.fullyAcked && b.fullyAcked);
  });

  it('offline edits merge on reconnect via the state-vector handshake', async () => {
    const s = await server();
    const a = client(s.port, 'a');
    const b = client(s.port, 'b');
    await Promise.all([a.whenSynced(), b.whenSynced()]);
    a.insert(0, 'shared base');
    await waitFor(() => b.doc.length === 11);
    b.disconnect();
    b.insert(0, 'B:'); // offline, same region as A's edit
    a.insert(0, 'A:');
    a.delete(4, 3);
    expect(b.status).toBe('offline');
    b.connect();
    await b.whenSynced();
    await waitFor(() => a.doc.toString() === b.doc.toString() && a.doc.length === 12);
    expect(a.doc.debugStructure()).toBe(b.doc.debugStructure());
  });

  it('offline edits survive a page reload (new replica id) and merge', async () => {
    const s = await server();
    const a = client(s.port, 'a');
    const b = client(s.port, 'b');
    await Promise.all([a.whenSynced(), b.whenSynced()]);
    a.insert(0, 'base text');
    await waitFor(() => b.doc.length === 9);
    b.disconnect();
    b.insert(4, ' offline'); // never sent
    a.insert(0, 'online ');
    // "Reload": what store.ts does, merging the stored snapshot into a fresh replica id.
    const stored = JSON.parse(JSON.stringify(b.doc.snapshot()));
    const fresh = new Doc('b2');
    fresh.apply(Doc.fromSnapshot('tmp', stored).opsSince({}));
    const b2 = client(s.port, 'b2', 'doc1', fresh);
    await b2.whenSynced();
    await waitFor(() => a.doc.toString() === b2.doc.toString() && a.doc.length === 24);
    expect(a.doc.toString()).toBe('online base offline text');
    await waitFor(() => b2.fullyAcked);
  });

  it('relays presence and cleans it up on disconnect', async () => {
    const s = await server();
    const a = client(s.port, 'a');
    const b = client(s.port, 'b');
    await Promise.all([a.whenSynced(), b.whenSynced()]);
    a.insert(0, 'abc');
    await waitFor(() => b.doc.length === 3);
    a.setPresence(a.doc.anchorAt(2), a.doc.anchorAt(2));
    await waitFor(() => b.peers.get('a')?.anchor?.[1] === 2);
    expect(b.doc.indexOf(b.peers.get('a')!.anchor)).toBe(2);
    a.disconnect();
    await waitFor(() => !b.peers.has('a'));
  });

  it('rejects malformed messages and enforces the rate limit', async () => {
    const s = await server(':memory:', { opsPerSecond: 10 });
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}`);
    const closed = new Promise<number>((r) => (ws.onclose = (e) => r(e.code)));
    await new Promise((r) => (ws.onopen = r));
    ws.send('{"type":"ops","ops":[{"t":"x"}]}');
    expect(await closed).toBe(1008);

    const a = client(s.port, 'a');
    await a.whenSynced();
    a.insert(0, 'x'.repeat(100)); // 100 ops > burst of 40
    await waitFor(() => a.status !== 'online');
  });

  it('document survives a graceful restart; load = snapshot + tail', async () => {
    const db = tmpDb();
    let s = await server(db, { snapshotEvery: 10 });
    const a = client(s.port, 'a');
    await a.whenSynced();
    a.insert(0, 'persist me please');
    await waitFor(() => a.fullyAcked);
    a.disconnect();
    await s.close();
    s = await server(db);
    const b = client(s.port, 'b');
    await b.whenSynced();
    expect(b.doc.toString()).toBe('persist me please');
  });

  it('snapshot-then-replay equals full replay', () => {
    const src = new Doc('w');
    src.insert(0, 'the quick brown fox');
    src.delete(4, 6);
    src.insert(4, 'slow ');
    const ops = src.opsSince({});
    const full = new SqliteStorage();
    full.append('d', ops);
    const snap = new SqliteStorage();
    const upto = snap.append('d', ops.slice(0, 12));
    const partial = new Doc('server');
    partial.apply(ops.slice(0, 12));
    snap.saveSnapshot('d', upto, partial.snapshot());
    snap.append('d', ops.slice(12));
    const replay = (st: SqliteStorage) => {
      const { snapshot, ops: tail } = st.load('d');
      const d = snapshot ? Doc.fromSnapshot('x', snapshot) : new Doc('x');
      d.apply(tail);
      return `${d.toString()}|${d.debugStructure()}`;
    };
    expect(replay(snap)).toBe(replay(full));
    expect(snap.load('d').ops).toHaveLength(ops.length - 12);
  });

  it('kill -9 mid-session loses no acknowledged op', async () => {
    const db = tmpDb();
    const port = 20000 + Math.floor(Math.random() * 20000);
    const spawnServer = () => {
      const p = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], {
        env: { ...process.env, PORT: String(port), DB_PATH: db },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const ready = new Promise<void>((r) => p.stdout!.on('data', (d) => String(d).includes('listening') && r()));
      const exited = new Promise((r) => p.once('exit', r));
      return { p, ready, kill: () => (p.kill('SIGKILL'), exited) };
    };
    const first = spawnServer();
    cleanup.push(first.kill);
    await first.ready;
    const user = { name: 'a', color: '#000000' };
    const a = new SyncClient({ url: `ws://127.0.0.1:${port}`, docId: 'k', doc: new Doc('a'), user, reconnect: false });
    a.connect();
    await a.whenSynced();
    a.insert(0, 'acked text');
    await waitFor(() => a.fullyAcked);
    const ackedText = a.doc.toString();
    a.insert(ackedText.length, '+maybe'); // may or may not land before the kill
    await first.kill();

    const second = spawnServer();
    cleanup.push(second.kill);
    await second.ready;
    const b = new SyncClient({ url: `ws://127.0.0.1:${port}`, docId: 'k', doc: new Doc('b'), user, reconnect: false });
    b.connect();
    await b.whenSynced();
    expect(b.doc.toString().startsWith(ackedText)).toBe(true);
    b.disconnect();
  });
});
