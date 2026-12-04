import { describe, expect, it } from 'vitest';
import { Doc, parseClientMsg, type Op } from '../src/index.ts';

const sync = (...docs: Doc[]) => {
  for (const a of docs) for (const b of docs) if (a !== b) b.apply(a.opsSince(b.stateVector()));
};

describe('RGA local edits', () => {
  it('sequential inserts and deletes', () => {
    const d = new Doc('a');
    d.insert(0, 'hello');
    d.insert(5, ' world');
    d.insert(0, '>');
    expect(d.toString()).toBe('>hello world');
    d.delete(0, 1);
    d.delete(5, 6);
    expect(d.toString()).toBe('hello');
    expect(d.length).toBe(5);
  });

  it('insert after a tombstone', () => {
    const d = new Doc('a');
    d.insert(0, 'abc');
    d.delete(1, 1);
    d.insert(1, 'X');
    expect(d.toString()).toBe('aXc');
    const e = new Doc('b');
    e.apply(d.opsSince({}));
    expect(e.toString()).toBe('aXc');
  });

  it('rejects out-of-range edits', () => {
    const d = new Doc('a');
    expect(() => d.insert(1, 'x')).toThrow(RangeError);
    expect(() => d.delete(0, 1)).toThrow(RangeError);
  });
});

describe('RGA concurrency', () => {
  it('concurrent inserts at the same position converge', () => {
    const a = new Doc('a');
    const b = new Doc('b');
    const base = a.insert(0, 'ac');
    b.apply(base);
    const opA = a.insert(1, 'X');
    const opB = b.insert(1, 'Y');
    a.apply(opB);
    b.apply(opA);
    expect(a.toString()).toBe(b.toString());
    expect(a.toString()).toMatch(/^a(XY|YX)c$/);
    expect(a.debugStructure()).toBe(b.debugStructure());
  });

  it('concurrent typed runs at the same spot do not interleave', () => {
    const a = new Doc('a');
    const b = new Doc('b');
    const runA = a.insert(0, 'hello');
    const runB = b.insert(0, 'world');
    a.apply(runB);
    b.apply(runA);
    expect(a.toString()).toBe(b.toString());
    expect(['helloworld', 'worldhello']).toContain(a.toString());
  });

  it('delete vs concurrent insert after the deleted char', () => {
    const a = new Doc('a');
    const b = new Doc('b');
    b.apply(a.insert(0, 'abc'));
    const del = a.delete(1, 1);
    const ins = b.insert(2, 'X'); // after "b"
    a.apply(ins);
    b.apply(del);
    expect(a.toString()).toBe('aXc');
    expect(b.toString()).toBe('aXc');
  });

  it('concurrent deletes of the same char', () => {
    const a = new Doc('a');
    const b = new Doc('b');
    b.apply(a.insert(0, 'abc'));
    const da = a.delete(1, 1);
    const db = b.delete(1, 1);
    a.apply(db);
    b.apply(da);
    expect(a.toString()).toBe('ac');
    expect(b.toString()).toBe('ac');
    expect(a.stateVector()).toEqual(b.stateVector());
  });

  it('duplicate delivery is ignored', () => {
    const a = new Doc('a');
    const b = new Doc('b');
    const ops = a.insert(0, 'xyz');
    b.apply(ops);
    expect(b.apply(ops)).toEqual([]);
    b.apply([...ops, ...ops]);
    expect(b.toString()).toBe('xyz');
  });

  it('out-of-order delivery is buffered until causally ready', () => {
    const a = new Doc('a');
    const ops: Op[] = [...a.insert(0, 'abcd'), ...a.delete(1, 2)];
    const b = new Doc('b');
    const reversed = [...ops].reverse();
    for (const op of reversed.slice(0, -1)) b.apply([op]);
    expect(b.toString()).toBe('');
    expect(b.pendingCount).toBe(ops.length - 1);
    const changes = b.apply([reversed.at(-1)!]);
    expect(b.toString()).toBe('ad');
    expect(b.pendingCount).toBe(0);
    expect(changes.length).toBeGreaterThan(0);
  });

  it('reports visible changes for editor binding', () => {
    const a = new Doc('a');
    const b = new Doc('b');
    b.apply(a.insert(0, 'ab'));
    expect(b.apply(a.insert(1, 'Z'))).toEqual([{ t: 'ins', index: 1, text: 'Z' }]);
    expect(b.apply(a.delete(0, 1))).toEqual([{ t: 'del', index: 0, length: 1 }]);
  });
});

describe('state vectors and snapshots', () => {
  it('opsSince sends exactly the missing ops', () => {
    const a = new Doc('a');
    const b = new Doc('b');
    b.apply(a.insert(0, 'abc'));
    a.insert(3, 'de');
    expect(a.opsSince(b.stateVector())).toHaveLength(2);
    sync(a, b);
    expect(b.toString()).toBe('abcde');
    expect(a.opsSince(b.stateVector())).toHaveLength(0);
  });

  it('snapshot round-trip keeps tombstones and keeps converging', () => {
    const a = new Doc('a');
    a.insert(0, 'hello');
    a.delete(1, 2);
    const snap = JSON.parse(JSON.stringify(a.snapshot()));
    const c = Doc.fromSnapshot('c', snap);
    expect(c.toString()).toBe(a.toString());
    expect(c.debugStructure()).toBe(a.debugStructure());
    c.insert(1, 'X');
    a.insert(0, 'Y');
    sync(a, c);
    expect(a.toString()).toBe(c.toString());
    expect(a.debugStructure()).toBe(c.debugStructure());
  });

  it('cursor anchors follow concurrent edits', () => {
    const a = new Doc('a');
    a.insert(0, 'hello world');
    const anchor = a.anchorAt(6); // before "w"
    a.insert(0, '>>> ');
    expect(a.indexOf(anchor)).toBe(10);
    a.delete(9, 2); // delete " " before w and the anchor char
    expect(a.indexOf(anchor)).toBe(9);
    expect(a.indexOf(null)).toBe(0);
  });
});

describe('protocol validation', () => {
  it('accepts well-formed and rejects malformed messages', () => {
    const d = new Doc('a');
    const ops = d.insert(0, 'hi');
    expect(parseClientMsg(JSON.stringify({ type: 'ops', ops }))).not.toBeNull();
    expect(parseClientMsg('{nope')).toBeNull();
    expect(parseClientMsg(JSON.stringify({ type: 'ops', ops: [{ t: 'i', id: ['a', 0], l: 1, o: null, c: 'x' }] }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ type: 'ops', ops: [{ t: 'i', id: ['a:b', 1], l: 1, o: null, c: 'x' }] }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ type: 'ops', ops: [{ t: 'i', id: ['a', 1], l: 1, o: null, c: 'xy' }] }))).toBeNull();
    expect(
      parseClientMsg(JSON.stringify({ type: 'hello', doc: '../etc', rid: 'a', sv: {}, user: { name: 'x', color: '#ffffff' } })),
    ).toBeNull();
    expect(
      parseClientMsg(JSON.stringify({ type: 'hello', doc: 'd1', rid: 'a', sv: { a: 3 }, user: { name: 'x', color: '#ffffff' } })),
    ).not.toBeNull();
  });
});
