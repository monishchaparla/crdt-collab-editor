/**
 * Serverless transport: peers are other tabs of the same browser, linked by a
 * BroadcastChannel. Same handshake as the server protocol (hello with a state
 * vector, reply with the missing ops), but every tab answers, so it is a mesh.
 * Used on the static deployment, where no sync server is running.
 */
import type { Change, ClientOptions, Doc, Id, Op, Peer, StateVector, Status, User } from '@cce/crdt';

type Msg =
  | { type: 'hello'; rid: string; sv: StateVector; user: User }
  | { type: 'sync'; to: string; ops: Op[]; sv: StateVector }
  | { type: 'ops'; ops: Op[] }
  | { type: 'presence'; rid: string; user: User; anchor: Id | null; head: Id | null }
  | { type: 'leave'; rid: string };

const PEER_TIMEOUT = 12000;

export class TabSync {
  readonly doc: Doc;
  readonly peers = new Map<string, Peer>();
  status: Status = 'offline';
  private ch: BroadcastChannel | null = null;
  private seen = new Map<string, number>();
  private presence: { anchor: Id | null; head: Id | null } = { anchor: null, head: null };
  private beat: ReturnType<typeof setInterval> | null = null;

  constructor(private opts: Omit<ClientOptions, 'url'>) {
    this.doc = opts.doc;
  }

  /** Tabs have no server to acknowledge; edits are "delivered" while connected. */
  get fullyAcked(): boolean {
    return this.status === 'online';
  }

  connect(): this {
    if (this.ch) return this;
    const ch = new BroadcastChannel(`cce:${this.opts.docId}`);
    this.ch = ch;
    ch.onmessage = (e) => this.handle(e.data as Msg);
    this.post({ type: 'hello', rid: this.doc.replica, sv: this.doc.stateVector(), user: this.opts.user });
    this.setStatus('online');
    this.sendPresence();
    this.beat = setInterval(() => {
      this.sendPresence();
      const now = Date.now();
      for (const [rid, t] of this.seen) {
        if (now - t > PEER_TIMEOUT) {
          this.seen.delete(rid);
          this.peers.delete(rid);
          this.opts.onPeers?.(this.peers);
        }
      }
    }, 4000);
    return this;
  }

  disconnect(): void {
    if (!this.ch) return;
    this.post({ type: 'leave', rid: this.doc.replica });
    this.ch.close();
    this.ch = null;
    if (this.beat) clearInterval(this.beat);
    this.peers.clear();
    this.seen.clear();
    this.opts.onPeers?.(this.peers);
    this.setStatus('offline');
  }

  send(ops: Op[]): Op[] {
    if (ops.length) this.post({ type: 'ops', ops });
    return ops;
  }

  setPresence(anchor: Id | null, head: Id | null): void {
    this.presence = { anchor, head };
    this.sendPresence();
  }

  private sendPresence(): void {
    this.post({ type: 'presence', rid: this.doc.replica, user: this.opts.user, ...this.presence });
  }

  private apply(ops: Op[]): void {
    const changes: Change[] = this.doc.apply(ops);
    if (changes.length) this.opts.onChange?.(changes, ops);
  }

  private handle(msg: Msg): void {
    switch (msg.type) {
      case 'hello':
        this.post({ type: 'sync', to: msg.rid, ops: this.doc.opsSince(msg.sv), sv: this.doc.stateVector() });
        this.sendPresence();
        break;
      case 'sync':
        if (msg.to !== this.doc.replica) break;
        this.apply(msg.ops);
        this.send(this.doc.opsSince(msg.sv)); // what that peer lacks, including our offline edits
        break;
      case 'ops':
        this.apply(msg.ops);
        break;
      case 'presence':
        this.seen.set(msg.rid, Date.now());
        this.peers.set(msg.rid, { rid: msg.rid, user: msg.user, anchor: msg.anchor, head: msg.head });
        this.opts.onPeers?.(this.peers);
        break;
      case 'leave':
        this.seen.delete(msg.rid);
        this.peers.delete(msg.rid);
        this.opts.onPeers?.(this.peers);
        break;
    }
  }

  private post(msg: Msg): void {
    this.ch?.postMessage(msg);
  }

  private setStatus(s: Status): void {
    if (s === this.status) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }
}
