const crypto = require('crypto');
const { defaultProtocol } = require('./protocols');
const metrics = require('./metrics');
const OPEN = 1; // WebSocket.OPEN

// Every 4 s each connection is pinged. One without a pong by the next round is dead
// (e.g. its phone went into airplane mode, which closes nothing), so it is dropped
// 4–8 s after it went silent and the connection count stays true.
const HEARTBEAT_MS = 4000;

/**
 * All currently connected clients, keyed by client id.
 * @type {Map<string, { id: string, ws: object, protocol: object, userId: number|null, username: string|null,
 *   joined: boolean, alive: boolean, pingSentAt: number, rttMs: number|null }>}
 */
const clients = new Map();

// protocol is chosen by server.js from the connection URL; A if none was asked for.
function add(ws, protocol = defaultProtocol) {
  const client = {
    id: crypto.randomUUID(),
    ws,
    // The wire format this client speaks. Stored per client (not globally) so
    // clients using different protocols can share the same chat.
    protocol,
    userId: null, // database id of the logged-in user, set by a valid hello
    username: null,
    joined: false,
    alive: true, // answered the last ping
    pingSentAt: 0,
    rttMs: null, // last ping round-trip time: the network latency to this phone
  };
  // Browsers answer WebSocket pings automatically, so a pong proves the phone is reachable.
  ws.on('pong', () => {
    client.alive = true;
    client.rttMs = Date.now() - client.pingSentAt;
  });
  clients.set(client.id, client);
  return client;
}

function remove(client) {
  clients.delete(client.id);
}

function sendRaw(client, data) {
  if (client.ws.readyState !== OPEN) return false;
  try {
    client.ws.send(data);
    metrics.recordBytesOut(Buffer.byteLength(data));
    return true;
  } catch (err) {
    console.error(`[${client.id}] send failed: ${err.message}`);
    return false;
  }
}

// payload is a plain object; the client's own protocol turns it into wire text.
function send(client, payload) {
  return sendRaw(client, client.protocol.encode(payload));
}

// Each client gets the payload in its own protocol. The cache encodes the payload
// once per protocol rather than once per client, as the old single JSON.stringify did.
function broadcast(payload) {
  const encoded = new Map(); // protocol name -> encoded text
  for (const client of clients.values()) {
    if (!client.joined) continue;
    const { protocol } = client;
    if (!encoded.has(protocol.name)) encoded.set(protocol.name, protocol.encode(payload));
    sendRaw(client, encoded.get(protocol.name));
  }
}

// One-to-one delivery: only the connections of these users get the payload.
function sendToUsers(userIds, payload) {
  for (const client of clients.values()) {
    if (client.joined && userIds.includes(client.userId)) send(client, payload);
  }
}

function findByUsername(username) {
  for (const client of clients.values()) {
    if (client.joined && client.username === username) return client;
  }
  return null;
}

// Stops the client taking part straight away; remove() still runs from its 'close' event.
function evict(client, code, reason) {
  client.joined = false;
  client.ws.close(code, reason);
}

// One heartbeat round (server.js runs it every HEARTBEAT_MS).
function heartbeat() {
  for (const client of clients.values()) {
    if (!client.alive) {
      // No pong since the last round. terminate() drops the socket at once (close() would
      // wait for a closing handshake the dead phone can't answer); its 'close' event
      // then runs remove(), as for any other closed socket.
      client.ws.terminate();
      continue;
    }
    client.alive = false;
    client.pingSentAt = Date.now();
    try {
      client.ws.ping(); // WebSocket control frame: answered by the browser, invisible to the page
    } catch {
      continue; // socket already closing; its 'close' event cleans up
    }
    // Pages can't see ping frames, so they also get this small chat-level heartbeat. A page
    // that hears nothing for a while knows its connection is dead and reconnects.
    send(client, { type: 'ping' });
  }
}

// What /metrics shows about connections right now.
function stats() {
  const byProtocol = {};
  const online = [];
  const rtts = [];
  for (const client of clients.values()) {
    byProtocol[client.protocol.name] = (byProtocol[client.protocol.name] || 0) + 1;
    if (client.joined) online.push(client.username);
    if (client.rttMs !== null) rtts.push(client.rttMs);
  }
  const avgRttMs = rtts.length ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : null;
  return {
    open: clients.size, // every open socket, logged in or not
    joined: online.length, // sockets that sent a valid hello
    online: online.sort((a, b) => a.localeCompare(b)),
    byProtocol,
    avgRttMs, // average of each connection's last ping round trip
  };
}

module.exports = {
  HEARTBEAT_MS, add, remove, send, broadcast, sendToUsers, findByUsername, evict, heartbeat, stats,
};
