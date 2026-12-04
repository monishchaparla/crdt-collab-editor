/**
 * Load harness speaking the real protocol. Spawns the sync server as its own
 * process, drives client swarms from this process, and ends every scenario
 * with a convergence hash check. Usage: npm run loadtest [-- --quick]
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem, release } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { Doc, SyncClient, prng, type Op } from '@cce/crdt';

const QUICK = process.argv.includes('--quick');
const scale = (n: number) => (QUICK ? Math.max(1, Math.round(n / 4)) : n);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = prng(7);

// ---- server process ---------------------------------------------------------

let server: ChildProcess | undefined;
let port = 0;
const dir = mkdtempSync(join(tmpdir(), 'cce-load-'));

async function startServer(): Promise<void> {
  port = 30000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], {
    env: { ...process.env, PORT: String(port), DB_PATH: join(dir, 'load.db') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  server = p;
  await new Promise<void>((r) => p.stdout!.on('data', (d) => String(d).includes('listening') && r()));
}

async function health(): Promise<{ rss: number; cpu: { user: number; system: number } }> {
  return (await fetch(`http://127.0.0.1:${port}/health`)).json();
}

// ---- latency bookkeeping ------------------------------------------------------

const sentAt = new Map<string, number>();
let samples: number[] = [];
let bytesIn = 0;

function makeClient(docId: string, name: string): SyncClient {
  return new SyncClient({
    url: `ws://127.0.0.1:${port}`,
    docId,
    doc: new Doc(name),
    user: { name, color: '#2f6fde' },
    reconnect: false,
    onChange: (_ch, ops: Op[]) => {
      const now = performance.now();
      for (const op of ops) {
        const t = sentAt.get(`${op.id[0]}:${op.id[1]}`);
        if (t !== undefined) samples.push(now - t);
        bytesIn += JSON.stringify(op).length;
      }
    },
  });
}

async function connectAll(cs: SyncClient[]): Promise<void> {
  await Promise.all(cs.map((c) => (c.connect(), c.whenSynced())));
}

function type(c: SyncClient, text: string): void {
  const at = Math.floor(rand() * (c.doc.length + 1));
  const now = performance.now();
  for (const op of c.insert(at, text)) sentAt.set(`${op.id[0]}:${op.id[1]}`, now);
}

async function converge(cs: SyncClient[], timeoutMs = 60000): Promise<{ ok: boolean; ms: number }> {
  const t0 = performance.now();
  const hash = (c: SyncClient) => createHash('sha1').update(c.doc.toString()).digest('hex');
  while (performance.now() - t0 < timeoutMs) {
    if (cs.every((c) => c.fullyAcked) && new Set(cs.map(hash)).size === 1) return { ok: true, ms: performance.now() - t0 };
    await sleep(20);
  }
  return { ok: false, ms: timeoutMs };
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const lat = () => ({ p50: +pct(samples, 50).toFixed(1), p95: +pct(samples, 95).toFixed(1), p99: +pct(samples, 99).toFixed(1), n: samples.length });

async function typing(cs: SyncClient[], cps: number, seconds: number): Promise<void> {
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const starts = cs.map((c) =>
    setTimeout(() => timers.push(setInterval(() => type(c, 'abcdefghij'[Math.floor(rand() * 10)]!), 1000 / cps)), rand() * (1000 / cps)),
  );
  await sleep(seconds * 1000);
  starts.forEach(clearTimeout);
  timers.forEach(clearInterval);
}

const results: Record<string, unknown> = {};
const close = (cs: SyncClient[]) => cs.forEach((c) => c.disconnect());

// ---- scenarios ---------------------------------------------------------------

async function fanOut(): Promise<void> {
  const rows = [];
  for (const n of QUICK ? [2, 16, 64] : [2, 8, 32, 64, 128]) {
    samples = [];
    bytesIn = 0;
    const cs = Array.from({ length: n }, (_, i) => makeClient(`fan${n}`, `f${n}x${i}`));
    await connectAll(cs);
    const h0 = await health();
    const secs = scale(8);
    await typing(cs, 5, secs);
    const conv = await converge(cs);
    const h1 = await health();
    const cpuSecs = (h1.cpu.user + h1.cpu.system - h0.cpu.user - h0.cpu.system) / 1e6;
    rows.push({
      clients: n,
      opsPerSecIn: n * 5,
      deliveriesPerSec: Math.round(samples.length / secs),
      ...lat(),
      serverCpuPct: +((cpuSecs / (secs + conv.ms / 1000)) * 100).toFixed(1),
      serverRssMB: +(h1.rss / 2 ** 20).toFixed(0),
      kbPerSecToClients: +(bytesIn / 1024 / secs).toFixed(0),
      converged: conv.ok,
    });
    console.log('fan-out', rows.at(-1));
    close(cs);
    await sleep(300);
  }
  results.fanOut = rows;
}

async function manyDocs(): Promise<void> {
  samples = [];
  const rooms = scale(50);
  const cs = Array.from({ length: rooms * 3 }, (_, i) => makeClient(`room${Math.floor(i / 3)}`, `m${i}`));
  await connectAll(cs);
  const h0 = await health();
  await typing(cs, 5, scale(8));
  const byRoom = Array.from({ length: rooms }, (_, r) => cs.slice(r * 3, r * 3 + 3));
  const conv = await Promise.all(byRoom.map((g) => converge(g)));
  const h1 = await health();
  results.manyDocs = { rooms, clients: cs.length, ...lat(), rssDeltaMB: +((h1.rss - h0.rss) / 2 ** 20).toFixed(1), converged: conv.every((c) => c.ok) };
  console.log('many docs', results.manyDocs);
  close(cs);
}

async function sustained(): Promise<void> {
  const cs = Array.from({ length: 20 }, (_, i) => makeClient('sustained', `s${i}`));
  await connectAll(cs);
  const windows = [];
  for (let w = 0; w < scale(6); w++) {
    samples = [];
    await typing(cs, 10, 10);
    const h = await health();
    windows.push({ window: w + 1, ...lat(), docChars: cs[0]!.doc.length, serverRssMB: +(h.rss / 2 ** 20).toFixed(0) });
    console.log('sustained', windows.at(-1));
  }
  const conv = await converge(cs);
  results.sustained = { clients: 20, cps: 10, windowSeconds: 10, windows, converged: conv.ok };
  close(cs);
}

async function burstPaste(): Promise<void> {
  samples = [];
  const cs = Array.from({ length: 10 }, (_, i) => makeClient('paste', `p${i}`));
  await connectAll(cs);
  const typingDone = typing(cs.slice(1), 2, 6);
  await sleep(2000);
  const size = 15000;
  const t0 = performance.now();
  cs[0]!.insert(cs[0]!.doc.length, 'x'.repeat(size)); // not timed per op: samples stay typing-only
  const pasteMs = performance.now() - t0;
  const bytes = JSON.stringify({ type: 'ops', ops: cs[0]!.doc.opsSince({}).slice(-size) }).length;
  const count = (c: SyncClient) => c.doc.toString().split('x').length - 1;
  while (!cs.every((c) => count(c) >= size)) await sleep(5);
  const propagateMs = performance.now() - t0;
  await typingDone;
  const conv = await converge(cs);
  results.burstPaste = {
    chars: size,
    messageKB: +(bytes / 1024).toFixed(0),
    localApplyMs: +pasteMs.toFixed(0),
    allClientsHaveItMs: +propagateMs.toFixed(0),
    typingLatencyDuring: lat(),
    converged: conv.ok,
  };
  console.log('burst paste', results.burstPaste);
  close(cs);
}

async function reconnectStorm(): Promise<void> {
  const n = scale(100);
  const cs = Array.from({ length: n }, (_, i) => makeClient('storm', `r${i}`));
  await connectAll(cs);
  type(cs[0]!, 'shared starting text for the storm');
  await converge(cs);
  cs.forEach((c) => c.disconnect());
  for (const c of cs) for (let k = 0; k < 50; k++) c.insert(Math.floor(rand() * (c.doc.length + 1)), 'o');
  const t0 = performance.now();
  await connectAll(cs);
  const conv = await converge(cs, 120000);
  results.reconnectStorm = { clients: n, offlineOpsEach: 50, catchUpMs: +(performance.now() - t0).toFixed(0), finalChars: cs[0]!.doc.length, converged: conv.ok };
  console.log('reconnect storm', results.reconnectStorm);
  close(cs);
}

async function coldLoad(): Promise<void> {
  const writer = makeClient('cold', 'w');
  await connectAll([writer]);
  const total = scale(40000);
  for (let i = 0; i < total / 1000; i++) {
    writer.insert(writer.doc.length, 'y'.repeat(1000));
    writer.delete(Math.floor(rand() * (writer.doc.length - 500)), 500);
    await sleep(350); // stay under the per-connection rate limit (5000 ops/s)
  }
  await converge([writer]);
  const tombstones = [...writer.doc.nodes()].filter((n) => n.deleted).length;
  writer.disconnect();
  await sleep(500); // room snapshots and unloads when empty
  const reader = makeClient('cold', 'rd');
  const t0 = performance.now();
  await connectAll([reader]);
  const ms = performance.now() - t0;
  results.coldLoad = {
    insertedChars: total,
    tombstones,
    visibleChars: reader.doc.length,
    loadAndSyncMs: +ms.toFixed(0),
    converged: reader.doc.toString() === writer.doc.toString(),
  };
  console.log('cold load', results.coldLoad);
  reader.disconnect();
}

// ---- Yjs baseline (in-process, same edit trace) --------------------------------

function yjsBaseline(): void {
  const N = 20000;
  const r = prng(99);
  const trace: Array<[number, string] | [number]> = [];
  let len = 0;
  for (let i = 0; i < N; i++) {
    if (len > 10 && r() < 0.2) {
      trace.push([Math.floor(r() * len)]);
      len--;
    } else {
      trace.push([Math.floor(r() * (len + 1)), 'abcdefghij'[Math.floor(r() * 10)]!]);
      len++;
    }
  }
  const mem = () => {
    (globalThis as { gc?: () => void }).gc?.();
    return process.memoryUsage().heapUsed;
  };

  const m0 = mem();
  let t = performance.now();
  const ours = new Doc('a');
  const ops: Op[] = [];
  for (const e of trace) ops.push(...(e.length === 2 ? ours.insert(e[0], e[1]) : ours.delete(e[0], 1)));
  const oursLocal = performance.now() - t;
  const oursHeap = mem() - m0;
  t = performance.now();
  const ours2 = new Doc('b');
  ours2.apply(ops);
  const oursRemote = performance.now() - t;
  const oursBytes = JSON.stringify(ops).length;

  const m1 = mem();
  t = performance.now();
  const y = new Y.Doc();
  const text = y.getText('t');
  for (const e of trace) {
    if (e.length === 2) text.insert(e[0], e[1]);
    else text.delete(e[0], 1);
  }
  const yLocal = performance.now() - t;
  const yHeap = mem() - m1;
  const update = Y.encodeStateAsUpdate(y);
  t = performance.now();
  const y2 = new Y.Doc();
  Y.applyUpdate(y2, update);
  const yRemote = performance.now() - t;

  results.yjsBaseline = {
    trace: `${N} single-character edits at random positions (~20% deletes), one author`,
    ours: {
      localMs: +oursLocal.toFixed(0),
      remoteApplyMs: +oursRemote.toFixed(0),
      wireKB: +(oursBytes / 1024).toFixed(0),
      heapMB: +(oursHeap / 2 ** 20).toFixed(1),
      sameText: ours2.toString() === ours.toString(),
    },
    yjs: {
      localMs: +yLocal.toFixed(0),
      remoteApplyMs: +yRemote.toFixed(0),
      wireKB: +(update.length / 1024).toFixed(0),
      heapMB: +(yHeap / 2 ** 20).toFixed(1),
      sameText: y2.getText('t').toString() === text.toString(),
    },
  };
  console.log('yjs baseline', JSON.stringify(results.yjsBaseline));
}

// ---- run --------------------------------------------------------------------------

try {
  yjsBaseline();
  await startServer();
  await fanOut();
  await manyDocs();
  await sustained();
  await burstPaste();
  await reconnectStorm();
  await coldLoad();
  results.machine = {
    cpu: cpus()[0]?.model.trim(),
    threads: cpus().length,
    ramGB: Math.round(totalmem() / 2 ** 30),
    os: `${process.platform} ${release()}`,
    node: process.version,
    quick: QUICK,
  };
  const out = join('tools', 'loadtest', QUICK ? 'results-quick.json' : 'results.json');
  writeFileSync(out, JSON.stringify(results, null, 2) + '\n');
  console.log(`wrote ${out}`);
} finally {
  server?.kill('SIGKILL');
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
