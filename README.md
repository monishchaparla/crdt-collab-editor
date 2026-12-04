Status: In progress — CRDT core, convergence harness (5,000 seeds, 0 failures), sync server with SQLite persistence, web editor and load tests are built and tested; browser-level checks for two-tab editing, presence rendering and offline reload are not yet recorded.

# crdt-collab-editor

A real-time collaborative text editor where several people edit the same document at once, including while offline, and every copy converges to the same text. The CRDT (the data structure that makes convergence possible) is written from scratch in TypeScript, then attacked with a randomised convergence test harness.

This README started as the plan and now also records what is built. Live editor: https://crdt-collab-editor-six.vercel.app/doc/demo (open the same link in two tabs). Plan page: `site/index.html`. Week-by-week checklist with ticked items: [PLAN.md](PLAN.md). Measurements: [BENCHMARKS.md](BENCHMARKS.md).

## Run it

```
npm install
npm test              # unit, property, convergence and server integration tests
npm run sim -- --seed 42                 # replay one simulation seed
npm run sim -- --from 1 --count 5000     # soak run
npm run server        # sync server on :8787 (DB_PATH, PORT, ALLOWED_ORIGINS)
npm run dev           # editor at http://localhost:5173/app/?doc=demo
                      # add &server=ws://localhost:8787 to sync through the server
npm run loadtest      # load scenarios, writes tools/loadtest/results.json
```

Deviations from the plan, and why:

- The web app is Vite + TypeScript, not Next.js. It is a static page, so it deploys to the existing Vercel site with no server runtime.
- Vercel cannot host a long-lived WebSocket server, so the public deployment syncs between tabs of one browser over `BroadcastChannel`, using the same state-vector handshake as the server. Hosting the sync server needs a separate host; set `VITE_SYNC_URL` (wss) at build time to use it.
- SQLite is Node's built-in `node:sqlite` rather than better-sqlite3, so there is no native module to compile.

## Problem

Two people type in the same document. Each sees their own keystrokes instantly, so edits happen concurrently on different copies and arrive in different orders. The system must:

1. Never lose or corrupt an edit.
2. Make every replica end up with identical text, whatever the arrival order (convergence).
3. Keep each user's intent: a character typed between "A" and "B" stays between them even if others edit nearby.
4. Keep working when a user goes offline, edits for a while, and reconnects.
5. Show who else is in the document and where their cursors are.

Operational Transformation (OT) solves this with a central server that rewrites operations. A CRDT (Conflict-free Replicated Data Type) solves it by giving every character a unique identity so operations commute and merging needs no central arbiter. This project takes the CRDT route and tests that it works.

## Scope

In scope: plain-text documents, multi-user live editing, offline edits with merge on reconnect, remote cursors and selections, durable storage, convergence tests, load tests.

Out of scope (for now): rich text/formatting, comments, access control beyond a shareable document link, end-to-end encryption, mobile apps, multi-region deployment.

## Architecture

```mermaid
flowchart LR
  subgraph Client["Browser client (React / Next.js)"]
    ED["Editor view (CodeMirror 6)"]
    CRDT_C["CRDT replica (RGA, TypeScript)"]
    LOG["Pending-op log (IndexedDB)"]
    PRES_C["Presence: relative cursor anchors"]
    ED <--> CRDT_C
    CRDT_C <--> LOG
    ED <--> PRES_C
  end

  subgraph Server["Sync server (Node.js + ws)"]
    WS["WebSocket gateway"]
    ROOM["Per-document room: op relay, state vectors, presence fan-out"]
    CRDT_S["Server replica (same CRDT package)"]
    WS --> ROOM --> CRDT_S
  end

  subgraph Store["Persistence"]
    OPS[("Op log table")]
    SNAP[("Snapshot table")]
  end

  CRDT_C <-- "ops, state-vector handshake, presence" --> WS
  CRDT_S --> OPS
  CRDT_S --> SNAP
```

Reconnect after offline edits:

```mermaid
sequenceDiagram
  participant C as Client (was offline)
  participant S as Server
  participant DB as Storage
  C->>C: Apply local edits, append to pending-op log
  C->>S: Reconnect, send state vector (what I have)
  S->>DB: Load ops the client is missing
  S-->>C: Missing remote ops
  S-->>C: Server state vector
  C->>S: Pending local ops the server lacks
  S->>S: Integrate (idempotent, causal order)
  S-->>C: Ack up to counter N
  S-->>C: Broadcast to other peers
```

Key design points:

- Every replica runs the same CRDT package (`packages/crdt`), shared by client, server and tests. The server is a relay and a persistence point, not a transform engine: it can crash and restart without affecting correctness.
- Operations are idempotent and delivered in causal order per author (buffer an op until its dependencies have arrived). Duplicates are ignored by ID.
- Sync is state-vector based: each side says "I have counters up to N from each replica" and the other side sends the difference. The same path serves first load, reconnect and offline merge.
- Presence is ephemeral (not stored in the document). A cursor is stored as a character ID plus a side, not an integer offset, so it follows the text when others insert before it.
- Persistence is an append-only op log plus periodic snapshots. Loading a document is "latest snapshot + ops after it".

## CRDT choice and trade-offs

Decision: implement a sequence CRDT myself (RGA first, Fugue-style ordering as a stretch), keep Yjs as a baseline for comparison only.

| Option | For | Against |
| --- | --- | --- |
| Use Yjs | Production-grade, fast, small updates, rich ecosystem (awareness, providers). | The hard part is hidden. In an interview "I called `Y.Doc`" shows integration skill, not understanding of convergence. |
| Use Automerge | Strong JSON data model, good history/branching. | Same hiding problem. Heavier for plain text, less relevant for a text-editor workload. |
| Implement RGA | Small enough to build in weeks, easy to reason about, exposes the real concepts: unique IDs, causal order, tombstones, tie-breaking. | Needs care for performance and for interleaving behaviour. No built-in garbage collection. |
| Implement Fugue | Designed to avoid the interleaving anomaly of concurrent inserts at the same spot. | Newer, more subtle; fewer references. Better as a second step once RGA is verified. |
| Implement OT | Used by Google Docs. Compact documents. | Needs a central transform server and correct transform functions for every operation pair, a notorious source of bugs. Offline merge is harder. |

Why build it: the value of this project is being able to explain, with a working artefact, why concurrent edits converge. The test harness then turns "I think it converges" into evidence.

Why keep Yjs: as an independent baseline for latency, memory and document-size comparisons, and to check that the editor binding and server behave sensibly against a known-good implementation. Final text from two different CRDTs is not expected to be identical (tie-breaking rules differ), so Yjs is compared on properties and performance, not on exact output.

Core algorithm (RGA):

- Each inserted character gets an ID `(replicaId, counter)` with a Lamport-style counter. Insert op: `{ id, originId, char }`, where `originId` is the character it was typed after.
- Integration rule: place the new node after its origin, but skip over any following siblings that have a higher ID, so all replicas pick the same position for concurrent inserts at the same origin.
- Delete op: `{ targetId }`. The node stays as a tombstone (hidden) so later operations that reference it still resolve.
- Operations commute and are idempotent, so any delivery order that respects causality yields the same state.

Trade-offs to be explicit about:

- Tombstones grow memory. Garbage collection requires knowing every replica has seen the delete (causal stability), which conflicts with replicas that go offline for long periods. Plan: measure growth first, then add snapshot compaction, then decide if GC is worth the complexity.
- Naive node-per-character with a linear scan for the position is slow on large documents. Plan: an ID-to-node map first, then batching runs of consecutive typed characters into one node, and only then a balanced tree or skip list if profiling demands it.
- Interleaving: with plain RGA, two users typing a word each at the same position can have their characters interleaved in some orderings. The harness will include a test for this, and Fugue-style ordering is the planned fix if it shows up.

## Tech stack

| Layer | Choice | Reason |
| --- | --- | --- |
| Language | TypeScript everywhere | One CRDT package shared by client, server and tests. |
| Monorepo | npm workspaces: `packages/crdt`, `apps/server`, `apps/web`, `tools/loadtest` | Keeps the CRDT free of I/O so it is testable in isolation. |
| Server | Node.js, `ws` | Plain WebSockets, no framework hiding the protocol. |
| Web | React with Next.js, CodeMirror 6 | CodeMirror gives clean change events and decorations for remote cursors. Text areas make cursor/IME handling painful. |
| Storage | SQLite (WAL mode) via better-sqlite3 for development | Zero setup. The storage interface is narrow, so Postgres is a drop-in if a multi-server deployment is ever needed. |
| Offline | IndexedDB for the pending-op log | Survives reloads, not just disconnects. |
| Tests | Vitest, fast-check (property-based), a seeded PRNG for reproducible runs | Failing seeds can be replayed. |
| Load test | Custom Node WebSocket client swarm (and optionally k6) | Needs to speak the real sync protocol. |

## Milestones and done-criteria

| # | Milestone | Done when |
| --- | --- | --- |
| M0 | Repo scaffold and protocol sketch | Workspaces build, CI runs lint and tests, wire protocol (message types, state vector shape) written in `docs/protocol.md`. |
| M1 | Sequence CRDT core (RGA) | Insert/delete/integrate/toString implemented; unit tests for same-origin concurrent inserts, delete-then-insert, duplicate delivery, out-of-order delivery with causal buffering. |
| M2 | Convergence harness | Randomised multi-replica simulation (random ops, random delays, reordering, duplication, partitions) runs from a seed; asserts identical text and identical internal structure after full sync; any failing seed is reproducible with one command. |
| M3 | Sync server and WebSocket protocol | Two Node clients converge through the server; reconnect uses the state-vector handshake; server restart loses nothing acknowledged. |
| M4 | Editor UI | Two browser tabs edit one document live through CodeMirror; local edits appear instantly; remote edits apply without moving the local cursor unexpectedly. |
| M5 | Offline and merge | Edit while the socket is closed, reload the page, reconnect, and the merged result matches on all replicas; covered by an automated test with a simulated partition. |
| M6 | Presence | Remote cursors and selections shown with names/colours, anchored to character IDs, cleaned up on disconnect. |
| M7 | Persistence and snapshots | Document survives server restart; load = snapshot + ops after it; snapshot-then-replay equals full replay in a test. |
| M8 | Load testing and write-up | Load harness runs the scenarios below, results committed in `BENCHMARKS.md` with the machine described, regressions noted honestly. |
| M9 (stretch) | Fugue ordering, tombstone GC, run-length batching, multi-node fan-out | Each shipped only with a measured before/after and the harness still green. |

## Convergence test harness

The harness is the centrepiece. Each run, from a seeded PRNG:

1. Create N replicas (N varies per run).
2. Repeat for many steps: pick a replica, perform a random insert or delete at a random position, or deliver/duplicate/delay/reorder/drop-and-retransmit a random pending message, or toggle a partition.
3. Heal all partitions and deliver everything.
4. Assert: all replicas have identical visible text; identical internal node order including tombstones; text length equals inserts minus deletes; no operation is lost.

Property-based checks (fast-check):

- Idempotence: applying an operation twice equals applying it once.
- Commutativity: concurrent operations applied in either order give the same state.
- Merge associativity across three replicas with different merge orders.
- Snapshot round-trip: serialise, deserialise, continue editing, still converges.
- Sequential typing stays contiguous: a user typing a run of characters in one place is not split by a concurrent user's run (the interleaving check; a failure for plain RGA would drive the Fugue stretch).

## Load-test plan

Goal: measure, not assume. Targets are set after a baseline run on a known machine, then recorded in `BENCHMARKS.md`. No target numbers are claimed in advance.

| Scenario | What varies | What it shows |
| --- | --- | --- |
| Fan-out | Concurrent clients on one document, stepping up until latency degrades | The per-document scaling limit of one server process. |
| Many documents | Many rooms, a few clients each | Total throughput and memory per room. |
| Sustained typing | Fixed client count, realistic typing rate, long duration | Latency drift, memory growth, tombstone overhead. |
| Burst paste | One client inserts a large block | Op size, processing time, and effect on other clients' latency. |
| Reconnect storm | Many clients drop and reconnect together after offline edits | Catch-up time and server load of the state-vector handshake. |
| Cold load | Open a large document with many tombstones | Snapshot + tail replay time. |

Metrics recorded for each scenario:

- End-to-end propagation latency: time from keystroke on client A to applied on client B, as p50, p95 and p99.
- Server operations per second handled, CPU and resident memory.
- Messages and bytes per second in and out.
- Document memory per character, with and without tombstones.
- Convergence check at the end of every load run (all clients hash their text and compare), so a fast but wrong server cannot pass.
- Yjs baseline for the same scenarios where it applies.

## Success metrics (to measure later)

- Correctness: the convergence harness runs many seeds with zero divergences; any failure is minimised to a reproducing seed and fixed with a regression test. The seed count per CI build and for the final soak run will be recorded when chosen, not guessed here.
- Offline merge: automated partition test passes for multiple replicas editing the same region.
- Latency: p50/p95/p99 propagation latency per scenario, recorded against a baseline and compared with Yjs.
- Capacity: the number of concurrent clients per document and per process at which p95 latency starts to rise.
- Efficiency: bytes per operation on the wire and memory per character, before and after run batching.
- Durability: kill the server mid-session, restart, and confirm zero acknowledged operations are lost.

## Interview talking points

- Why CRDT over OT: no central transform step, offline merge is the normal path, server can be a dumb relay. Cost: metadata per character, tombstones.
- Why operations converge: unique IDs, commutative and idempotent integration, causal delivery. This gives strong eventual consistency without coordination.
- The RGA tie-break: concurrent inserts after the same origin are ordered by ID, so every replica picks the same order.
- Why deletes leave tombstones, why garbage collection needs causal stability (all replicas have seen the delete), and how that conflicts with long-offline clients.
- Interleaving anomaly: what it is, how the harness can expose it, and how Fugue-style ordering addresses it.
- State vectors: how a handshake computes exactly the missing operations, and why the same mechanism handles first load and reconnect.
- Cursors as character IDs, not integers, and why integer positions break under concurrent edits.
- Testing distributed code: seeded simulation, fault injection (reorder, duplicate, partition), property-based tests, replayable failures.
- Performance: what dominates (position lookup, per-character metadata), how run batching and an ID index change the picture, and what was measured rather than guessed.
- CAP framing: the system favours availability and partition tolerance; consistency is eventual but guaranteed to converge.
- Honest limits: plain text only, single server first, no garbage collection until measured.

## Status and roadmap

| Item | State |
| --- | --- |
| Plan, README, plan page | Written |
| M0 scaffold, CI, protocol doc | Done (`docs/protocol.md`, GitHub Actions) |
| M1 RGA core | Done (`packages/crdt/src/rga.ts`) |
| M2 convergence harness | Done: 5,000 seeds, 2.07M ops, 0 failures (`docs/convergence-results.md`) |
| M3 sync server | Done, including a kill -9 durability test |
| M4 editor UI | Built and deployed; single-tab editing checked in a browser, two-tab check not yet recorded |
| M5 offline merge | Offline edit, reload under a new replica id, reconnect: tested at protocol level; IndexedDB path not covered by an automated test |
| M6 presence | Relay, character-id anchors and disconnect cleanup tested; cursor rendering not yet checked with two users |
| M7 persistence | Done: snapshot + tail load, snapshot-then-replay equals full replay |
| M8 load testing | Done: see BENCHMARKS.md |
| M9 stretch | Not started (one measured fix shipped: O(1) index for typed runs) |

The status line at the top changes only when real code and passing tests exist.
