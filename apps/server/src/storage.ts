/**
 * Persistence: append-only op log plus periodic snapshots, in SQLite (WAL).
 * Uses Node's built-in node:sqlite, so there is no native module to build.
 * Load = latest snapshot + ops logged after it.
 */
import { DatabaseSync } from 'node:sqlite';
import type { Op, Snapshot } from '@cce/crdt';

export interface Storage {
  append(doc: string, ops: Op[]): number;
  load(doc: string): { snapshot: Snapshot | null; ops: Op[]; lastSeq: number };
  saveSnapshot(doc: string, upto: number, snap: Snapshot): void;
  close(): void;
}

export class SqliteStorage implements Storage {
  private db: DatabaseSync;
  private insertOp;
  private selectSnap;
  private selectOps;
  private upsertSnap;
  private pruneOps;

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS ops (seq INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT NOT NULL, op TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ops_doc ON ops (doc, seq);
      CREATE TABLE IF NOT EXISTS snapshots (doc TEXT PRIMARY KEY, upto INTEGER NOT NULL, data TEXT NOT NULL);
    `);
    this.insertOp = this.db.prepare('INSERT INTO ops (doc, op) VALUES (?, ?)');
    this.selectSnap = this.db.prepare('SELECT upto, data FROM snapshots WHERE doc = ?');
    this.selectOps = this.db.prepare('SELECT seq, op FROM ops WHERE doc = ? AND seq > ? ORDER BY seq');
    this.upsertSnap = this.db.prepare(
      'INSERT INTO snapshots (doc, upto, data) VALUES (?, ?, ?) ON CONFLICT(doc) DO UPDATE SET upto = excluded.upto, data = excluded.data',
    );
    this.pruneOps = this.db.prepare('DELETE FROM ops WHERE doc = ? AND seq <= ?');
  }

  /** Durably appends ops in one transaction; returns the last log seq. */
  append(doc: string, ops: Op[]): number {
    let last = 0;
    this.tx(() => {
      for (const op of ops) last = Number(this.insertOp.run(doc, JSON.stringify(op)).lastInsertRowid);
    });
    return last;
  }

  load(doc: string) {
    const row = this.selectSnap.get(doc) as { upto: number; data: string } | undefined;
    const upto = row?.upto ?? 0;
    const rows = this.selectOps.all(doc, upto) as Array<{ seq: number; op: string }>;
    return {
      snapshot: row ? (JSON.parse(row.data) as Snapshot) : null,
      ops: rows.map((r) => JSON.parse(r.op) as Op),
      lastSeq: rows.at(-1)?.seq ?? upto,
    };
  }

  /** Stores a snapshot covering log entries up to `upto`, then drops those entries. */
  saveSnapshot(doc: string, upto: number, snap: Snapshot): void {
    this.tx(() => {
      this.upsertSnap.run(doc, upto, JSON.stringify(snap));
      this.pruneOps.run(doc, upto);
    });
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  private tx(fn: () => void): void {
    this.db.exec('BEGIN');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}
