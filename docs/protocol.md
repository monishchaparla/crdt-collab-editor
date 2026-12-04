# Wire protocol

JSON text frames over one WebSocket per client. Types live in `packages/crdt/src/protocol.ts`; the server validates every incoming frame with `parseClientMsg` and closes the socket (code 1008) on anything malformed.

## Identifiers and ops

- Replica id: `[A-Za-z0-9_-]{1,64}`, chosen by the client, fresh for every page load.
- Op id: `[replica, seq]`. `seq` counts that replica's ops 1, 2, 3... with no gaps.
- `l`: Lamport clock. Orders concurrent inserts; every op is newer than everything its author had seen.

```jsonc
// insert one character after origin `o` (null = start of document)
{ "t": "i", "id": ["k3f9", 12], "l": 40, "o": ["x7aa", 3], "c": "e" }
// delete the character with id `x` (it stays as a tombstone)
{ "t": "d", "id": ["k3f9", 13], "l": 41, "x": ["x7aa", 3] }
```

## State vector

`{ [replica]: highestSeq }`: "I have every op of this replica up to seq N". Because seqs have no gaps and ops are applied in per-author order, this is an exact summary. `doc.opsSince(sv)` returns the difference, sorted by Lamport clock so it is causally ordered.

## Messages

| Direction | Message | Meaning |
| --- | --- | --- |
| C to S | `{type:"hello", doc, rid, sv, user:{name,color}}` | Join a document room. `sv` = what the client has. |
| S to C | `{type:"sync", ops, sv}` | Ops the client is missing, plus the server's state vector. |
| C to S | `{type:"ops", ops}` | Local ops. Right after `sync` the client sends `opsSince(serverSv)`: this is how offline edits reach the server. |
| S to C | `{type:"ack", sv}` | Sent after the server integrated and **durably logged** the ops. Anything covered by `sv` survives a crash. |
| S to C | `{type:"ops", ops}` | Ops from other clients, already integrated by the server. |
| C to S | `{type:"presence", anchor, head}` | Selection as character ids (`null` = start of document). Not stored. |
| S to C | `{type:"presence", rid, user, anchor, head}` | Another client's selection. |
| S to C | `{type:"leave", rid}` | Client disconnected (or failed the heartbeat). |
| S to C | `{type:"error", message}` | Followed by close code 1008. |

## Ack semantics

The server appends newly integrated ops to the SQLite op log (one transaction, `synchronous=FULL`) before sending `ack`. A client treats its ops as safe once `opsSince(ackedSv)` is empty. Unacked ops need no extra queue: after a reconnect the handshake resends exactly `opsSince(serverSv)`.

## Limits

- Frame size 1 MiB, at most 20 000 ops per message, single UTF-16 code unit per insert.
- Rate limit per connection: token bucket, 5 000 ops/s, burst 20 000.
- At most 50 000 buffered ops with missing dependencies per document; beyond that the sender is disconnected.
- Optional `ALLOWED_ORIGINS` check on the WebSocket upgrade.
- Heartbeat ping every 15 s; a client that misses one is terminated and its presence removed.
