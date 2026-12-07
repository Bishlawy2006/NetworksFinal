// server/protocols/protocolB.js: Protocol B, a compact text format. Each WebSocket
// text frame is one line of fields separated by "|", with the message type first:
//
//   HELLO|token|since|runId             (phone -> server)
//   MSG|id|to|group|body                (phone -> server; "to" OR "group" is set, the other empty)
//   NEWGROUP|name|member|member|...     (phone -> server, any number of members)
//   WELCOME|username|lastSeq|runId      (server -> phone)
//   USERS|name|name|...                 (server -> phone, any number of names)
//   GROUP|id|name|member|member|...     (server -> phone, any number of members)
//   MSG|seq|id|from|to|group|ts|body    (server -> phone; "to" OR "group" is set)
//   ACK|id|seq                          (server -> phone)
//   PING                                (server -> phone, heartbeat, no fields)
//   ERR|code                            (server -> phone)
//
// Fields are known by position, not by name, so no key names travel on the wire.
// decode() returns exactly the object Protocol A would produce, so messages.js
// handles both protocols with the same code.
const { ProtocolError } = require('./errors');

const name = 'B';
const SEP = '|';

// ---------- field helpers ----------

// encodeURIComponent turns "|" into %7C (and newlines into %0A), so a text field
// can never contain the separator and a frame always splits into the right fields.
function text(value) {
  return encodeURIComponent(value == null ? '' : String(value));
}

function untext(field) {
  try {
    return decodeURIComponent(field);
  } catch {
    // e.g. "%E0" is not valid UTF-8: decodeURIComponent throws URIError
    throw new ProtocolError('bad_envelope', 'bad percent-encoding');
  }
}

// An empty field means "no value" (null): e.g. "to" in a group message.
function textOrNull(value) {
  return value == null ? '' : text(value);
}

function unnumberOrNull(field) {
  return field === '' ? null : unnumber(field);
}

// Numbers are plain decimal digits only: "-1", "1.5", "1e3" or "abc" are rejected
// rather than silently turned into odd values by Number().
function unnumber(field) {
  if (!/^\d+$/.test(field) || !Number.isSafeInteger(Number(field))) {
    throw new ProtocolError('bad_envelope', `not a number: ${field}`);
  }
  return Number(field);
}

// ---------- encode: server -> phone ----------

function encode(obj) {
  switch (obj.type) {
    case 'welcome':
      return ['WELCOME', text(obj.username), obj.lastSeq, text(obj.runId)].join(SEP);
    case 'msg':
      // body goes last: it is the longest field and the only one a user types freely
      return ['MSG', obj.seq, text(obj.id), text(obj.from), textOrNull(obj.to), obj.group == null ? '' : obj.group,
        obj.ts, text(obj.body)].join(SEP);
    case 'users':
      // The only variable-length type: one field per name. Names are percent-encoded
      // like every text field, so a "|" in a name can't split it.
      return ['USERS', ...obj.users.map(text)].join(SEP);
    case 'group':
      return ['GROUP', obj.id, text(obj.name), ...obj.members.map(text)].join(SEP);
    case 'ack':
      return ['ACK', text(obj.id), obj.seq].join(SEP);
    case 'error':
      return ['ERR', text(obj.code)].join(SEP);
    case 'ping':
      return 'PING';
    default:
      // Only our own code calls encode, so an unknown type is a bug, not bad input.
      throw new Error(`protocol B cannot encode type: ${obj.type}`);
  }
}

// ---------- decode: phone -> server ----------

function decode(raw) {
  const fields = String(raw).split(SEP);
  const type = fields[0];

  // The type must be uppercase letters. This rejects an empty frame, and stops a
  // lowercase "msg|..." being lowercased below into a real type with no fields.
  if (!/^[A-Z]+$/.test(type)) {
    throw new ProtocolError('bad_envelope', 'missing or invalid type');
  }
  // Each type has a fixed number of fields; any other count means a broken frame.
  const expect = (count) => {
    if (fields.length !== count) {
      throw new ProtocolError('bad_envelope', `${type} needs ${count} fields, got ${fields.length}`);
    }
  };

  switch (type) {
    case 'HELLO': {
      expect(4);
      // The login token replaces the username: the server looks the name up itself.
      const [, token, since, runId] = fields;
      const msg = { type: 'hello', token: untext(token) };
      // Empty means "not given": since is left out, runId is null (as A sends before
      // the first welcome). messages.js treats both as "start from the beginning".
      if (since !== '') msg.since = unnumber(since);
      msg.runId = runId === '' ? null : untext(runId);
      return msg;
    }
    case 'MSG': {
      expect(5);
      const [, id, to, group, body] = fields;
      return { type: 'msg', id: untext(id), to: to === '' ? null : untext(to), group: unnumberOrNull(group), body: untext(body) };
    }
    case 'NEWGROUP': {
      // Variable length: at least the name. messages.js checks the member count.
      if (fields.length < 2) throw new ProtocolError('bad_envelope', 'NEWGROUP needs a name');
      const [, name, ...members] = fields;
      return { type: 'group_create', name: untext(name), members: members.map(untext) };
    }
    default:
      // Well-formed but unknown: let messages.js answer 'unknown_type', as it does for A.
      return { type: type.toLowerCase() };
  }
}

module.exports = { name, encode, decode };
