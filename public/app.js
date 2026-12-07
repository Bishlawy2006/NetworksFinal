// public/app.js: client-side logic. Logs in over HTTP, joins the chat over /ws with
// the login token, shows one-to-one and group chats (a chat list, one log per chat), renders
// messages in seq order, retries unacknowledged sends, and reconnects without losing history.
'use strict';

const MAX_NAME = 24;
const MIN_PASSWORD = 6; // same limits as server/auth.js, checked here for quicker feedback
const MAX_PASSWORD = 100;
const MAX_GROUP_NAME = 40; // same limit as server/messages.js
const ACK_TIMEOUT_MS = 5000;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 10000;
// The server sends a heartbeat every 4 s. Hearing nothing for 10 s (two missed beats and
// some slack) means the connection is dead even if the browser still calls it open.
const SILENCE_LIMIT_MS = 10000;
const CLOSE_REPLACED = 4001; // the server closed us because the username was opened elsewhere
const NAME_STORAGE_KEY = 'chat.username';
const PROTOCOL_STORAGE_KEY = 'chat.protocol';
const TOKEN_STORAGE_KEY = 'chat.token';

// What to show for each error code from /api/register and /api/login.
const AUTH_ERROR_TEXT = {
  bad_username: 'Use a username of 1 to 24 characters.',
  bad_password: 'Use a password of 6 to 100 characters.',
  username_taken: 'That username is already taken. Pick another one, or log in.',
  bad_login: 'Wrong username or password.',
};

// localStorage can throw (private browsing, blocked storage). Chat still works without it;
// the page just can't remember the login across reloads.
const store = {
  get(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch { /* not remembered, not fatal */ }
  },
  remove(key) {
    try { localStorage.removeItem(key); } catch { /* nothing to forget */ }
  },
};

const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
const WS_URL = `${scheme}://${location.host}/ws`; // ?protocol=A|B is added in connect()

const el = {
  join: document.getElementById('join'),
  joinForm: document.getElementById('join-form'),
  username: document.getElementById('username'),
  password: document.getElementById('password'),
  login: document.getElementById('login'),
  register: document.getElementById('register'),
  logout: document.getElementById('logout'),
  protocol: document.getElementById('protocol'),
  joinError: document.getElementById('join-error'),
  chat: document.getElementById('chat'),
  me: document.getElementById('me'),
  meAvatar: document.getElementById('me-avatar'),
  myProtocol: document.getElementById('my-protocol'),
  togglePassword: document.getElementById('toggle-password'),
  connBanner: document.getElementById('conn-banner'),
  status: document.getElementById('status'),
  replaced: document.getElementById('replaced'),
  useHere: document.getElementById('use-here'),
  chatList: document.getElementById('chat-list'),
  people: document.getElementById('people'),
  newGroupButton: document.getElementById('new-group-button'),
  newGroup: document.getElementById('new-group'),
  groupName: document.getElementById('group-name'),
  groupMembers: document.getElementById('group-members'),
  groupError: document.getElementById('group-error'),
  groupCancel: document.getElementById('group-cancel'),
  conversation: document.getElementById('conversation'),
  back: document.getElementById('back'),
  peer: document.getElementById('peer'),
  peerMembers: document.getElementById('peer-members'),
  peerAvatar: document.getElementById('peer-avatar'),
  selectedCount: document.getElementById('selected-count'),
  jump: document.getElementById('jump'),
  jumpCount: document.getElementById('jump-count'),
  logs: document.getElementById('logs'),
  composer: document.getElementById('composer'),
  draft: document.getElementById('draft'),
};

let socket = null;
let username = ''; // set from the server's reply, so it has the stored spelling
let token = null; // login token: proves who we are in every hello
let protocol = Protocols.A; // wire format; every frame goes through protocol.encode/decode
let joined = false;
let runId = null; // the server run our seq numbers belong to
let lastSeq = 0; // highest seq rendered; sent as `since` when reconnecting
let quietUntil = 0; // history loaded at login is old news: it doesn't count as unread
let historyLoaded = false; // false until the first welcome after logging in on this page
let users = []; // everyone we can chat with (from the server's 'users' message)
let activeChat = null; // key of the open chat (see userKey/groupKey), or null on the chat list
let creatingGroup = null; // name of the group we asked the server to create, until it answers
let reconnectTimer = null;
let reconnectAttempts = 0;
let lastHeardAt = 0; // when the current socket last received anything (or was opened)

// Our messages the server hasn't sent back yet, in send order:
// id -> { key, target: { to, group }, body, node, acked, sentAt }.
const pending = new Map();

// One message list (<ol>) per chat, so each chat keeps its own log: chat key -> <ol>.
const logs = new Map();
const unread = new Map(); // chat key -> messages received while that chat wasn't open
const groups = new Map(); // group id -> { id, name, members } for every group we're in
const previews = new Map(); // chat key -> { text, ts }: last message, for the chat list
let missed = 0; // new messages that arrived in the open chat while scrolled up

// ---------- connection ----------

function connect() {
  clearTimeout(reconnectTimer);
  joined = false;
  setStatus('connecting', 'Connecting…');

  // The server reads the protocol from the URL and uses it for this whole connection.
  const ws = new WebSocket(`${WS_URL}?protocol=${protocol.name}`);
  socket = ws;
  lastHeardAt = Date.now(); // also limits how long a connection attempt may hang

  ws.onopen = () => {
    if (ws !== socket) return;
    ws.send(protocol.encode({ type: 'hello', token, since: lastSeq, runId }));
  };
  ws.onmessage = (event) => {
    if (ws !== socket) return;
    lastHeardAt = Date.now(); // any frame, heartbeat or chat, proves the connection works
    let msg;
    try {
      msg = protocol.decode(event.data);
    } catch (err) {
      // One unreadable frame shouldn't break the chat; the ack timeout retries if it mattered.
      console.warn('Ignoring unreadable frame:', err.message, event.data);
      return;
    }
    onServerMessage(msg);
  };
  ws.onclose = (event) => {
    if (ws !== socket) return;
    socket = null;
    joined = false;
    if (event.code === CLOSE_REPLACED) {
      // Don't reconnect: two tabs with one name would keep kicking each other off.
      setStatus('stopped', 'Disconnected');
      el.replaced.hidden = false;
    } else {
      scheduleReconnect();
    }
  };
}

// Stops listening to a socket straight away. A dead network can delay its 'close' event for a long time.
function abandonSocket() {
  const ws = socket;
  socket = null;
  joined = false;
  if (ws) ws.close();
}

function scheduleReconnect() {
  // Random spread so every client doesn't reconnect at the same moment after a restart.
  const ceiling = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** reconnectAttempts);
  const delay = ceiling / 2 + Math.random() * (ceiling / 2);
  reconnectAttempts += 1;
  setStatus('connecting', 'Reconnecting…');
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, delay);
}

// ---------- messages from the server ----------

function onServerMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      onWelcome(msg);
      break;
    case 'msg':
      onChatMessage(msg);
      break;
    case 'ack':
      onAck(msg);
      break;
    case 'users':
      onUsers(msg);
      break;
    case 'group':
      onGroup(msg);
      break;
    case 'ping':
      break; // heartbeat: receiving it already updated lastHeardAt
    case 'error':
      onError(msg);
      break;
    default:
      console.warn('Unknown message from server:', msg);
  }
}

function onWelcome(msg) {
  // A new runId means the server restarted: its history and seq numbers started again.
  if (runId !== null && msg.runId !== runId) resetHistory();
  runId = msg.runId;
  // First welcome since logging in: everything up to the server's lastSeq is history.
  // After a reconnect, the catch-up is messages we missed, so they do count as unread.
  quietUntil = historyLoaded ? 0 : msg.lastSeq;
  historyLoaded = true;
  joined = true;
  reconnectAttempts = 0;
  setStatus('online', 'Connected');

  // Retrying is safe: the server recognises the id and only acks a message it already has.
  for (const [id, entry] of pending) {
    if (!entry.acked) transmit(id, entry);
  }
}

function resetHistory() {
  lastSeq = 0;
  for (const list of logs.values()) list.replaceChildren();
  unread.clear();
  previews.clear();
  for (const [id, entry] of pending) {
    if (entry.acked) {
      pending.delete(id); // the old run stored it, and that history is gone
    } else {
      logFor(entry.key).append(entry.node);
    }
  }
  renderChats();
}

function onUsers(msg) {
  users = msg.users.filter((name) => name !== username); // can't chat with yourself
  renderChats();
  if (!el.newGroup.hidden) renderMemberChoices(); // a new user can be picked straight away
}

// A group we're in: sent after hello, and when someone creates a group with us in it.
function onGroup(msg) {
  groups.set(msg.id, { id: msg.id, name: msg.name, members: msg.members });
  if (creatingGroup && msg.name === creatingGroup) {
    // The group we just asked for: open it.
    creatingGroup = null;
    openChat(groupKey(msg.id));
    return;
  }
  renderChats();
}

function onChatMessage(msg) {
  if (msg.seq <= lastSeq) return; // already shown
  lastSeq = msg.seq;

  // The server only sends us messages from chats we're in: a group, or a one-to-one chat
  // where we are the sender or the recipient.
  const mine = msg.from === username;
  const key = chatKeyOf(msg);
  const list = logFor(key);
  const follow = key === activeChat && isNearBottom();
  const entry = mine ? pending.get(msg.id) : undefined;
  const node = entry ? entry.node : createBubble(msg.from, msg.body, mine);
  if (entry) pending.delete(msg.id);

  node.classList.remove('unconfirmed');
  setMeta(node, formatTime(msg.ts));
  // Unconfirmed messages stay at the bottom, so confirmed ones remain in seq order above them.
  list.insertBefore(node, list.querySelector('.unconfirmed'));
  updateRuns(node);
  previews.set(key, { text: previewText(msg, mine), ts: msg.ts });

  if (!mine && key !== activeChat && msg.seq > quietUntil) {
    unread.set(key, (unread.get(key) || 0) + 1);
  }
  if (!mine && key !== activeChat) renderChats(); // new badge, or a new chat in the list
  if (follow) {
    scrollToBottom();
  } else if (!mine && key === activeChat) {
    missed += 1; // reading older messages: don't yank the view, offer a jump button instead
    updateJump();
  }
}

function onAck(msg) {
  const entry = pending.get(msg.id);
  if (!entry) return;
  entry.acked = true;
  setMeta(entry.node, 'Sent');
}

function onError(msg) {
  if (msg.code === 'bad_token') {
    // The server doesn't know this token (e.g. the database was reset): log in again.
    logOut('Your login has expired. Please log in again.');
    return;
  }
  if (msg.code === 'bad_group' && creatingGroup) {
    creatingGroup = null;
    showGroupError('The server refused this group. Pick at least 2 registered users and a name of 1 to 40 characters.');
    return;
  }
  console.warn('Server error:', msg.code);
}

// ---------- sending ----------

function send(body) {
  const key = activeChat;
  if (!key) return;
  const id = newMessageId();
  const node = createBubble(username, body, true);
  node.classList.add('unconfirmed');
  setMeta(node, 'Sending…');
  logFor(key).append(node);
  updateRuns(node);
  scrollToBottom();

  // The target is kept with the message, so a retry after reconnecting goes to the same
  // chat even if the user has opened another one meanwhile.
  const entry = { key, target: targetOf(key), body, node, acked: false, sentAt: 0 };
  pending.set(id, entry);
  if (joined) transmit(id, entry); // otherwise onWelcome sends it after reconnecting
}

function transmit(id, entry) {
  if (!socket) return; // dropped meanwhile: onWelcome sends it again after reconnecting
  entry.sentAt = Date.now();
  socket.send(protocol.encode({ type: 'msg', id, to: entry.target.to, group: entry.target.group, body: entry.body }));
}

// crypto.randomUUID() is missing on plain HTTP pages such as http://192.168.x.x,
// but crypto.getRandomValues() works everywhere.
function newMessageId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// A socket can look open on a dead network, so a missing ack means reconnect and retry.
function checkAckTimeouts() {
  if (!joined) return;
  const now = Date.now();
  for (const entry of pending.values()) {
    if (!entry.acked && now - entry.sentAt > ACK_TIMEOUT_MS) {
      abandonSocket();
      scheduleReconnect();
      return;
    }
  }
}

// Airplane mode or a sleeping phone can leave a socket that looks open but is dead, and
// the browser may not notice for minutes. The server's heartbeat means silence = dead,
// so reconnect; the hello then asks for every message sent while we were away.
function checkConnection() {
  if (socket && Date.now() - lastHeardAt > SILENCE_LIMIT_MS) {
    abandonSocket();
    scheduleReconnect();
  }
}

// ---------- chats ----------

// Every chat has a key: "u:<name>" for a one-to-one chat, "g:<id>" for a group. The
// prefix keeps a group and a user with the same name apart.
function userKey(name) {
  return `u:${name}`;
}

function groupKey(id) {
  return `g:${id}`;
}

function chatKeyOf(msg) {
  if (msg.group !== null && msg.group !== undefined) return groupKey(msg.group);
  return userKey(msg.from === username ? msg.to : msg.from);
}

// What a message in this chat is addressed to: { to } for a person, { group } for a group.
function targetOf(key) {
  return key.startsWith('g:') ? { to: null, group: Number(key.slice(2)) } : { to: key.slice(2), group: null };
}

function titleOf(key) {
  if (key.startsWith('u:')) return key.slice(2);
  const group = groups.get(Number(key.slice(2)));
  return group ? group.name : 'Group';
}

// The message list for one chat, made the first time we need it.
function logFor(key) {
  let list = logs.get(key);
  if (!list) {
    list = document.createElement('ol');
    list.className = 'messages';
    list.setAttribute('role', 'log');
    list.setAttribute('aria-label', `Chat: ${titleOf(key)}`);
    list.hidden = key !== activeChat;
    if (key.startsWith('g:')) list.classList.add('is-group'); // sender names show in groups only
    // Reaching the bottom again clears the "new messages" button.
    list.addEventListener('scroll', () => {
      if (key === activeChat && isNearBottom()) clearJump();
    }, { passive: true });
    el.logs.append(list);
    logs.set(key, list);
  }
  return list;
}

// A stable colour for a name: the same name always gets the same tone (0 to 4) on every
// phone. style.css maps each tone to a colour of the print palette.
function toneOf(name) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) % 1000;
  return hash % 5;
}

function initialsOf(name) {
  const parts = name.trim().split(/[\s._-]+/).filter(Boolean);
  const letters = parts.length > 1 ? [parts[0], parts[1]].map((p) => Array.from(p)[0]) : Array.from(parts[0] || '?').slice(0, 2);
  return letters.join('').toUpperCase();
}

// Fills an existing .avatar element (or makes one): a coloured circle with initials.
function paintAvatar(node, name, isGroup) {
  node.textContent = initialsOf(name);
  node.dataset.tone = toneOf(name);
  node.classList.toggle('group', isGroup);
  return node;
}

function makeAvatar(name, isGroup, small) {
  const node = document.createElement('span');
  node.className = small ? 'avatar small' : 'avatar';
  node.setAttribute('aria-hidden', 'true');
  return paintAvatar(node, name, isGroup);
}

// One line for the chat list: who said it (in groups) and a flattened copy of the text.
function previewText(msg, mine) {
  const flat = msg.body.replace(/\s+/g, ' ').trim();
  if (mine) return `You: ${flat}`;
  return msg.group !== null && msg.group !== undefined ? `${msg.from}: ${flat}` : flat;
}

// Today shows a time, earlier shows a short date.
function formatListTime(ts) {
  const date = new Date(ts);
  return date.toDateString() === new Date().toDateString()
    ? formatTime(ts)
    : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function chatRow(key, title, isGroup, fallbackSubtitle) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.tone = isGroup ? 0 : toneOf(title); // card colour, see style.css

  const top = document.createElement('span');
  top.className = 'row-top';
  const label = document.createElement('span');
  label.className = 'row-title';
  label.textContent = title; // textContent: names are typed by users
  top.append(label);
  const preview = previews.get(key);
  if (preview) {
    const time = document.createElement('span');
    time.className = 'row-time';
    time.textContent = formatListTime(preview.ts);
    top.append(time);
  }

  const bottom = document.createElement('span');
  bottom.className = 'row-bottom';
  const sub = document.createElement('span');
  sub.className = 'sub';
  sub.textContent = preview ? preview.text : fallbackSubtitle;
  bottom.append(sub);
  const count = unread.get(key);
  if (count) {
    const badge = document.createElement('span');
    badge.className = 'unread';
    badge.textContent = count;
    badge.setAttribute('aria-label', `${count} unread`);
    bottom.append(badge);
  }

  const body = document.createElement('span');
  body.className = 'row-body';
  body.append(top, bottom);
  button.append(makeAvatar(title, isGroup, false), body);
  button.addEventListener('click', () => openChat(key));
  const item = document.createElement('li');
  item.append(button);
  return item;
}

// Chats with messages first, newest on top; then the rest (groups, then people) A to Z.
function renderChats() {
  const rows = [...groups.values()].map((group) => ({
    key: groupKey(group.id), title: group.name, isGroup: true, fallback: group.members.join(', '),
  }));
  const names = [...new Set([...users, ...[...logs.keys()].filter((k) => k.startsWith('u:')).map((k) => k.slice(2))])];
  for (const name of names) rows.push({ key: userKey(name), title: name, isGroup: false, fallback: 'Say hello' });

  rows.sort((a, b) => {
    const ta = previews.has(a.key) ? previews.get(a.key).ts : 0;
    const tb = previews.has(b.key) ? previews.get(b.key).ts : 0;
    if (ta !== tb) return tb - ta;
    if (a.isGroup !== b.isGroup) return a.isGroup ? -1 : 1;
    return a.title.localeCompare(b.title);
  });
  el.people.replaceChildren(...rows.map((r) => chatRow(r.key, r.title, r.isGroup, r.fallback)));
}

function openChat(key) {
  activeChat = key;
  unread.delete(key);
  for (const [k, list] of logs) list.hidden = k !== key;
  logFor(key).hidden = false;
  el.peer.textContent = titleOf(key);
  const group = key.startsWith('g:') ? groups.get(Number(key.slice(2))) : null;
  el.peerMembers.textContent = group ? group.members.join(', ') : '';
  el.peerMembers.hidden = !group;
  paintAvatar(el.peerAvatar, titleOf(key), key.startsWith('g:'));
  el.chat.dataset.view = 'conversation';
  clearJump();
  el.chatList.hidden = true;
  el.newGroup.hidden = true;
  el.conversation.hidden = false;
  scrollToBottom();
  el.draft.focus();
}

function showPeople() {
  activeChat = null;
  el.chat.dataset.view = 'list';
  el.conversation.hidden = true;
  el.newGroup.hidden = true;
  el.chatList.hidden = false;
  renderChats();
}

// ---------- new group ----------

function showNewGroup() {
  el.chat.dataset.view = 'newgroup';
  el.chatList.hidden = true;
  el.newGroup.hidden = false;
  el.groupName.value = '';
  el.groupError.hidden = true;
  renderMemberChoices();
  el.groupName.focus();
}

// One checkbox per user; ticked boxes stay ticked when the list is redrawn.
function renderMemberChoices() {
  const ticked = new Set([...el.groupMembers.querySelectorAll('input:checked')].map((box) => box.value));
  el.groupMembers.replaceChildren(...[...users].sort((a, b) => a.localeCompare(b)).map((name) => {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = name;
    box.checked = ticked.has(name);
    const label = document.createElement('label');
    const nameNode = document.createElement('span');
    nameNode.className = 'name';
    nameNode.textContent = name;
    label.append(box, makeAvatar(name, false, true), nameNode);
    return label;
  }));
  updateSelectedCount();
}

function updateSelectedCount() {
  const n = el.groupMembers.querySelectorAll('input:checked').length;
  el.selectedCount.textContent = n ? `· ${n} selected` : '';
}

function showGroupError(text) {
  el.groupError.textContent = text;
  el.groupError.hidden = false;
}

function createGroup() {
  const name = el.groupName.value.trim();
  const members = [...el.groupMembers.querySelectorAll('input:checked')].map((box) => box.value);
  // Same rules as the server, checked here for quicker feedback.
  if (!name || name.length > MAX_GROUP_NAME) {
    showGroupError('Give the group a name of 1 to 40 characters.');
    return;
  }
  if (members.length < 2) {
    showGroupError('Pick at least 2 people: a group has 3 or more members, including you.');
    return;
  }
  if (!joined) {
    showGroupError('Not connected. Try again when the status says Connected.');
    return;
  }
  creatingGroup = name; // onGroup opens the group when the server confirms it
  el.groupError.hidden = true;
  socket.send(protocol.encode({ type: 'group_create', name, members }));
}

// ---------- rendering ----------

function createBubble(from, body, mine) {
  const node = document.createElement('li');
  node.className = mine ? 'message mine' : 'message';

  // textContent, never innerHTML: message text comes from other users.
  const fromNode = document.createElement('div');
  fromNode.className = 'from';
  fromNode.textContent = from;
  fromNode.dataset.tone = toneOf(from);
  node.dataset.from = from;

  const bodyNode = document.createElement('div');
  bodyNode.className = 'body';
  bodyNode.textContent = body;

  const metaNode = document.createElement('div');
  metaNode.className = 'meta';

  node.append(fromNode, bodyNode, metaNode);
  return node;
}

// A bubble that follows one from the same sender sits tighter and drops the sender's name.
// Called when a bubble is placed; the bubble after it is re-checked too, because
// confirmed messages can be inserted above unconfirmed ones.
function updateRuns(node) {
  for (const n of [node, node.nextElementSibling]) {
    if (!n) continue;
    const prev = n.previousElementSibling;
    n.classList.toggle('cont', Boolean(prev) && prev.dataset.from === n.dataset.from);
  }
}

function updateJump() {
  el.jump.hidden = false;
  el.jumpCount.hidden = missed === 0;
  el.jumpCount.textContent = missed;
}

function clearJump() {
  missed = 0;
  el.jump.hidden = true;
}

function setMeta(node, text) {
  node.querySelector('.meta').textContent = text;
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// Both work on the open chat's list.
function isNearBottom() {
  if (activeChat === null) return false;
  const list = logFor(activeChat);
  return list.scrollHeight - list.scrollTop - list.clientHeight < 80;
}

function scrollToBottom() {
  if (activeChat === null) return;
  const list = logFor(activeChat);
  list.scrollTop = list.scrollHeight;
}

function setStatus(state, text) {
  el.status.dataset.state = state;
  el.status.textContent = text;
  // Online needs no banner; 'stopped' has its own "opened somewhere else" bar.
  el.connBanner.hidden = state === 'online' || state === 'stopped';
  el.connBanner.textContent = state === 'connecting' ? `${text} Messages you send will be delivered when it's back.` : '';
}

function showJoin(errorText) {
  el.chat.hidden = true;
  el.join.hidden = false;
  el.joinError.textContent = errorText;
  el.joinError.hidden = !errorText;
  el.username.focus();
}

function resizeDraft() {
  el.draft.style.height = 'auto';
  el.draft.style.height = `${el.draft.scrollHeight + 2}px`;
}

// ---------- user actions ----------

// action is 'login' or 'register'. Both return the same { token, username } reply.
async function authenticate(action) {
  const name = el.username.value.trim();
  const password = el.password.value;
  if (!name || name.length > MAX_NAME) {
    showJoin(AUTH_ERROR_TEXT.bad_username);
    return;
  }
  if (action === 'register' && (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD)) {
    showJoin(AUTH_ERROR_TEXT.bad_password);
    return;
  }
  if (!password) {
    showJoin('Enter your password.');
    return;
  }

  // Disabled while waiting, so a double tap can't register or log in twice.
  el.login.disabled = true;
  el.register.disabled = true;
  try {
    const response = await fetch(`/api/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name, password }),
    });
    const data = await response.json();
    if (!response.ok) {
      showJoin(AUTH_ERROR_TEXT[data.error] || 'Something went wrong. Please try again.');
      return;
    }
    // localStorage keeps the login across page reloads and browser restarts.
    token = data.token;
    store.set(TOKEN_STORAGE_KEY, data.token);
    store.set(NAME_STORAGE_KEY, data.username);
    el.password.value = ''; // don't keep the password in the page once it isn't needed
    enterChat(data.username);
  } catch {
    showJoin('Can’t reach the server. Check your connection and try again.');
  } finally {
    el.login.disabled = false;
    el.register.disabled = false;
  }
}

function enterChat(name) {
  username = name;
  // Fall back to A if the select somehow holds a name we don't have.
  protocol = Protocols[el.protocol.value] || Protocols.A;
  store.set(PROTOCOL_STORAGE_KEY, protocol.name);
  el.me.textContent = name;
  el.myProtocol.textContent = `Protocol ${protocol.name}`; // shows which protocol this phone speaks
  paintAvatar(el.meAvatar, name, false);
  el.join.hidden = true;
  el.chat.hidden = false;
  showPeople(); // start on the chat list
  connect();
}

// Forgets the login and everything shown under it, so the next person who logs in
// on this device sees only their own session.
function logOut(errorText) {
  clearTimeout(reconnectTimer);
  abandonSocket();
  token = null;
  store.remove(TOKEN_STORAGE_KEY);
  pending.clear(); // unsent messages belong to this user and must not go out as the next one
  lastSeq = 0;
  runId = null;
  historyLoaded = false;
  reconnectAttempts = 0;
  users = [];
  logs.clear();
  unread.clear();
  previews.clear();
  el.logs.replaceChildren();
  el.people.replaceChildren();
  groups.clear();
  creatingGroup = null;
  activeChat = null;
  el.replaced.hidden = true;
  showJoin(errorText);
}

el.joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  authenticate('login');
});

el.register.addEventListener('click', () => authenticate('register'));

el.logout.addEventListener('click', () => logOut(''));

el.back.addEventListener('click', showPeople);

el.jump.addEventListener('click', () => {
  scrollToBottom();
  clearJump();
});

el.groupMembers.addEventListener('change', updateSelectedCount);

// Eye button: show or hide the typed password (handy on a phone keyboard).
el.togglePassword.addEventListener('click', () => {
  const show = el.password.type === 'password';
  el.password.type = show ? 'text' : 'password';
  el.togglePassword.classList.toggle('on', show);
  el.togglePassword.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
});

el.newGroupButton.addEventListener('click', showNewGroup);
el.groupCancel.addEventListener('click', showPeople);
el.newGroup.addEventListener('submit', (event) => {
  event.preventDefault();
  createGroup();
});

el.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  // Sent exactly as typed, so leading/trailing spaces and new lines survive.
  // trim() only stops a message that is nothing but whitespace.
  const body = el.draft.value;
  if (!body.trim()) return;
  send(body);
  el.draft.value = '';
  resizeDraft();
  el.draft.focus();
});

// Enter sends, Shift+Enter adds a new line. isComposing leaves IME input alone.
el.draft.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    el.composer.requestSubmit();
  }
});

el.draft.addEventListener('input', resizeDraft);

el.useHere.addEventListener('click', () => {
  el.replaced.hidden = true;
  reconnectAttempts = 0;
  connect();
});

el.username.value = store.get(NAME_STORAGE_KEY) || '';
el.protocol.value = store.get(PROTOCOL_STORAGE_KEY) === 'B' ? 'B' : 'A';

// The A / B chips on the login screen drive the real <select>, which the rest of the code reads.
function syncProtocolChips() {
  for (const chip of document.querySelectorAll('[data-protocol]')) {
    chip.setAttribute('aria-pressed', String(chip.dataset.protocol === el.protocol.value));
  }
}
for (const chip of document.querySelectorAll('[data-protocol]')) {
  chip.addEventListener('click', () => {
    el.protocol.value = chip.dataset.protocol;
    syncProtocolChips();
  });
}
syncProtocolChips();
setInterval(checkAckTimeouts, 1000);
setInterval(checkConnection, 1000);

// The network is back (e.g. airplane mode turned off): reconnect now instead of waiting
// for the watchdog or the backoff timer, so missed messages appear straight away.
window.addEventListener('online', () => {
  if (!token || el.chat.hidden || !el.replaced.hidden) return; // not in a chat, or replaced
  abandonSocket();
  reconnectAttempts = 0;
  connect();
});

// Already logged in on this device: go straight to the chat. If the token is no
// longer valid, the server answers bad_token and onError shows the login screen.
token = store.get(TOKEN_STORAGE_KEY);
if (token && el.username.value) enterChat(el.username.value);
