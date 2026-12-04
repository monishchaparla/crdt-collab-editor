/**
 * Seeded multi-replica simulation used by the convergence harness.
 * Pure and deterministic: the same seed always produces the same run.
 */
import { Doc, key, type Op } from './rga.ts';

/** mulberry32: tiny, fast, good enough for test scheduling. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SimOptions {
  replicas?: number;
  steps?: number;
}

export interface SimResult {
  seed: number;
  ok: boolean;
  error?: string;
  text: string;
  replicas: number;
  steps: number;
  stats: { inserts: number; deletes: number; delivered: number; duplicated: number; dropped: number; partitions: number };
}

interface Msg {
  from: number;
  to: number;
  ops: Op[];
}

export function simulate(seed: number, opts: SimOptions = {}): SimResult {
  const rand = prng(seed);
  const int = (n: number) => Math.floor(rand() * n);
  const n = opts.replicas ?? 2 + int(4);
  const steps = opts.steps ?? 200 + int(400);
  const docs = Array.from({ length: n }, (_, i) => new Doc(`r${i}`));
  let inflight: Msg[] = [];
  /** group[i] = partition side of replica i; messages only cross equal sides. */
  let group: number[] | null = null;
  const stats = { inserts: 0, deletes: 0, delivered: 0, duplicated: 0, dropped: 0, partitions: 0 };
  const deletedTargets = new Set<string>();
  const alphabet = 'abcdefghij ';

  const broadcast = (from: number, ops: Op[]) => {
    for (let to = 0; to < n; to++) if (to !== from) inflight.push({ from, to, ops });
  };
  const connected = (m: Msg) => !group || group[m.from] === group[m.to];

  for (let step = 0; step < steps; step++) {
    const r = rand();
    if (r < 0.45) {
      // local edit
      const i = int(n);
      const d = docs[i]!;
      if (d.length > 0 && rand() < 0.35) {
        const at = int(d.length);
        const ops = d.delete(at, Math.min(1 + int(3), d.length - at));
        for (const op of ops) if (op.t === 'd') deletedTargets.add(key(op.x));
        stats.deletes += ops.length;
        broadcast(i, ops);
      } else {
        let text = '';
        for (let k = 1 + int(4); k > 0; k--) text += alphabet[int(alphabet.length)];
        const ops = d.insert(int(d.length + 1), text);
        stats.inserts += ops.length;
        broadcast(i, ops);
      }
    } else if (r < 0.8) {
      // deliver a random (so: reordered) message
      const candidates = inflight.filter(connected);
      if (candidates.length) {
        const m = candidates[int(candidates.length)]!;
        inflight.splice(inflight.indexOf(m), 1);
        docs[m.to]!.apply(m.ops);
        stats.delivered++;
      }
    } else if (r < 0.87) {
      if (inflight.length) {
        inflight.push(inflight[int(inflight.length)]!);
        stats.duplicated++;
      }
    } else if (r < 0.93) {
      // drop; recovered by state-vector anti-entropy at heal time
      if (inflight.length) {
        inflight.splice(int(inflight.length), 1);
        stats.dropped++;
      }
    } else if (group) {
      group = null;
    } else {
      group = docs.map(() => int(2));
      stats.partitions++;
    }
  }

  // Heal: deliver everything still in flight, then anti-entropy until stable.
  group = null;
  for (const m of inflight) docs[m.to]!.apply(m.ops);
  inflight = [];
  for (let round = 0; round < n; round++) {
    for (const a of docs) for (const b of docs) if (a !== b) b.apply(a.opsSince(b.stateVector()));
  }

  const text = docs[0]!.toString();
  const base = { seed, text, replicas: n, steps, stats };
  const structure = docs[0]!.debugStructure();
  const sv = JSON.stringify(sortKeys(docs[0]!.stateVector()));
  for (const d of docs) {
    if (d.toString() !== text) return { ...base, ok: false, error: `text diverged at ${d.replica}` };
    if (d.debugStructure() !== structure) return { ...base, ok: false, error: `structure diverged at ${d.replica}` };
    if (JSON.stringify(sortKeys(d.stateVector())) !== sv) return { ...base, ok: false, error: `state vector diverged at ${d.replica}` };
    if (d.pendingCount !== 0) return { ...base, ok: false, error: `${d.pendingCount} ops stuck at ${d.replica}` };
  }
  if (text.length !== stats.inserts - deletedTargets.size)
    return { ...base, ok: false, error: `length ${text.length} != inserts ${stats.inserts} - deleted ${deletedTargets.size}` };
  return { ...base, ok: true };
}

function sortKeys(o: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
}
