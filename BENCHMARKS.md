# Benchmarks

All numbers from one run of `npm run loadtest` on 2026-12-04. Raw output: [tools/loadtest/results.json](tools/loadtest/results.json).

## Machine and method

- AMD Ryzen 5 5600H (6 cores / 12 threads), 15 GB RAM, Windows 11, Node 26.7.0.
- The sync server runs as its own Node process (SQLite on local disk, `synchronous=FULL`). All clients run in the one load-tester process on the same machine and speak the real WebSocket protocol, so client-side CPU competes with the server: these are lower bounds on what a dedicated server can do.
- Latency = time from a client creating an op to another client integrating it (one shared clock, same process). Reported as p50 / p95 / p99 in milliseconds.
- Every scenario ends with a convergence check: all clients fully acked and identical SHA-1 of their text.

## Fan-out (one document, 5 chars/s per client, 8 s)

| Clients | Ops/s in | Deliveries/s | p50 | p95 | p99 | Server CPU | Server RSS MB | KB/s to clients | Converged |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2 | 10 | 10 | 3.5 | 5.1 | 7.3 | 2.1% | 78 | 1 | yes |
| 8 | 40 | 266 | 4.6 | 405.9 | 633.3 | 13.3% | 76 | 15 | yes |
| 32 | 160 | 4,697 | 20 | 82.1 | 95.3 | 29.9% | 78 | 276 | yes |
| 64 | 320 | 18,750 | 931.5 | 2,953 | 3,398 | 67.8% | 84 | 1,093 | yes |
| 128 | 640 | 65,733 | 8,362 | 23,528 | 26,007 | 33.1% | 67 | 3,973 | no (60 s timeout) |

Reading: latency is flat up to 32 clients and degrades between 32 and 64. At 128 the backlog never drained inside the 60 s convergence window, so the run reports `converged: false`; this is a throughput limit (latency of 23 s at p95), not a divergence, but the harness cannot tell the two apart within the timeout and it is recorded as a failure. The bottleneck is visible in the data: deliveries grow as clients², and each op is a separate JSON object plus an O(n) position walk on every receiving client. The 8-client p95 spike is a one-off from that run and was not reproduced in the quick run (it is left as measured).

## Many documents (50 rooms × 3 clients, 5 chars/s, 8 s)

p50 878 ms, p95 3,161 ms, p99 3,588 ms; server RSS grew 7.9 MB for 50 rooms (≈ 160 KB/room); all rooms converged. 150 sockets in one client process is the limiting factor here as much as the server.

## Sustained typing (20 clients, 10 chars/s each, six 10 s windows)

| Window | Doc chars | p50 | p95 | p99 | Server RSS MB |
| --- | --- | --- | --- | --- | --- |
| 1 | 1,700 | 27 | 60 | 95 | 80 |
| 2 | 3,408 | 26 | 82 | 133 | 79 |
| 3 | 4,841 | 44 | 172 | 235 | 80 |
| 4 | 6,383 | 41 | 101 | 200 | 86 |
| 5 | 7,652 | 74 | 177 | 230 | 87 |
| 6 | 8,689 | 109 | 250 | 365 | 84 |

Latency drifts up with document size: position lookup is a linear walk, so cost per op grows with the document. Memory is flat. Converged.

## Burst paste (15,000 chars into a 10-client room while others type)

| | Before fix | After fix |
| --- | --- | --- |
| Local apply | 1,951 ms | 39 ms |
| All clients have it | 17,116 ms | 1,219 ms |
| Message size | 890 KB | 890 KB |
| Converged | yes | yes |

"Before" is the quick run (`--quick`, same paste size) before the fix; "after" is the full run. The fix: remembering the visible index of the last inserted node, so a typed or pasted run costs O(1) per character instead of a walk from the start of the document. Guarded by a property test that replays the reported changes onto a plain string. 890 KB for 15,000 characters (~60 bytes/char) shows the cost of one JSON op per character; run-length batching is the planned fix.

## Reconnect storm (100 clients, each makes 50 edits offline, all reconnect together)

Catch-up 16.2 s to a fully acked, identical 5,034-char document. Converged.

## Cold load (40,000 chars inserted, 20,000 deleted, room unloaded, new client joins)

Snapshot + tail load and sync of 20,000 visible chars and 20,000 tombstones: 3,135 ms. Converged.

## Yjs baseline (in-process, one author, same trace of 20,000 single-char edits, ~20% deletes)

| | This RGA | Yjs |
| --- | --- | --- |
| Local edits | 5,569 ms | 575 ms |
| Remote apply of everything | 2,396 ms | 279 ms |
| Wire size | 1,119 KB (JSON ops) | 266 KB (binary update) |
| Same text after apply | yes | yes |

Yjs is about 10× faster and 4× smaller on this trace. Expected causes: Yjs merges runs into items, keeps a position index, and encodes binary; this RGA is one linked-list node per character with linear position lookup and JSON ops. Heap measurement was not meaningful (run without `--expose-gc`; the RGA figure came out negative) and is omitted.

## Caveats

- Single machine; clients and server share CPU.
- One run per scenario, no repetitions or confidence intervals.
- Latency includes the client process's own event-loop delay under load.
