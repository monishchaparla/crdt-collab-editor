# Convergence results

## Soak run, 2026-12-04

Command: `npm run sim -- --from 1 --count 5000`

| Seeds | Ops generated | Failures | Wall time |
| --- | --- | --- | --- |
| 1..5000 | 2,069,552 | 0 | 66 s |

Machine: AMD Ryzen 5 5600H (12 threads), 15 GB RAM, Windows 11, Node 26.7.

Each seed picks 2–5 replicas and 200–600 steps. A step is a local insert (1–4 chars) or delete (1–3 chars) at a random position, delivery of a random in-flight message (so delivery is reordered), duplication of a message, dropping a message, or toggling a random two-way partition. After the run all partitions heal, everything in flight is delivered, and replicas exchange `opsSince(stateVector)` until stable (this is what recovers dropped messages).

Assertions per seed: identical visible text, identical internal node order including tombstones, identical state vectors, no ops left buffered, and `length == inserts − distinct deleted characters`.

CI runs 300 seeds on every push (`SIM_SEEDS` overrides). Any failing seed replays with `npm run sim -- --seed N`.

## Interleaving

Two users typing a run each at the same spot ("hello" and "world") never interleave: the result is always `helloworld` or `worldhello` (`rga.test.ts`, "concurrent typed runs"). This holds because in RGA each typed character's origin is the previous character, so a run forms a chain that is ordered as one subtree. Not yet tested: runs typed *backwards* (each character inserted before the previous one), the case where plain RGA is known to interleave. That is the Fugue stretch item.
