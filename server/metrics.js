// server/metrics.js: real-time stats for monitoring and debugging, served as JSON at
// /metrics and shown live on /metrics.html. It only counts; connections.js reports the
// connection numbers, so this file doesn't depend on it.

const BUCKETS = 60; // one bucket per second, so memory stays fixed however busy the chat gets
const RATE_WINDOW_SECONDS = 10; // rates are averaged over the last 10 s so they don't jump around

const startedAt = Date.now();

// A counter that remembers how much was added in each of the last 60 seconds.
function createCounter() {
  const bucketSecond = new Array(BUCKETS).fill(-1);
  const bucketCount = new Array(BUCKETS).fill(0);
  let total = 0;
  return {
    add(amount) {
      total += amount;
      const second = Math.floor(Date.now() / 1000);
      const index = second % BUCKETS;
      if (bucketSecond[index] !== second) { // this bucket still holds a second from a minute ago
        bucketSecond[index] = second;
        bucketCount[index] = 0;
      }
      bucketCount[index] += amount;
    },
    total() {
      return total;
    },
    inLast(seconds, now) {
      const currentSecond = Math.floor(now / 1000);
      let sum = 0;
      for (let i = 0; i < BUCKETS; i++) {
        if (bucketSecond[i] > currentSecond - seconds) sum += bucketCount[i];
      }
      return sum;
    },
  };
}

const messages = createCounter();
const bytesIn = createCounter(); // WebSocket text received from phones
const bytesOut = createCounter(); // WebSocket text sent to phones (chat, acks, heartbeats)

function recordMessage() {
  messages.add(1);
}

function recordBytesIn(count) {
  bytesIn.add(count);
}

function recordBytesOut(count) {
  bytesOut.add(count);
}

function perSecond(counter, now) {
  return Number((counter.inLast(RATE_WINDOW_SECONDS, now) / RATE_WINDOW_SECONDS).toFixed(2));
}

// connectionStats comes from connections.stats(): who is connected right now.
function snapshot(connectionStats) {
  const now = Date.now();
  return {
    uptimeSeconds: Math.floor((now - startedAt) / 1000),
    connections: connectionStats,
    messages: {
      total: messages.total(),
      lastMinute: messages.inLast(BUCKETS, now),
      perSecond: perSecond(messages, now),
    },
    bytes: {
      inPerSecond: perSecond(bytesIn, now),
      outPerSecond: perSecond(bytesOut, now),
      inTotal: bytesIn.total(),
      outTotal: bytesOut.total(),
    },
  };
}

module.exports = { recordMessage, recordBytesIn, recordBytesOut, snapshot };
