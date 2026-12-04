/**
 * RGA (Replicated Growable Array) sequence CRDT for plain text.
 *
 * Every character is a node with a unique id (replica, seq). `seq` counts the
 * ops of one replica contiguously (1, 2, 3...), which is what makes state
 * vectors work. Ordering uses a separate Lamport clock `l` so that a node is
 * always "newer" than every node its author had seen when creating it.
 *
 * Insert rule: place the node right after its origin, skipping over any
 * following nodes that are newer (higher (l, replica)). Deletes keep the node
 * as a tombstone so later ops that reference it still resolve.
 */

export type Id = readonly [replica: string, seq: number];

export interface InsertOp {
  t: 'i';
  id: Id;
  l: number;
  /** Character this one was typed after; null = start of document. */
  o: Id | null;
  c: string;
}

export interface DeleteOp {
  t: 'd';
  id: Id;
  l: number;
  /** Node being deleted. */
  x: Id;
}

export type Op = InsertOp | DeleteOp;

/** Highest contiguous seq integrated per replica. */
export type StateVector = Record<string, number>;

/** Effect of integrating an op, in visible-text coordinates (for editors). */
export type Change = { t: 'ins'; index: number; text: string } | { t: 'del'; index: number; length: number };

interface Node {
  id: Id;
  l: number;
  origin: Id | null;
  ch: string;
  deleted: boolean;
  next: Node | null;
  prev: Node | null;
}

export interface Snapshot {
  v: 1;
  /** Nodes in document order, tombstones included. */
  nodes: Array<[replica: string, seq: number, l: number, origin: Id | null, ch: string, deleted: 0 | 1]>;
  dels: DeleteOp[];
}

export const key = (id: Id): string => `${id[0]}:${id[1]}`;

/** Total order on nodes: Lamport first, replica id as tie-break. */
const newer = (aL: number, aR: string, bL: number, bR: string): boolean => aL > bL || (aL === bL && aR > bR);

export class Doc {
  readonly replica: string;
  private head: Node;
  private index = new Map<string, Node>();
  private dels: DeleteOp[] = [];
  private delKeys = new Set<string>();
  private sv: StateVector = {};
  private clock = 0;
  /** Ops waiting for their author's previous op or for their origin/target. */
  private pending = new Map<string, Op>();
  private visible = 0;
  /** Visible index of the most recently inserted node; makes runs O(1) per char. */
  private lastIns: { node: Node; index: number } | null = null;

  constructor(replica: string) {
    if (!replica || replica.includes(':')) throw new Error('replica id must be non-empty and contain no ":"');
    this.replica = replica;
    this.head = { id: ['', 0], l: 0, origin: null, ch: '', deleted: true, next: null, prev: null };
  }

  get length(): number {
    return this.visible;
  }

  toString(): string {
    let s = '';
    for (let n = this.head.next; n; n = n.next) if (!n.deleted) s += n.ch;
    return s;
  }

  stateVector(): StateVector {
    return { ...this.sv };
  }

  /** Number of ops held back waiting for dependencies. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** Discard buffered ops (used by the server to cap memory from bad peers). */
  clearPending(): void {
    this.pending.clear();
  }

  // ---- local edits -------------------------------------------------------

  insert(index: number, text: string): InsertOp[] {
    if (index < 0 || index > this.visible) throw new RangeError(`insert index ${index} out of range`);
    const ops: InsertOp[] = [];
    let origin = index === 0 ? null : this.nodeAtVisible(index - 1).id;
    for (const ch of text.split('')) {
      const op: InsertOp = { t: 'i', id: this.nextId(), l: ++this.clock, o: origin, c: ch };
      this.integrate(op);
      ops.push(op);
      origin = op.id;
    }
    return ops;
  }

  delete(index: number, length = 1): DeleteOp[] {
    if (index < 0 || length < 0 || index + length > this.visible) throw new RangeError('delete range out of range');
    const targets: Id[] = [];
    let n = length > 0 ? this.nodeAtVisible(index) : null;
    while (n && targets.length < length) {
      if (!n.deleted) targets.push(n.id);
      n = n.next;
    }
    return targets.map((x) => {
      const op: DeleteOp = { t: 'd', id: this.nextId(), l: ++this.clock, x };
      this.integrate(op);
      return op;
    });
  }

  // ---- remote ops --------------------------------------------------------

  /**
   * Integrate remote ops in any order. Duplicates are ignored; ops whose
   * dependencies are missing are buffered and retried when they arrive.
   */
  apply(ops: readonly Op[]): Change[] {
    const changes: Change[] = [];
    for (const op of ops) {
      if (this.has(op.id) || this.pending.has(key(op.id))) continue;
      this.pending.set(key(op.id), op);
    }
    // Drain: keep integrating ready ops until nothing changes.
    let progress = true;
    while (progress && this.pending.size) {
      progress = false;
      for (const [k, op] of this.pending) {
        if (!this.ready(op)) continue;
        this.pending.delete(k);
        const ch = this.integrate(op);
        if (ch) changes.push(ch);
        progress = true;
      }
    }
    return changes;
  }

  /** True once the op with this id has been integrated. */
  has(id: Id): boolean {
    return (this.sv[id[0]] ?? 0) >= id[1];
  }

  /** Ops this replica has that a peer with `sv` lacks, in a causal order. */
  opsSince(sv: StateVector): Op[] {
    const out: Op[] = [];
    const missing = (id: Id) => id[1] > (sv[id[0]] ?? 0);
    for (let n = this.head.next; n; n = n.next) {
      if (missing(n.id)) out.push({ t: 'i', id: n.id, l: n.l, o: n.origin, c: n.ch });
    }
    for (const d of this.dels) if (missing(d.id)) out.push(d);
    // Lamport order respects causality: origins, targets and an author's earlier ops all have lower l.
    return out.sort((a, b) => a.l - b.l || (a.id[0] < b.id[0] ? -1 : a.id[0] > b.id[0] ? 1 : a.id[1] - b.id[1]));
  }

  // ---- cursors -----------------------------------------------------------

  /** Stable anchor for a caret at `index`: id of the character before it (null = start). */
  anchorAt(index: number): Id | null {
    if (index <= 0) return null;
    return this.nodeAtVisible(Math.min(index, this.visible) - 1).id;
  }

  /** Current caret index for an anchor; follows the text, survives deletes. */
  indexOf(anchor: Id | null): number {
    if (!anchor) return 0;
    const target = this.index.get(key(anchor));
    if (!target) return 0;
    let i = 0;
    for (let n = this.head.next; n; n = n.next) {
      if (!n.deleted) i++;
      if (n === target) return i; // tombstone: caret sits where it was
    }
    return 0;
  }

  // ---- snapshots ---------------------------------------------------------

  snapshot(): Snapshot {
    const nodes: Snapshot['nodes'] = [];
    for (let n = this.head.next; n; n = n.next) nodes.push([n.id[0], n.id[1], n.l, n.origin, n.ch, n.deleted ? 1 : 0]);
    return { v: 1, nodes, dels: [...this.dels] };
  }

  static fromSnapshot(replica: string, snap: Snapshot): Doc {
    const doc = new Doc(replica);
    let prev = doc.head;
    for (const [r, s, l, origin, ch, deleted] of snap.nodes) {
      const node: Node = { id: [r, s], l, origin, ch, deleted: deleted === 1, next: null, prev };
      prev.next = node;
      prev = node;
      doc.index.set(key(node.id), node);
      doc.bump(node.id, l);
      if (!node.deleted) doc.visible++;
    }
    for (const d of snap.dels) {
      doc.dels.push(d);
      doc.delKeys.add(key(d.id));
      doc.bump(d.id, d.l);
    }
    return doc;
  }

  /** Internal order including tombstones, for convergence checks. */
  debugStructure(): string {
    const parts: string[] = [];
    for (let n = this.head.next; n; n = n.next) parts.push(`${key(n.id)}${n.deleted ? '~' : ''}`);
    return parts.join(',');
  }

  /** All nodes in document order, tombstones included, for the inspector UI. */
  *nodes(): Generator<{ id: Id; ch: string; deleted: boolean; l: number }> {
    for (let n = this.head.next; n; n = n.next) yield { id: n.id, ch: n.ch, deleted: n.deleted, l: n.l };
  }

  // ---- internals ---------------------------------------------------------

  private nextId(): Id {
    return [this.replica, (this.sv[this.replica] ?? 0) + 1];
  }

  private bump(id: Id, l: number): void {
    if (id[1] > (this.sv[id[0]] ?? 0)) this.sv[id[0]] = id[1];
    if (l > this.clock) this.clock = l;
  }

  private ready(op: Op): boolean {
    if ((this.sv[op.id[0]] ?? 0) !== op.id[1] - 1) return false; // per-author FIFO
    const dep = op.t === 'i' ? op.o : op.x;
    return dep === null || this.index.has(key(dep));
  }

  private nodeAtVisible(index: number): Node {
    let i = 0;
    for (let n = this.head.next; n; n = n.next) {
      if (n.deleted) continue;
      if (i === index) return n;
      i++;
    }
    throw new RangeError(`no character at ${index}`);
  }

  private visibleIndexOf(node: Node): number {
    let i = 0;
    for (let n = this.head.next; n && n !== node; n = n.next) if (!n.deleted) i++;
    return i;
  }

  /** Apply a causally-ready op. Returns the visible change, if any. */
  private integrate(op: Op): Change | null {
    this.bump(op.id, op.l);
    if (op.t === 'd') {
      if (this.delKeys.has(key(op.id))) return null;
      this.dels.push(op);
      this.delKeys.add(key(op.id));
      const target = this.index.get(key(op.x))!;
      if (target.deleted) return null; // concurrent delete of the same char
      const index = this.visibleIndexOf(target);
      target.deleted = true;
      this.lastIns = null;
      this.visible--;
      return { t: 'del', index, length: 1 };
    }
    const k = key(op.id);
    if (this.index.has(k)) return null;
    let left = op.o ? this.index.get(key(op.o))! : this.head;
    // Skip newer siblings and their subtrees: every descendant is newer than its ancestor.
    while (left.next && newer(left.next.l, left.next.id[0], op.l, op.id[0])) left = left.next;
    const node: Node = { id: op.id, l: op.l, origin: op.o, ch: op.c, deleted: false, next: left.next, prev: left };
    if (left.next) left.next.prev = node;
    left.next = node;
    this.index.set(k, node);
    this.visible++;
    // left is the previous node in the list; if it is the last insert (still visible), we know its index.
    const index = this.lastIns?.node === left ? this.lastIns.index + 1 : this.visibleIndexOf(node);
    this.lastIns = { node, index };
    return { t: 'ins', index, text: op.c };
  }
}
