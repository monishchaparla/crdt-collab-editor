import { SyncClient, type Change, type Op, type Peer, type StateVector, type Status, type User } from '@cce/crdt';
import { bindEditor } from './editor.ts';
import { loadDoc, saveDoc } from './store.ts';
import { TabSync } from './tabsync.ts';
import './style.css';

const PALETTE = ['#2f6fde', '#0e8a5f', '#b5179e', '#b07800', '#6d3fd6', '#0b7fa6'];
const NAMES = ['Ada', 'Grace', 'Edsger', 'Barbara', 'Leslie', 'Margaret', 'Alan', 'Frances', 'Butler', 'Radia'];
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)]!;
const randomId = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => (b % 36).toString(36)).join('');

// ---- document id and identity ---------------------------------------------

const params = new URLSearchParams(location.search);
let docId = location.pathname.match(/\/doc\/([A-Za-z0-9_-]{1,64})\/?$/)?.[1] ?? params.get('doc') ?? '';
if (!/^[A-Za-z0-9_-]{1,64}$/.test(docId)) {
  docId = randomId(10);
  const url = import.meta.env.PROD ? `/doc/${docId}` : `?doc=${docId}`;
  history.replaceState(null, '', url);
}
const rid = randomId(8); // fresh per page load, so two tabs never share a replica id

function loadUser(): User {
  try {
    const u = JSON.parse(localStorage.getItem('cce:user') ?? '') as User;
    if (u.name && /^#[0-9a-f]{6}$/i.test(u.color)) return u;
  } catch {
    /* first visit */
  }
  return { name: pick(NAMES), color: pick(PALETTE) };
}
const user = loadUser();
localStorage.setItem('cce:user', JSON.stringify(user));

// The sync endpoint comes from the build. A ?server= override is honoured only for a local
// server, so a crafted link cannot send this browser's copy of a document to another host.
function syncUrl(): string {
  const local = params.get('server') ?? '';
  try {
    const u = new URL(local);
    if (/^wss?:$/.test(u.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return u.href;
  } catch {
    /* not a URL */
  }
  return /^wss:\/\/\S+$/.test(import.meta.env.VITE_SYNC_URL ?? '') ? import.meta.env.VITE_SYNC_URL! : '';
}
const serverUrl = syncUrl();

// ---- wiring ----------------------------------------------------------------

const { doc, restored } = await loadDoc(docId, rid);
const authorColor = new Map<string, string>([[rid, user.color]]);
let offlineSince: StateVector | null = null;

const callbacks = {
  docId,
  doc,
  user,
  onChange: (changes: Change[]) => {
    binding.applyRemote(changes);
    binding.showPeers(transport.peers.values());
    saveDoc(docId, doc);
    schedule();
  },
  onStatus: (s: Status) => renderStatus(s),
  onPeers: (peers: Map<string, Peer>) => {
    for (const p of peers.values()) authorColor.set(p.rid, p.user.color);
    binding.showPeers(peers.values());
    renderPeers(peers);
    schedule();
  },
  onAck: () => schedule(),
};
const transport = serverUrl ? new SyncClient({ ...callbacks, url: serverUrl }) : new TabSync(callbacks);

let selTimer: ReturnType<typeof setTimeout> | null = null;
const binding = bindEditor(
  $('editor'),
  doc,
  (ops: Op[]) => {
    transport.send(ops);
    saveDoc(docId, doc);
    schedule();
  },
  (anchor, head) => {
    if (selTimer) clearTimeout(selTimer);
    selTimer = setTimeout(() => transport.setPresence(doc.anchorAt(anchor), doc.anchorAt(head)), 40);
  },
);

// ---- chrome ----------------------------------------------------------------

$('doc-id').textContent = docId;
$('mode').textContent = serverUrl
  ? `Syncing through ${new URL(serverUrl).host}. Anyone with this link can edit.`
  : 'Syncing between tabs of this browser (this deployment runs without a server). Open the link in a second tab and type in both.';
if (restored) $('restored').textContent = 'Restored your unsynced edits from this device.';

const nameInput = $<HTMLInputElement>('name');
nameInput.value = user.name;
nameInput.addEventListener('change', () => {
  const v = nameInput.value.trim().slice(0, 40);
  if (!v) return void (nameInput.value = user.name);
  user.name = v;
  localStorage.setItem('cce:user', JSON.stringify(user));
  location.reload(); // simplest way to re-announce presence under the new name
});

$('share').addEventListener('click', async () => {
  const btn = $('share');
  try {
    await navigator.clipboard.writeText(location.href);
    btn.textContent = 'Link copied';
  } catch {
    btn.textContent = 'Copy the address bar';
  }
  setTimeout(() => (btn.textContent = 'Copy link'), 1800);
});

$('new').addEventListener('click', () => {
  location.href = import.meta.env.PROD ? `/doc/${randomId(10)}` : `?doc=${randomId(10)}`;
});

const netBtn = $<HTMLButtonElement>('net');
netBtn.addEventListener('click', () => {
  if (transport.status === 'offline') {
    offlineSince = null;
    transport.connect();
  } else {
    offlineSince = doc.stateVector();
    transport.disconnect();
  }
  schedule();
});

function renderStatus(s: Status): void {
  const el = $('status');
  el.dataset.state = s;
  el.textContent = { online: 'Live', connecting: 'Reconnecting', offline: 'Offline' }[s];
  netBtn.textContent = s === 'offline' ? 'Reconnect' : 'Go offline';
}

function renderPeers(peers: Map<string, Peer>): void {
  const list = $('peers');
  list.replaceChildren(
    ...[{ user, rid, self: true }, ...[...peers.values()].map((p) => ({ user: p.user, rid: p.rid, self: false }))].map((p) => {
      const li = document.createElement('li');
      li.style.setProperty('--peer', p.user.color);
      li.textContent = p.self ? `${p.user.name} (you)` : p.user.name;
      li.title = `replica ${p.rid}`;
      return li;
    }),
  );
}

// ---- inspector ---------------------------------------------------------------

let frame = 0;
function schedule(): void {
  if (!frame) frame = requestAnimationFrame(renderInspector);
}

const glyph = (c: string) => (c === '\n' ? '↵' : c === ' ' ? '␣' : c === '\t' ? '⇥' : c);

function renderInspector(): void {
  frame = 0;
  let chars = 0;
  let tombs = 0;
  const cells: HTMLElement[] = [];
  const MAX = 1500;
  for (const n of doc.nodes()) {
    if (n.deleted) tombs++;
    else chars++;
    if (cells.length >= MAX) continue;
    const el = document.createElement('span');
    el.className = n.deleted ? 'cell dead' : 'cell';
    el.textContent = glyph(n.ch);
    el.style.setProperty('--peer', authorColor.get(n.id[0]) ?? '#8a93a6');
    el.title = `${n.id[0]}:${n.id[1]}${n.deleted ? ' (deleted)' : ''}`;
    cells.push(el);
  }
  $('ribbon').replaceChildren(...cells);
  $('ribbon-note').textContent =
    chars + tombs > MAX ? `Showing the first ${MAX} of ${chars + tombs} nodes.` : `${chars + tombs} nodes.`;

  const unsent =
    transport instanceof SyncClient
      ? doc.opsSince(transport.serverSv).length
      : offlineSince
        ? doc.opsSince(offlineSince).length
        : 0;
  $('stat-chars').textContent = String(chars);
  $('stat-tombs').textContent = String(tombs);
  $('stat-unsent').textContent = String(unsent);
  $('stat-buffered').textContent = String(doc.pendingCount);
  $('stat-replica').textContent = rid;

  const sv = doc.stateVector();
  const rows = Object.entries(sv)
    .sort(([, a], [, b]) => b - a)
    .map(([r, n]) => {
      const tr = document.createElement('tr');
      tr.style.setProperty('--peer', authorColor.get(r) ?? '#8a93a6');
      const th = document.createElement('th');
      th.scope = 'row';
      th.textContent = r === rid ? `${r} (you)` : r;
      const td = document.createElement('td');
      td.textContent = String(n);
      tr.append(th, td);
      return tr;
    });
  $('sv').replaceChildren(...rows);
  $('sv-empty').hidden = rows.length > 0;
}

renderStatus(transport.status);
renderPeers(transport.peers);
transport.connect(); // last: its callbacks use everything above
binding.view.focus();
schedule();
