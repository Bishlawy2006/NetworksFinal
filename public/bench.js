// public/bench.js: measures the chat for the report's performance evaluation.
//
// Method: every test client is a real WebSocket connection, logged in as its own test
// account (bench-1, bench-2, ...), opened from THIS page. A message is timed from just
// before ws.send() on the sender until it arrives at the recipient's socket. Because
// sender and recipient run in the same page, both times come from one clock
// (performance.now()), so the one-way latency needs no clock sync between devices.
// The path is: this device -> Wi-Fi -> server (decode, database write) -> Wi-Fi -> this device.
//
// Each client sends its messages one at a time (stop-and-wait: the next is sent after the
// server echoes the previous one back), so messages don't queue up behind each other and
// the numbers show the network and server, not a backlog. With N clients, N messages are
// in flight at once: that is the load for the scalability test.
'use strict';

const PASSWORD = 'benchmark-only';
const MESSAGE_TIMEOUT_MS = 10000; // no echo after 10 s: count it as lost and move on
const SETTLE_MS = 1000; // after the last send, wait for late deliveries before counting

// The fixed set of runs behind the report's three metrics (+ the feature comparison).
const PLAN = [
  // 1. Latency and 2. protocol comparison: same setup, A vs B, short and long messages
  { protocol: 'A', mode: 'direct', clients: 2, size: 100, count: 30 },
  { protocol: 'B', mode: 'direct', clients: 2, size: 100, count: 30 },
  { protocol: 'A', mode: 'direct', clients: 2, size: 1000, count: 30 },
  { protocol: 'B', mode: 'direct', clients: 2, size: 1000, count: 30 },
  // 3. Scalability: more clients, all sending at the same time
  ...[5, 10, 20].flatMap((clients) => ['A', 'B'].map((protocol) => ({ protocol, mode: 'direct', clients, size: 100, count: 20 }))),
  // Additional feature (group chat) vs one-to-one: same clients and size
  { protocol: 'A', mode: 'group', clients: 5, size: 100, count: 20 },
  { protocol: 'B', mode: 'group', clients: 5, size: 100, count: 20 },
  { protocol: 'A', mode: 'group', clients: 10, size: 100, count: 20 },
  { protocol: 'B', mode: 'group', clients: 10, size: 100, count: 20 },
];

const el = {
  config: document.getElementById('config'),
  protocol: document.getElementById('protocol'),
  mode: document.getElementById('mode'),
  clients: document.getElementById('clients'),
  size: document.getElementById('size'),
  count: document.getElementById('count'),
  notes: document.getElementById('notes'),
  run: document.getElementById('run'),
  runPlan: document.getElementById('run-plan'),
  copy: document.getElementById('copy'),
  download: document.getElementById('download'),
  clear: document.getElementById('clear'),
  status: document.getElementById('status'),
  results: document.getElementById('results'),
  markdown: document.getElementById('markdown'),
};

const results = []; // one row per run, in the order they ran
const encoder = new TextEncoder();
const scheme = location.protocol === 'https:' ? 'wss' : 'ws';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bytesOf = (text) => encoder.encode(text).length; // UTF-8 size, as on the wire

function setStatus(text, isError) {
  el.status.textContent = text;
  el.status.dataset.state = isError ? 'error' : '';
}

// ASCII text, so the size in characters is also the size in bytes.
function bodyOfSize(size) {
  const text = 'The quick brown fox jumps over the lazy dog. ';
  return text.repeat(Math.ceil(size / text.length)).slice(0, size);
}

// Logs in as a test account, creating it on first use. Returns its token.
async function accountToken(name) {
  for (const action of ['login', 'register']) {
    const response = await fetch(`/api/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name, password: PASSWORD }),
    });
    if (response.ok) return (await response.json()).token;
  }
  throw new Error(`could not log in or register ${name}`);
}

// Opens one connection and joins. onFrame(client, msg, raw, at) gets every frame after
// the welcome. since/runId skip the history replay, so the test starts on a quiet line.
function openClient(protocolName, name, token, since, runId, onFrame) {
  return new Promise((resolve, reject) => {
    const protocol = Protocols[protocolName];
    const ws = new WebSocket(`${scheme}://${location.host}/ws?protocol=${protocolName}`);
    const client = { name, ws, protocol, welcome: null };
    const timer = setTimeout(() => reject(new Error(`${name}: no welcome`)), MESSAGE_TIMEOUT_MS);
    ws.onopen = () => ws.send(protocol.encode({ type: 'hello', token, since, runId }));
    ws.onerror = () => reject(new Error(`${name}: connection failed`));
    ws.onmessage = (event) => {
      const at = performance.now(); // first thing: the arrival time
      const msg = protocol.decode(event.data);
      if (!client.welcome && msg.type === 'welcome') {
        client.welcome = msg;
        clearTimeout(timer);
        resolve(client);
        return;
      }
      onFrame(client, msg, event.data, at);
    };
  });
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
  const round = (x) => Math.round(x * 10) / 10;
  if (!sorted.length) return { avg: null, median: null, p95: null, min: null, max: null };
  return {
    avg: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    median: round(pick(0.5)),
    p95: round(pick(0.95)),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
  };
}

// One measurement run. Returns a results row.
async function runOnce({ protocol, mode, clients, size, count }) {
  if (clients < 2) throw new Error('need at least 2 clients');
  if (mode === 'group' && clients < 3) throw new Error('a group needs at least 3 clients');
  const names = Array.from({ length: clients }, (_, i) => `bench-${i + 1}`);
  setStatus(`Logging in ${clients} test accounts…`);
  const tokens = await Promise.all(names.map(accountToken));

  // A first, throwaway connection learns the server's runId and last seq. The real
  // connections then say "I've seen everything up to here", so no history is replayed.
  const probe = await openClient(protocol, names[0], tokens[0], 0, null, () => {});
  const { runId, lastSeq } = probe.welcome;
  probe.ws.close();

  const sends = new Map(); // message id -> { at, echoed (resolve fn) }
  const samples = []; // latency of every delivery to a recipient, ms
  let bytesDown = 0;
  let downCount = 0;
  let groupReady = null;
  const groupName = `bench-${Date.now()}`;

  const onFrame = (client, msg, raw, at) => {
    if (msg.type === 'group' && msg.name === groupName && groupReady) groupReady(msg.id);
    if (msg.type !== 'msg') return;
    const sent = sends.get(msg.id);
    if (!sent) return; // not from this run
    if (msg.from === client.name) {
      sent.echoed(); // the sender's own copy: the server has stored and delivered it
    } else {
      samples.push(at - sent.at);
      bytesDown += bytesOf(raw);
      downCount += 1;
    }
  };

  setStatus(`Connecting ${clients} clients with protocol ${protocol}…`);
  const conns = [];
  for (const [i, name] of names.entries()) {
    conns.push(await openClient(protocol, name, tokens[i], lastSeq, runId, onFrame));
  }

  let groupId = null;
  if (mode === 'group') {
    // One group with every test client in it.
    const ready = new Promise((resolve) => { groupReady = resolve; });
    conns[0].ws.send(conns[0].protocol.encode({ type: 'group_create', name: groupName, members: names.slice(1) }));
    groupId = await Promise.race([ready, wait(MESSAGE_TIMEOUT_MS).then(() => { throw new Error('group not created'); })]);
  }
  await wait(300); // let the joins settle before timing anything

  const body = bodyOfSize(size);
  const tag = Math.random().toString(36).slice(2, 8); // keeps message ids unique per run
  let bytesUp = 0;
  let upCount = 0;
  let done = 0;
  const total = clients * count;

  // Every client sends `count` messages, stop-and-wait, all clients at the same time.
  // One-to-one: client i sends to client i+1 (a ring). Group: everyone sends to the group.
  await Promise.all(conns.map(async (client, i) => {
    for (let n = 0; n < count; n += 1) {
      const id = `${tag}-${i}-${n}`;
      const msg = mode === 'group'
        ? { type: 'msg', id, to: null, group: groupId, body }
        : { type: 'msg', id, to: names[(i + 1) % clients], group: null, body };
      const frame = client.protocol.encode(msg);
      bytesUp += bytesOf(frame);
      upCount += 1;
      const echoed = new Promise((resolve) => {
        sends.set(id, { at: performance.now(), echoed: resolve });
        client.ws.send(frame);
      });
      await Promise.race([echoed, wait(MESSAGE_TIMEOUT_MS)]);
      done += 1;
      if (done % 10 === 0) setStatus(`Sending… ${done}/${total}`);
    }
  }));
  await wait(SETTLE_MS);
  for (const client of conns) client.ws.close();

  const expected = mode === 'group' ? total * (clients - 1) : total;
  return {
    protocol, mode, clients, size,
    samples: samples.length,
    ...stats(samples),
    lost: expected - samples.length,
    bytesUp: Math.round(bytesUp / upCount),
    bytesDown: downCount ? Math.round(bytesDown / downCount) : null,
  };
}

// ---------- results ----------

const COLUMNS = [
  ['protocol', 'Protocol'], ['mode', 'Mode'], ['clients', 'Clients'], ['size', 'Size (B)'],
  ['samples', 'Samples'], ['avg', 'Avg ms'], ['median', 'Median ms'], ['p95', 'p95 ms'],
  ['min', 'Min ms'], ['max', 'Max ms'], ['lost', 'Lost'], ['bytesUp', 'Bytes/msg up'],
  ['bytesDown', 'Bytes/msg down'],
];

const show = (value) => (value === null || value === undefined ? '–' : String(value));

function addResult(row) {
  results.push(row);
  const tr = document.createElement('tr');
  for (const [key] of COLUMNS) {
    const td = document.createElement('td');
    td.textContent = key === 'mode' ? (row.mode === 'group' ? 'Group' : 'One-to-one') : show(row[key]);
    tr.append(td);
  }
  el.results.append(tr);
}

function setupLine() {
  const notes = el.notes.value.trim();
  return `Setup: ${notes || '(no notes)'} · ${navigator.userAgent} · ${new Date().toLocaleString()}`;
}

function toMarkdown() {
  const header = `| ${COLUMNS.map(([, title]) => title).join(' | ')} |`;
  const rule = `| ${COLUMNS.map(() => '---').join(' | ')} |`;
  const rows = results.map((row) => `| ${COLUMNS.map(([key]) => (key === 'mode' ? (row.mode === 'group' ? 'Group' : 'One-to-one') : show(row[key]))).join(' | ')} |`);
  return [setupLine(), '', header, rule, ...rows].join('\n');
}

function toCsv() {
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  const lines = [COLUMNS.map(([, title]) => quote(title)).join(',')];
  for (const row of results) lines.push(COLUMNS.map(([key]) => quote(show(row[key]))).join(','));
  return [`# ${setupLine()}`, ...lines].join('\n');
}

// ---------- buttons ----------

function setBusy(busy) {
  for (const button of [el.run, el.runPlan, el.clear]) button.disabled = busy;
}

async function runAll(configs) {
  setBusy(true);
  try {
    for (const [i, config] of configs.entries()) {
      const label = `${config.protocol} ${config.mode} ${config.clients} clients ${config.size} B`;
      setStatus(`Run ${i + 1}/${configs.length}: ${label}`);
      addResult(await runOnce(config));
      await wait(500); // a short gap so one run's traffic never overlaps the next
    }
    setStatus(`Done: ${configs.length} run(s). Copy the results for the report.`);
  } catch (err) {
    setStatus(`Stopped: ${err.message}`, true);
  } finally {
    setBusy(false);
  }
}

el.config.addEventListener('submit', (event) => {
  event.preventDefault();
  runAll([{
    protocol: el.protocol.value,
    mode: el.mode.value,
    clients: Number(el.clients.value),
    size: Number(el.size.value),
    count: Number(el.count.value),
  }]);
});

el.runPlan.addEventListener('click', () => runAll(PLAN));

el.copy.addEventListener('click', async () => {
  el.markdown.value = toMarkdown();
  el.markdown.hidden = false; // also shown, in case the clipboard is blocked on plain HTTP
  try {
    await navigator.clipboard.writeText(el.markdown.value);
    setStatus('Copied as Markdown.');
  } catch {
    el.markdown.select();
    setStatus('Clipboard not available here: select the text below and copy it.');
  }
});

el.download.addEventListener('click', () => {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([toCsv()], { type: 'text/csv' }));
  link.download = 'benchmark.csv';
  link.click();
  URL.revokeObjectURL(link.href);
});

el.clear.addEventListener('click', () => {
  results.length = 0;
  el.results.replaceChildren();
  el.markdown.hidden = true;
  setStatus('Ready.');
});
