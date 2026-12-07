// server.js: entry point. Serves the client from /public, exposes the WebSocket
// endpoint at /ws, and wires each socket to the connections and messages modules.
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const connections = require('./server/connections');
const messages = require('./server/messages');
const metrics = require('./server/metrics');
const auth = require('./server/auth');
const { defaultProtocol, getProtocol } = require('./server/protocols');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0'; // All interfaces, so phones on the LAN can connect.

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

// JSON for /metrics.html, which polls it every second to show the numbers live.
app.get('/metrics', (req, res) => {
  res.set('Cache-Control', 'no-store'); // every request must show the current numbers
  res.json(metrics.snapshot(connections.stats()));
});

// Login and registration are plain HTTP, not WebSocket: the client gets a token first,
// then sends that token in its hello. 2kb is plenty for a name and password and stops
// huge bodies being parsed.
app.use(express.json({ limit: '2kb' }));

// The HTTP status for each error code auth.js can return.
const AUTH_STATUS = { bad_username: 400, bad_password: 400, username_taken: 409, bad_login: 401 };

function sendAuthResult(res, result) {
  res.set('Cache-Control', 'no-store'); // the response holds a login token: never cache it
  if (result.error) {
    res.status(AUTH_STATUS[result.error]).json({ error: result.error });
  } else {
    res.json({ token: result.token, username: result.username });
  }
}

// Express 5 passes errors from async handlers to the error handler below.
// Passwords and tokens are never logged.
app.post('/api/register', async (req, res) => {
  const { username, password } = req.body || {}; // body is undefined if it wasn't JSON
  const result = await auth.register(username, password);
  sendAuthResult(res, result);
  if (!result.error) messages.announceUsers(); // open phones see the new user in their list
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  sendAuthResult(res, await auth.login(username, password));
});

// Answers bad JSON, oversized bodies and unexpected errors with JSON, like the rest of
// the API, instead of Express's default HTML page.
app.use((err, req, res, next) => {
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('request failed:', err);
  res.status(status).json({ error: status === 500 ? 'server_error' : 'bad_request' });
});

const server = http.createServer(app);

// maxPayload makes ws close oversize frames with code 1009, so a client can't
// exhaust the server's memory. 32 KiB, not 16: Protocol B percent-encodes the body,
// so a 2000-character message in a non-Latin script can grow to about 18 KiB.
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 32 * 1024 });

wss.on('connection', (ws, req) => {
  // The client picks its wire format in the URL: /ws?protocol=A or /ws?protocol=B.
  // It is fixed for the whole connection, so both sides always agree on the format.
  // (ws matches path '/ws' ignoring the query string.)
  const requested = new URL(req.url, 'http://localhost').searchParams.get('protocol');
  const protocol = requested === null ? defaultProtocol : getProtocol(requested);
  if (!protocol) {
    // 1008 = policy violation: we can't talk to a client in a format we don't know,
    // so we refuse before it joins rather than send it frames it can't read.
    // The handlers below are never attached, so catch errors here: an 'error' event
    // with no listener would crash the whole server.
    ws.on('error', () => {});
    ws.close(1008, 'unknown protocol');
    return;
  }
  const client = connections.add(ws, protocol);
  console.log(`[${client.id}] connected with protocol ${protocol.name}`);

  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      ws.close(1003, 'text only');
      return;
    }
    metrics.recordBytesIn(raw.length); // raw is a Buffer, so this is the size on the wire
    try {
      messages.handle(client, raw.toString());
    } catch (err) {
      console.error(`[${client.id}] message handling failed:`, err);
    }
  });

  // 'close' always follows 'error', so cleanup lives only in the close handler.
  ws.on('close', () => connections.remove(client));
  ws.on('error', (err) => console.error(`[${client.id}] socket error: ${err.message}`));
});

// Finds dead connections and keeps each page's watchdog fed (see connections.heartbeat).
setInterval(connections.heartbeat, connections.HEARTBEAT_MS);

function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((iface) => (iface.family === 'IPv4' || iface.family === 4) && !iface.internal)
    .map((iface) => iface.address);
}

server.listen(PORT, HOST, () => {
  console.log(`Local:   http://localhost:${PORT}`);
  for (const address of lanAddresses()) {
    console.log(`Network: http://${address}:${PORT}`);
  }
  console.log(`Metrics: http://localhost:${PORT}/metrics.html`);
  if (process.argv.includes('--bench')) {
    console.log(`Benchmark mode (data/bench.db): open http://<this-ip>:${PORT}/bench.html on the device to measure`);
  }
});
