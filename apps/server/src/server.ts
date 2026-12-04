/**
 * Sync server: per-document rooms, state-vector handshake, op relay with acks,
 * presence fan-out, durable op log. It is a relay and persistence point; all
 * merging is done by the same CRDT the clients run.
 */
import { createServer as createHttp, type IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { Doc, LIMITS, parseClientMsg, type Id, type Op, type ServerMsg, type User } from '@cce/crdt';
import type { Storage } from './storage.ts';

export interface ServerOptions {
  port?: number;
  storage: Storage;
  /** Snapshot a document after this many logged ops (default 500). */
  snapshotEvery?: number;
  /** Allowed Origin headers; empty = allow any. */
  allowedOrigins?: string[];
  /** Ops allowed per second per connection (token bucket, burst = 4x). */
  opsPerSecond?: number;
  heartbeatMs?: number;
  log?: (msg: string) => void;
}

interface Conn {
  ws: WebSocket;
  room: Room | null;
  rid: string;
  user: User | null;
  anchor: Id | null;
  head: Id | null;
  alive: boolean;
  tokens: number;
  lastRefill: number;
}

interface Room {
  id: string;
  doc: Doc;
  conns: Set<Conn>;
  lastSeq: number;
  sinceSnapshot: number;
}

const MAX_PENDING = 50_000;

export interface SyncServer {
  port: number;
  rooms: Map<string, Room>;
  close(): Promise<void>;
}

export async function startServer(opts: ServerOptions): Promise<SyncServer> {
  const { storage } = opts;
  const snapshotEvery = opts.snapshotEvery ?? 500;
  const rate = opts.opsPerSecond ?? 5000;
  const log = opts.log ?? (() => {});
  const rooms = new Map<string, Room>();
  const conns = new Map<WebSocket, Conn>();

  const http = createHttp((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const { rss, heapUsed } = process.memoryUsage();
      res.end(JSON.stringify({ ok: true, rooms: rooms.size, rss, heapUsed, cpu: process.cpuUsage() }));
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    server: http,
    maxPayload: LIMITS.maxMessageBytes,
    verifyClient: ({ req }: { req: IncomingMessage }) =>
      !opts.allowedOrigins?.length || opts.allowedOrigins.includes(req.headers.origin ?? ''),
  });

  function loadRoom(id: string): Room {
    let room = rooms.get(id);
    if (room) return room;
    const stored = storage.load(id);
    const doc = stored.snapshot ? Doc.fromSnapshot('server', stored.snapshot) : new Doc('server');
    doc.apply(stored.ops);
    room = { id, doc, conns: new Set(), lastSeq: stored.lastSeq, sinceSnapshot: stored.ops.length };
    rooms.set(id, room);
    log(`room ${id} loaded: ${doc.length} chars, ${stored.ops.length} tail ops`);
    return room;
  }

  function snapshot(room: Room): void {
    if (room.sinceSnapshot === 0) return;
    storage.saveSnapshot(room.id, room.lastSeq, room.doc.snapshot());
    room.sinceSnapshot = 0;
  }

  const send = (c: Conn, msg: ServerMsg) => {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(msg));
  };
  const broadcast = (room: Room, from: Conn | null, msg: ServerMsg) => {
    const data = JSON.stringify(msg);
    for (const c of room.conns) if (c !== from && c.ws.readyState === c.ws.OPEN) c.ws.send(data);
  };
  const fail = (c: Conn, message: string) => {
    send(c, { type: 'error', message });
    c.ws.close(1008, message);
  };

  function takeTokens(c: Conn, n: number): boolean {
    const now = Date.now();
    c.tokens = Math.min(rate * 4, c.tokens + ((now - c.lastRefill) / 1000) * rate);
    c.lastRefill = now;
    if (c.tokens < n) return false;
    c.tokens -= n;
    return true;
  }

  function integrate(c: Conn, room: Room, ops: Op[]): void {
    const before = room.doc.stateVector();
    room.doc.apply(ops);
    if (room.doc.pendingCount > MAX_PENDING) {
      room.doc.clearPending();
      return fail(c, 'too many ops with missing dependencies');
    }
    const fresh = room.doc.opsSince(before);
    if (fresh.length) {
      // Persist before acking: an acked op is never lost.
      room.lastSeq = storage.append(room.id, fresh);
      room.sinceSnapshot += fresh.length;
      broadcast(room, c, { type: 'ops', ops: fresh });
      if (room.sinceSnapshot >= snapshotEvery) snapshot(room);
    }
    send(c, { type: 'ack', sv: room.doc.stateVector() });
  }

  wss.on('connection', (ws) => {
    const c: Conn = { ws, room: null, rid: '', user: null, anchor: null, head: null, alive: true, tokens: rate * 4, lastRefill: Date.now() };
    conns.set(ws, c);
    ws.on('pong', () => (c.alive = true));
    ws.on('message', (data, isBinary) => {
      if (isBinary) return fail(c, 'binary frames not supported');
      const msg = parseClientMsg(data.toString());
      if (!msg) return fail(c, 'invalid message');
      if (!takeTokens(c, msg.type === 'ops' ? Math.max(1, msg.ops.length) : 1)) return fail(c, 'rate limit exceeded');
      if (msg.type === 'hello') {
        if (c.room) return fail(c, 'already joined');
        const room = loadRoom(msg.doc);
        c.room = room;
        c.rid = msg.rid;
        c.user = msg.user;
        room.conns.add(c);
        send(c, { type: 'sync', ops: room.doc.opsSince(msg.sv), sv: room.doc.stateVector() });
        for (const p of room.conns) {
          if (p !== c && p.user) send(c, { type: 'presence', rid: p.rid, user: p.user, anchor: p.anchor, head: p.head });
        }
        return;
      }
      const room = c.room;
      if (!room) return fail(c, 'hello first');
      if (msg.type === 'ops') return integrate(c, room, msg.ops);
      c.anchor = msg.anchor;
      c.head = msg.head;
      broadcast(room, c, { type: 'presence', rid: c.rid, user: c.user!, anchor: c.anchor, head: c.head });
    });
    ws.on('close', () => {
      conns.delete(ws);
      const room = c.room;
      if (!room) return;
      room.conns.delete(c);
      broadcast(room, null, { type: 'leave', rid: c.rid });
      if (room.conns.size === 0) {
        snapshot(room);
        rooms.delete(room.id);
      }
    });
  });

  // Presence cleanup for silently dropped connections.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      const c = conns.get(ws);
      if (!c) continue;
      if (!c.alive) {
        ws.terminate();
        continue;
      }
      c.alive = false;
      ws.ping();
    }
  }, opts.heartbeatMs ?? 15000);

  await new Promise<void>((resolve) => http.listen(opts.port ?? 0, resolve));
  const addr = http.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  log(`sync server listening on :${port}`);

  return {
    port,
    rooms,
    close: async () => {
      clearInterval(heartbeat);
      for (const room of rooms.values()) snapshot(room);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => http.close(() => r()));
      storage.close();
    },
  };
}
