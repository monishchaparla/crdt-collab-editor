# Plan: week-by-week checklist

Status: In progress. A box is ticked only when its done-criterion is demonstrable in this repository (code plus a passing test or a recorded run). Week lengths are estimates and will move.

See [README.md](README.md) for the design, trade-offs and done-criteria.

## Week 1 — Foundations and CRDT core (M0, start of M1)

- [x] npm workspaces scaffold: `packages/crdt`, `apps/server`, `apps/web`, `tools/loadtest`
- [x] TypeScript, ESLint, Vitest, CI workflow (lint + test)
- [x] `docs/protocol.md`: message types, state-vector format, op shape, ack semantics
- [x] Write the RGA design on paper: ID `(replicaId, counter)`, origin, tie-break rule, tombstones
- [x] Implement insert and delete operations and local `toString`
- [x] Unit tests: sequential edits, delete, insert after tombstone

## Week 2 — Concurrency semantics (finish M1)

- [x] Remote integration with the tie-break rule for same-origin concurrent inserts
- [x] Causal buffering: hold an op until its origin/target exists
- [x] Idempotent apply (ignore duplicate IDs)
- [x] ID-to-node index so lookups are not linear scans
- [x] Unit tests: concurrent same-position inserts, delete vs insert race, duplicate and out-of-order delivery
- [x] Serialise and deserialise a replica (needed for snapshots later)

## Week 3 — Convergence harness (M2)

- [x] Seeded PRNG and replayable runs (`npm run sim -- --seed N`)
- [x] Simulated network: delay, reorder, duplicate, drop-and-retransmit, partition and heal
- [x] Random edit generator with configurable replica count and step count
- [x] Final assertions: identical text, identical node order with tombstones, length = inserts − deletes
- [x] fast-check properties: idempotence, commutativity, three-way merge order independence, snapshot round-trip
- [x] Interleaving test for concurrent typed runs; record result honestly (pass or known failure)
- [x] Run a large batch of seeds; record count and any failures in `docs/convergence-results.md`

## Week 4 — Sync server and protocol (M3)

- [x] Node `ws` server with per-document rooms
- [x] Handshake: client sends state vector, server replies with missing ops and its own vector
- [x] Op relay to other clients in the room, with acks
- [x] Headless Node client built on `packages/crdt` for integration tests
- [x] Integration test: two clients converge through the server
- [x] Integration test: client drops, edits offline, reconnects, converges

## Week 5 — Editor UI (M4)

- [x] Web app with a document route (`/doc/[id]`) and a "new document" action (Vite + TypeScript instead of Next.js: the app is static, so it deploys to the existing Vercel site with no server runtime)
- [x] CodeMirror 6 editor bound to the CRDT: map editor changes to ops, apply remote ops as editor transactions
- [ ] Preserve local selection when remote ops land
- [x] Connection status indicator (online, reconnecting, offline)
- [ ] Manual test: two browser tabs, live typing both ways

## Week 6 — Offline and presence (M5, M6)

- [ ] Pending-op log in IndexedDB; replay after reload and reconnect
- [ ] Automated partition test at the editor-integration level
- [ ] Presence channel: join, leave, cursor and selection updates (ephemeral, not stored)
- [ ] Cursors anchored to character IDs and rendered as remote decorations with name and colour
- [ ] Presence cleanup on disconnect and on timeout
- [ ] Accessibility pass on the editor page (keyboard use, labels, contrast)

## Week 7 — Persistence and hardening (M7)

- [x] Storage interface with SQLite implementation: op log table and snapshot table
- [x] Snapshot policy (after N ops or on idle) and "snapshot + tail" document load
- [x] Test: snapshot-then-replay equals full replay
- [x] Test: kill server mid-session, restart, no acknowledged op lost
- [x] Input validation on every incoming message (size limits, schema checks, rate limit per connection)
- [x] Graceful shutdown that flushes pending writes

## Week 8 — Load testing and write-up (M8)

- [ ] Load client swarm speaking the real protocol; configurable clients, rooms, typing rate, duration
- [ ] Latency measurement: send timestamp to peer-applied timestamp, p50/p95/p99
- [ ] Scenarios: fan-out, many documents, sustained typing, burst paste, reconnect storm, cold load
- [ ] End-of-run convergence hash check on every load run
- [ ] Yjs baseline run for comparable scenarios
- [ ] `BENCHMARKS.md`: machine description, method, raw results, graphs, caveats
- [ ] Update README success metrics with measured values and update the status line truthfully

## Stretch (only with measured before/after, harness must stay green)

- [ ] Fugue-style ordering to remove the interleaving anomaly
- [ ] Run-length batching of consecutive typed characters
- [ ] Tombstone garbage collection driven by causal stability
- [ ] Multi-node fan-out (for example Redis pub/sub) with document-to-node routing
- [ ] Postgres storage adapter behind the same interface
- [ ] Rich-text marks as a second CRDT layer (read the Peritext paper first)

## Definition of done for the whole project

- [ ] Convergence harness green across the recorded seed count
- [ ] Offline merge demonstrated and tested
- [ ] Persistence survives restart
- [ ] `BENCHMARKS.md` committed with real measurements
- [ ] README status line updated from "Planned" to reflect the real state
