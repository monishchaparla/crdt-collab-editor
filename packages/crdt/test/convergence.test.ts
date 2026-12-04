import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Doc, simulate, type Op } from '../src/index.ts';

/** Seeds per CI run. The large soak run is recorded in docs/convergence-results.md. */
const SEEDS = Number(process.env.SIM_SEEDS ?? 300);

describe('randomised convergence harness', () => {
  it(`converges for ${SEEDS} seeds (reorder, duplicate, drop, partition)`, () => {
    const failures = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = simulate(seed);
      if (!r.ok) failures.push(`seed ${seed}: ${r.error}`);
    }
    expect(failures).toEqual([]);
  });

  it('is deterministic for a seed', () => {
    expect(simulate(42)).toEqual(simulate(42));
  });
});

// ---- property-based checks ------------------------------------------------

type Edit = { replica: number; ins: boolean; pos: number; text: string; len: number };
const editArb = fc.record({
  replica: fc.nat(2),
  ins: fc.boolean(),
  pos: fc.nat(50),
  text: fc.string({ minLength: 1, maxLength: 4 }),
  len: fc.integer({ min: 1, max: 3 }),
});

/** Apply edits locally on three isolated replicas; return each replica's ops. */
function concurrentOps(edits: Edit[]): Op[][] {
  const docs = [new Doc('a'), new Doc('b'), new Doc('c')];
  const out: Op[][] = [[], [], []];
  for (const e of edits) {
    const d = docs[e.replica]!;
    if (e.ins || d.length === 0) out[e.replica]!.push(...d.insert(e.pos % (d.length + 1), e.text));
    else {
      const at = e.pos % d.length;
      out[e.replica]!.push(...d.delete(at, Math.min(e.len, d.length - at)));
    }
  }
  return out;
}

const state = (d: Doc) => `${d.toString()}|${d.debugStructure()}`;

describe('CRDT properties (fast-check)', () => {
  it('idempotence: applying ops twice equals once', () => {
    fc.assert(
      fc.property(fc.array(editArb, { maxLength: 30 }), (edits) => {
        const ops = concurrentOps(edits).flat();
        const once = new Doc('x');
        once.apply(ops);
        const twice = new Doc('y');
        twice.apply(ops);
        twice.apply(ops);
        expect(state(twice)).toBe(state(once));
      }),
    );
  });

  it('commutativity: concurrent op sets in either order give the same state', () => {
    fc.assert(
      fc.property(fc.array(editArb, { maxLength: 30 }), (edits) => {
        const [a, b] = concurrentOps(edits);
        const x = new Doc('x');
        x.apply(a!);
        x.apply(b!);
        const y = new Doc('y');
        y.apply(b!);
        y.apply(a!);
        expect(state(x)).toBe(state(y));
      }),
    );
  });

  it('any delivery order (shuffled ops) converges thanks to causal buffering', () => {
    fc.assert(
      fc.property(fc.array(editArb, { maxLength: 30 }), fc.integer(), (edits, salt) => {
        const ops = concurrentOps(edits).flat();
        const shuffled = [...ops].sort((p, q) => ((p.l * 31 + salt) % 7) - ((q.l * 31 + salt) % 7));
        const x = new Doc('x');
        x.apply(ops);
        const y = new Doc('y');
        for (const op of shuffled) y.apply([op]);
        expect(state(y)).toBe(state(x));
        expect(y.pendingCount).toBe(0);
      }),
    );
  });

  it('three-way merge order independence', () => {
    fc.assert(
      fc.property(fc.array(editArb, { maxLength: 30 }), (edits) => {
        const sets = concurrentOps(edits);
        const orders = [
          [0, 1, 2],
          [2, 0, 1],
          [1, 2, 0],
        ];
        const states = orders.map((o) => {
          const d = new Doc('m');
          for (const i of o) d.apply(sets[i]!);
          return state(d);
        });
        expect(new Set(states).size).toBe(1);
      }),
    );
  });

  it('snapshot round-trip then further editing still converges', () => {
    fc.assert(
      fc.property(fc.array(editArb, { maxLength: 20 }), fc.array(editArb, { maxLength: 10 }), (before, after) => {
        const ops = concurrentOps(before).flat();
        const live = new Doc('live');
        live.apply(ops);
        const restored = Doc.fromSnapshot('rest', JSON.parse(JSON.stringify(live.snapshot())));
        expect(state(restored)).toBe(state(live));
        const more = concurrentOps(after).flat();
        live.apply(more);
        restored.apply(more);
        const local = restored.length ? restored.insert(0, 'Z') : restored.insert(0, 'Z');
        live.apply(local);
        expect(state(restored)).toBe(state(live));
      }),
    );
  });
});

describe('editor change stream', () => {
  it('replaying reported changes onto a plain string reproduces the text', () => {
    fc.assert(
      fc.property(fc.array(editArb, { maxLength: 40 }), fc.integer({ min: 1, max: 7 }), (edits, batch) => {
        const ops = concurrentOps(edits).flat();
        const d = new Doc('view');
        let mirror = '';
        for (let i = 0; i < ops.length; i += batch) {
          for (const c of d.apply(ops.slice(i, i + batch).reverse())) {
            mirror = c.t === 'ins' ? mirror.slice(0, c.index) + c.text + mirror.slice(c.index) : mirror.slice(0, c.index) + mirror.slice(c.index + c.length);
          }
          expect(mirror).toBe(d.toString());
        }
      }),
    );
  });
});
