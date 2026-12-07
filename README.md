# Real-Time Client-Server Messaging System (CSEN 503)

A real-time chat app for a local Wi-Fi network. One laptop runs the server, and each phone joins from its browser — nothing to install. Users register, chat one-to-one or in groups, and get every message exactly once, even after going offline or a server restart.

The full design document (layers, protocols, features, performance) is in [`docs/design.pdf`](docs/design.pdf).

## Features

- **Real-time chat** over WebSocket (TCP): one-to-one chats, each with its own chat log.
- **Two application-layer protocols**, chosen on the login screen:
  - **Protocol A** — JSON objects (`{"type":"msg", ...}`)
  - **Protocol B** — compact text (`MSG|id|to|group|body`)
  - Phones on A and phones on B chat with each other in the same conversation.
- **Additional feature 1 — Registration + persistent storage:** username/password accounts (salted scrypt hashes), login tokens, and all messages saved in SQLite, so history survives server restarts and appears on any device.
- **Additional feature 2 — Group chat:** create a group of 3+ members; every member gets every message, including members who were offline.
- **Reliability:** acks + automatic retry (no loss), message ids + database check (no duplicates), sequence numbers (correct order), automatic catch-up after reconnecting.
- **Live metrics page** (`/metrics.html`): connections, users online, messages/s, bytes/s in and out, average round-trip time.
- **Benchmark page** (`/bench.html`): measures latency, message size and scalability for the report.

## Requirements

- **Node.js 22.13 or newer** (the built-in `node:sqlite` is used — no database server to install)
- A laptop and phones on the **same Wi-Fi network or hotspot**

## How to run

```bash
git clone https://github.com/Bishlawy2006/NetworksFinal.git
cd NetworksFinal
npm install
npm start
```

The server prints its addresses:

```
Local:   http://localhost:3000
Network: http://192.168.1.20:3000      <- open this on each phone
Metrics: http://localhost:3000/metrics.html
```

1. Open the **Network** address on each phone (same Wi-Fi as the laptop).
2. **Register** with a username and password (6+ characters) and pick **Protocol A or B**.
3. Tap a person to open a one-to-one chat, or **New group** to create a group (you + at least 2 others).
4. Open **`/metrics.html`** on the laptop to watch the live server metrics.

Options:

| Command | What it does |
|---|---|
| `npm start` | Normal server on port 3000, data in `data/chat.db` |
| `PORT=4000 npm start` | Use another port |
| `npm run bench-server` | Server for benchmarking, uses a separate `data/bench.db` |

**Before a demo:** set every phone's auto-lock to 10 minutes, and check that the hotspot does not use *client isolation* (phones must be able to reach the laptop).

## Running the benchmark

1. `npm run bench-server`
2. Open `http://<laptop-ip>:3000/bench.html` on a phone (or the laptop).
3. Type the setup in **Setup notes** (device, network, distance to the access point), then press **Run full plan**.
4. Press **Copy as Markdown** or **Download CSV** for the results.

## Project structure

```
networks/
├── server.js                  Entry point: HTTP server, static files, /api routes, /metrics, WebSocket /ws
├── package.json
├── docs/
│   └── design.pdf             Design document (3 pages)
├── server/
│   ├── connections.js         Connected clients, send / broadcast, heartbeat (ping/pong)
│   ├── messages.js            Chat rules: hello, msg, ack, groups, catch-up, duplicates
│   ├── db.js                  SQLite tables and queries (users, sessions, messages, groups)
│   ├── auth.js                Register / login, scrypt password hashing, tokens
│   ├── metrics.js             Live counters: messages/s, bytes/s
│   └── protocols/
│       ├── index.js           Protocol list (default: A)
│       ├── errors.js          Shared error type for broken frames
│       ├── protocolA.js       Protocol A: JSON
│       └── protocolB.js       Protocol B: "TYPE|field|..." text
├── public/                    Runs on the phone
│   ├── index.html             Login / register screen + chat screen
│   ├── app.js                 Client logic: connect, send, acks, retries, reconnect, chats
│   ├── protocol.js            Protocol A and B encode/decode for the browser
│   ├── metrics.html / .js     Live metrics dashboard
│   └── bench.html / .js       Performance benchmark
└── data/                      SQLite database (created on first run, not in git)
```

## How it works (short)

- **Network/link layer:** laptop and phones on one Wi-Fi LAN; the server listens on `0.0.0.0:3000` and prints the laptop's IPv4 address.
- **Transport layer:** each phone keeps one WebSocket (TCP) connection to `/ws?protocol=A|B`. The server pings every 4 s and drops silent connections; phones reconnect automatically with backoff.
- **Application layer:** Protocol A (JSON) or B (text) carries `hello`, `welcome`, `msg`, `ack`, `users`, `group`, `ping` and `error` messages. Both decode to the same objects, so the chat logic is written once.
- **Delivery guarantees:** every message has a client id; the server stores it once (`UNIQUE(sender, id)`), acks it, and gives it a sequence number. Unacked messages are resent after 5 s; on reconnect the phone asks for everything after its last sequence number.

## HTTP API

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/register` | `{ username, password }` | `{ token, username }` or `{ error }` (400 / 409) |
| POST | `/api/login` | `{ username, password }` | `{ token, username }` or `{ error }` (401) |
| GET | `/metrics` | – | Live server statistics (JSON) |
