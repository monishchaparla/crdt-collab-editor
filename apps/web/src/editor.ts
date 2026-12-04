/**
 * CodeMirror 6 <-> CRDT binding.
 * Local transactions become CRDT ops; remote changes are dispatched as
 * transactions tagged `remote`, so CodeMirror maps the local selection
 * through them and the caret does not jump.
 */
import { Annotation, EditorState, StateEffect, StateField, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import type { Change, Doc, Op, Peer } from '@cce/crdt';

const remote = Annotation.define<boolean>();
const setPeers = StateEffect.define<DecorationSet>();

class CaretWidget extends WidgetType {
  constructor(
    readonly name: string,
    readonly color: string,
  ) {
    super();
  }
  eq(o: CaretWidget) {
    return o.name === this.name && o.color === this.color;
  }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-peer-caret';
    el.style.setProperty('--peer', this.color);
    el.setAttribute('aria-hidden', 'true');
    const tag = document.createElement('span');
    tag.className = 'cm-peer-tag';
    tag.textContent = this.name;
    el.append(tag);
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

const peerField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) if (e.is(setPeers)) return e.value;
    return deco.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

export interface Binding {
  view: EditorView;
  applyRemote(changes: Change[]): void;
  showPeers(peers: Iterable<Peer>): void;
}

export function bindEditor(
  parent: HTMLElement,
  doc: Doc,
  onLocal: (ops: Op[]) => void,
  onSelection: (anchor: number, head: number) => void,
): Binding {
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: doc.toString(),
      extensions: [
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        peerField,
        EditorView.contentAttributes.of({ 'aria-label': 'Document text', spellcheck: 'true' }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && !u.transactions.some((t) => t.annotation(remote))) {
            const edits: Array<[from: number, to: number, text: string]> = [];
            u.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => edits.push([fromA, toA, inserted.toString()]));
            const ops: Op[] = [];
            // Apply right to left so earlier positions stay valid.
            for (const [from, to, text] of edits.reverse()) {
              if (to > from) ops.push(...doc.delete(from, to - from));
              if (text) ops.push(...doc.insert(from, text));
            }
            onLocal(ops);
          }
          if (u.selectionSet || u.docChanged) {
            const sel = u.state.selection.main;
            onSelection(sel.anchor, sel.head);
          }
        }),
      ],
    }),
  });

  function applyRemote(changes: Change[]): void {
    // Coalesce runs (a pasted word arrives as one change per character).
    const runs: Change[] = [];
    for (const c of changes) {
      const last = runs.at(-1);
      if (last?.t === 'ins' && c.t === 'ins' && c.index === last.index + last.text.length) last.text += c.text;
      else if (last?.t === 'del' && c.t === 'del' && c.index === last.index) last.length += c.length;
      else runs.push({ ...c });
    }
    for (const c of runs) {
      const changes = c.t === 'ins' ? { from: c.index, insert: c.text } : { from: c.index, to: c.index + c.length };
      view.dispatch({ changes, annotations: [remote.of(true)], userEvent: 'remote' });
    }
    // Safety net: should never trigger; if it does, prefer correct text over a kept caret.
    const text = doc.toString();
    if (view.state.doc.toString() !== text) {
      console.error('editor drifted from CRDT; resetting');
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, annotations: [remote.of(true)] });
    }
  }

  function showPeers(peers: Iterable<Peer>): void {
    const ranges: Range<Decoration>[] = [];
    const len = view.state.doc.length;
    for (const p of peers) {
      const head = Math.min(doc.indexOf(p.head), len);
      const anchor = Math.min(doc.indexOf(p.anchor), len);
      if (anchor !== head) {
        ranges.push(
          Decoration.mark({ class: 'cm-peer-sel', attributes: { style: `--peer:${p.user.color}` } }).range(
            Math.min(anchor, head),
            Math.max(anchor, head),
          ),
        );
      }
      ranges.push(Decoration.widget({ widget: new CaretWidget(p.user.name, p.user.color), side: 1 }).range(head));
    }
    view.dispatch({ effects: setPeers.of(Decoration.set(ranges, true)) });
  }

  return { view, applyRemote, showPeers };
}
