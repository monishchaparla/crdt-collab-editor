/**
 * Replay or batch-run the convergence simulation.
 *   npm run sim -- --seed 1234            replay one seed (prints the run)
 *   npm run sim -- --from 1 --count 10000 run a batch, list failing seeds
 */
import { simulate } from '../src/sim.ts';

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : undefined;
};

const seed = arg('seed');
if (seed !== undefined) {
  const r = simulate(seed, { replicas: arg('replicas'), steps: arg('steps') });
  console.log(JSON.stringify({ ...r, text: r.text.length > 200 ? `${r.text.slice(0, 200)}…` : r.text }, null, 2));
  process.exit(r.ok ? 0 : 1);
}

const from = arg('from') ?? 1;
const count = arg('count') ?? 1000;
const t0 = performance.now();
const failed: number[] = [];
let ops = 0;
for (let s = from; s < from + count; s++) {
  const r = simulate(s, { replicas: arg('replicas'), steps: arg('steps') });
  ops += r.stats.inserts + r.stats.deletes;
  if (!r.ok) {
    failed.push(s);
    console.log(`FAIL seed ${s}: ${r.error}`);
  }
}
const secs = ((performance.now() - t0) / 1000).toFixed(1);
console.log(`${count} seeds (${from}..${from + count - 1}), ${ops} ops, ${failed.length} failures, ${secs}s`);
process.exit(failed.length ? 1 : 0);
