// server/protocols/protocolA.js: Protocol A, the original wire format. Each WebSocket
// text frame is one JSON object with a `type` field (hello, welcome, msg, ack, error).
// Only the format lives here; what the messages mean stays in messages.js.
const { ProtocolError } = require('./errors');

const name = 'A';

// object -> text frame. The output is exactly what JSON.stringify produced before
// the refactor, so the existing client sees no difference on the wire.
function encode(obj) {
  return JSON.stringify(obj);
}

// text frame -> object. Throws a ProtocolError instead of returning null so the
// caller gets the precise reason, and so it can map it to the right error code.
function decode(raw) {
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    throw new ProtocolError('bad_json', `not valid JSON: ${err.message}`);
  }
  // Valid JSON can still be a number, string, null or array. The chat logic reads
  // fields like obj.type, so only a plain object counts as a message envelope.
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    throw new ProtocolError('bad_envelope', 'message must be a JSON object');
  }
  return obj;
}

module.exports = { name, encode, decode };
