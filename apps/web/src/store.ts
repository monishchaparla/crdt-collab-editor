/**
 * Offline persistence in IndexedDB. Each tab writes its own record
 * (doc, replica) holding a full snapshot, so two tabs never overwrite each
 * other's unsynced edits. On load, every record for the document is merged
 * into a fresh replica (CRDT merge is idempotent), then the old records are
 * replaced by the new one.
 */
import { Doc, type Snapshot } from '@cce/crdt';

const DB = 'cce';
const STORE = 'replicas';

interface Row {
  doc: string;
  rid: string;
  snap: Snapshot;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: ['doc', 'rid'] });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

/** Build this tab's replica from every stored copy of the document. */
export async function loadDoc(docId: string, rid: string): Promise<{ doc: Doc; restored: number }> {
  const doc = new Doc(rid);
  let db: IDBDatabase;
  try {
    db = await open();
  } catch {
    return { doc, restored: 0 }; // private mode etc.: run without offline storage
  }
  const rows = await new Promise<Row[]>((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).getAll(IDBKeyRange.bound([docId, ''], [docId, '￿']));
    req.onsuccess = () => resolve(req.result as Row[]);
    req.onerror = () => reject(req.error);
  });
  for (const row of rows) doc.apply(Doc.fromSnapshot('tmp', row.snap).opsSince({}));
  if (rows.length) {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put({ doc: docId, rid, snap: doc.snapshot() } satisfies Row);
    for (const row of rows) tx.objectStore(STORE).delete([docId, row.rid]);
    await done(tx);
  }
  db.close();
  return { doc, restored: rows.length };
}

let pending: ReturnType<typeof setTimeout> | null = null;

/** Debounced save of this tab's replica. */
export function saveDoc(docId: string, doc: Doc): void {
  if (pending) clearTimeout(pending);
  pending = setTimeout(async () => {
    pending = null;
    try {
      const db = await open();
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ doc: docId, rid: doc.replica, snap: doc.snapshot() } satisfies Row);
      await done(tx);
      db.close();
    } catch (e) {
      console.warn('offline save failed', e);
    }
  }, 250);
}
