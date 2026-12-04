/**
 * Wire protocol shared by the sync server, the browser client and the load
 * tester. JSON over WebSocket. See docs/protocol.md.
 */
import type { Id, Op, StateVector } from './rga.ts';

export interface User {
  name: string;
  color: string;
}

export type ClientMsg =
  | { type: 'hello'; doc: string; rid: string; sv: StateVector; user: User }
  | { type: 'ops'; ops: Op[] }
  | { type: 'presence'; anchor: Id | null; head: Id | null };

export type ServerMsg =
  | { type: 'sync'; ops: Op[]; sv: StateVector }
  | { type: 'ops'; ops: Op[] }
  | { type: 'ack'; sv: StateVector }
  | { type: 'presence'; rid: string; user: User; anchor: Id | null; head: Id | null }
  | { type: 'leave'; rid: string }
  | { type: 'error'; message: string };

export const LIMITS = {
  maxMessageBytes: 1 << 20,
  maxOpsPerMessage: 20000,
  maxReplicaLen: 64,
  maxNameLen: 40,
};

const REPLICA = /^[A-Za-z0-9_-]+$/;
const DOC = /^[A-Za-z0-9_-]{1,64}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPosInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
export const isReplica = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= LIMITS.maxReplicaLen && REPLICA.test(v);
export const isDocId = (v: unknown): v is string => typeof v === 'string' && DOC.test(v);

const isId = (v: unknown): v is Id => Array.isArray(v) && v.length === 2 && isReplica(v[0]) && isPosInt(v[1]);

export function isOp(v: unknown): v is Op {
  if (!isObj(v) || !isId(v.id) || !isPosInt(v.l)) return false;
  if (v.t === 'i') return (v.o === null || isId(v.o)) && typeof v.c === 'string' && v.c.length === 1;
  if (v.t === 'd') return isId(v.x);
  return false;
}

function isSv(v: unknown): v is StateVector {
  if (!isObj(v)) return false;
  const entries = Object.entries(v);
  return entries.length <= 10000 && entries.every(([k, n]) => isReplica(k) && Number.isSafeInteger(n) && (n as number) >= 0);
}

const isUser = (v: unknown): v is User =>
  isObj(v) && typeof v.name === 'string' && v.name.length > 0 && v.name.length <= LIMITS.maxNameLen && typeof v.color === 'string' && COLOR.test(v.color);

/** Parse and validate an untrusted client message. Returns null if invalid. */
export function parseClientMsg(raw: string): ClientMsg | null {
  if (raw.length > LIMITS.maxMessageBytes) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(v)) return null;
  switch (v.type) {
    case 'hello':
      return isDocId(v.doc) && isReplica(v.rid) && isSv(v.sv) && isUser(v.user)
        ? { type: 'hello', doc: v.doc, rid: v.rid, sv: v.sv, user: { name: v.user.name, color: v.user.color } }
        : null;
    case 'ops':
      return Array.isArray(v.ops) && v.ops.length <= LIMITS.maxOpsPerMessage && v.ops.every(isOp)
        ? { type: 'ops', ops: v.ops }
        : null;
    case 'presence':
      return (v.anchor === null || isId(v.anchor)) && (v.head === null || isId(v.head))
        ? { type: 'presence', anchor: v.anchor, head: v.head }
        : null;
    default:
      return null;
  }
}
