/** Entry point: PORT, DB_PATH, ALLOWED_ORIGINS (comma-separated) from the environment. */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { startServer } from './server.ts';
import { SqliteStorage } from './storage.ts';

const dbPath = process.env.DB_PATH ?? 'data/crdt.db';
if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });

const server = await startServer({
  port: Number(process.env.PORT ?? 8787),
  storage: new SqliteStorage(dbPath),
  allowedOrigins: process.env.ALLOWED_ORIGINS?.split(',').filter(Boolean),
  log: (m) => console.log(m),
});

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  console.log('shutting down: snapshotting rooms');
  await server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
