/**
 * Sync client over the WebSocket protocol. Uses the global WebSocket, so it
 * runs unchanged in browsers and in Node >= 22 (tests, load tester).
 *
 * Unacknowledged local ops need no separate queue: they are exactly
 * doc.opsSince(serverSv), recomputed on every (re)connect.
 */
import { Doc, type Change, type Id, type Op, type StateVector } from './rga.ts';
import type { ServerMsg, User } from './protocol.ts';

export type Status = 'connecting' | 'online' | 'offline';

export interface Peer {
  rid: string;
  user: User;
  anchor: Id | null;
  head: Id | null;
}

export interface ClientOptions {
  url: string;
  docId: string;
  doc: Doc;
  user: User;
  onChange?: (changes: Change[], ops: Op[]) => void;
  onStatus?: (s: Status) => void;
  onPeers?: (peers: Map<string, Peer>) => void;
  onAck?: (sv: StateVector) => void;
  /** Auto-reconnect after an unexpected close (default true). */
  reconnect?: boolean;
}

export class SyncClient {
  readonly doc: Doc;
  readonly peers = new Map<string, Peer>();
  status: Status = 'offline';
  serverSv: StateVector = {};
  private ws: WebSocket | null = null;
  private wantOnline = false;
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private presence: { anchor: Id | null; head: Id | null } = { anchor: null, head: null };
  private synced: Promise<void> = Promise.resolve();
  private resolveSynced: (() => void) | null = null;

  constructor(private opts: ClientOptions) {
    this.doc = opts.doc;
  }

  /** Resolves after the next completed handshake. */
  whenSynced(): Promise<void> {
    return this.synced;
  }

  connect(): this {
    this.wantOnline = true;
    this.open();
    return this;
  }

  /** Go offline: close the socket and stay closed until connect(). */
  disconnect(): void {
    this.wantOnline = false;
    if (this.timer) clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.peers.clear();
    this.opts.onPeers?.(this.peers);
    this.setStatus('offline');
  }

  insert(index: number, text: string): Op[] {
    return this.send(this.doc.insert(index, text));
  }

  delete(index: number, length: number): Op[] {
    return this.send(this.doc.delete(index, length));
  }

  /** Send already-applied local ops (e.g. from an editor binding). */
  send(ops: Op[]): Op[] {
    if (ops.length && this.status === 'online') this.raw({ type: 'ops', ops });
    return ops;
  }

  setPresence(anchor: Id | null, head: Id | null): void {
    this.presence = { anchor, head };
    if (this.status === 'online') this.raw({ type: 'presence', anchor, head });
  }

  /** True when the server has acknowledged every local op. */
  get fullyAcked(): boolean {
    return this.doc.opsSince(this.serverSv).length === 0;
  }

  private open(): void {
    this.synced = new Promise((r) => (this.resolveSynced = r));
    this.setStatus('connecting');
    const ws = new WebSocket(this.opts.url);
    this.ws = ws;
    ws.onopen = () => {
      this.raw({ type: 'hello', doc: this.opts.docId, rid: this.doc.replica, sv: this.doc.stateVector(), user: this.opts.user });
    };
    ws.onmessage = (e) => {
      if (this.ws === ws) this.handle(JSON.parse(String(e.data)) as ServerMsg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.peers.clear();
      this.opts.onPeers?.(this.peers);
      this.setStatus('offline');
      if (this.wantOnline && this.opts.reconnect !== false) {
        const delay = Math.min(10000, 250 * 2 ** this.retry++);
        this.timer = setTimeout(() => this.wantOnline && this.open(), delay);
      }
    };
    ws.onerror = () => {}; // onclose follows
  }

  private handle(msg: ServerMsg): void {
    switch (msg.type) {
      case 'sync': {
        const changes = this.doc.apply(msg.ops);
        this.serverSv = msg.sv;
        this.retry = 0;
        this.setStatus('online');
        if (changes.length) this.opts.onChange?.(changes, msg.ops);
        const mine = this.doc.opsSince(msg.sv);
        if (mine.length) this.raw({ type: 'ops', ops: mine });
        this.raw({ type: 'presence', ...this.presence });
        this.resolveSynced?.();
        break;
      }
      case 'ops': {
        // The server relays only ops it has integrated, so it holds them.
        for (const op of msg.ops) if (op.id[1] > (this.serverSv[op.id[0]] ?? 0)) this.serverSv[op.id[0]] = op.id[1];
        const changes = this.doc.apply(msg.ops);
        if (changes.length) this.opts.onChange?.(changes, msg.ops);
        break;
      }
      case 'ack':
        for (const [r, n] of Object.entries(msg.sv)) if (n > (this.serverSv[r] ?? 0)) this.serverSv[r] = n;
        this.opts.onAck?.(msg.sv);
        break;
      case 'presence':
        this.peers.set(msg.rid, { rid: msg.rid, user: msg.user, anchor: msg.anchor, head: msg.head });
        this.opts.onPeers?.(this.peers);
        break;
      case 'leave':
        this.peers.delete(msg.rid);
        this.opts.onPeers?.(this.peers);
        break;
      case 'error':
        console.warn('server error:', msg.message);
        break;
    }
  }

  private raw(msg: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private setStatus(s: Status): void {
    if (s === this.status) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }
}
