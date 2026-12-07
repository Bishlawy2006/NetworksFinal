// public/protocol.js: the client's two wire formats. A plain script (no modules, no
// build step) that sets window.Protocols, loaded before app.js. Both protocols turn
// the same message objects into text and back, so app.js never deals with the format.
// They must match server/protocols/protocolA.js and protocolB.js exactly.
'use strict';

(function () {
  // ---------- Protocol A: one JSON object per frame ----------
  const A = {
    name: 'A',
    encode(obj) {
      return JSON.stringify(obj);
    },
    decode(raw) {
      const obj = JSON.parse(raw);
      if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
        throw new Error('not a JSON object');
      }
      return obj;
    },
  };

  // ---------- Protocol B: "TYPE|field|field..." per frame ----------
  // Text fields are percent-encoded so they can never contain the "|" separator.
  const SEP = '|';

  function text(value) {
    return encodeURIComponent(value == null ? '' : String(value));
  }

  function untext(field) {
    return decodeURIComponent(field); // throws URIError on bad encoding
  }

  function unnumber(field) {
    if (!/^\d+$/.test(field)) throw new Error(`not a number: ${field}`);
    return Number(field);
  }

  // An empty field means "no value": e.g. "to" in a group message.
  function textOrNull(value) {
    return value == null ? '' : text(value);
  }

  // Fields are known by position, so each type has a fixed field count.
  function fieldsOf(raw, count) {
    const fields = raw.split(SEP);
    if (fields.length !== count) {
      throw new Error(`${fields[0]} needs ${count} fields, got ${fields.length}`);
    }
    return fields;
  }

  const B = {
    name: 'B',

    // phone -> server: only hello and msg are ever sent
    encode(obj) {
      switch (obj.type) {
        case 'hello':
          // HELLO|token|since|runId. runId is null before the first welcome; it goes
          // out as an empty field.
          return ['HELLO', text(obj.token), obj.since, text(obj.runId)].join(SEP);
        case 'msg':
          // MSG|id|to|group|body: one of to / group is set, the other is an empty field
          return ['MSG', text(obj.id), textOrNull(obj.to), obj.group == null ? '' : obj.group, text(obj.body)].join(SEP);
        case 'group_create':
          return ['NEWGROUP', text(obj.name), ...obj.members.map(text)].join(SEP);
        default:
          throw new Error(`protocol B cannot encode type: ${obj.type}`);
      }
    },

    // server -> phone: returns the same objects Protocol A would give
    decode(raw) {
      const type = raw.split(SEP, 1)[0];
      switch (type) {
        case 'WELCOME': {
          const [, username, lastSeq, runId] = fieldsOf(raw, 4);
          return { type: 'welcome', username: untext(username), lastSeq: unnumber(lastSeq), runId: untext(runId) };
        }
        case 'MSG': {
          const [, seq, id, from, to, group, ts, body] = fieldsOf(raw, 8);
          return {
            type: 'msg', seq: unnumber(seq), id: untext(id), from: untext(from),
            to: to === '' ? null : untext(to), group: group === '' ? null : unnumber(group),
            ts: unnumber(ts), body: untext(body),
          };
        }
        case 'GROUP': {
          const [, id, name, ...members] = raw.split(SEP);
          if (name === undefined) throw new Error('GROUP needs an id and a name');
          return { type: 'group', id: unnumber(id), name: untext(name), members: members.map(untext) };
        }
        case 'USERS':
          // Any number of names. "USERS" alone (no names) gives an empty list.
          return { type: 'users', users: raw.split(SEP).slice(1).map(untext) };
        case 'ACK': {
          const [, id, seq] = fieldsOf(raw, 3);
          return { type: 'ack', id: untext(id), seq: unnumber(seq) };
        }
        case 'ERR': {
          const [, code] = fieldsOf(raw, 2);
          return { type: 'error', code: untext(code) };
        }
        case 'PING':
          fieldsOf(raw, 1); // heartbeat: no fields
          return { type: 'ping' };
        default:
          throw new Error(`unknown type: ${type}`);
      }
    },
  };

  window.Protocols = { A, B };
})();
