const connections = require('./connections');
const metrics = require('./metrics');
const db = require('./db');
const auth = require('./auth');
const { ProtocolError } = require('./protocols/errors');

const MAX_BODY = 2000;
const MAX_GROUP_NAME = 40;
const MIN_GROUP_OTHERS = 2; // a group is 3+ people; two people already have a one-to-one chat
const MAX_GROUP_OTHERS = 50;
const CLOSE_REPLACED = 4001; // close code: another connection took over this username

// History and seq numbers now live in the database, so they survive restarts. RUN_ID
// is the database's id (made once, stored in meta), so it stays the same across
// restarts and clients keep their history. It only changes if the database is deleted:
// then seq numbers start again at 1 and clients must reset.
const RUN_ID = db.getDbId();

function handle(client, raw) {
  let msg; // decode the raw frame with whichever protocol this client speaks
  try {
    msg = client.protocol.decode(raw);
  } catch (err) {
    // A malformed frame is the client's fault, so it gets an error reply with the
    // code the protocol chose ('bad_json' or 'bad_envelope'). Anything else is a
    // bug in our code, so it is rethrown for server.js to log.
    if (!(err instanceof ProtocolError)) throw err;
    sendError(client, err.code);
    return;
  }
  // From here on msg is a plain object, whatever the wire format was.
  switch (msg.type) {
    case 'hello':
      onHello(client, msg);
      break;
    case 'msg':
      onMsg(client, msg);
      break;
    case 'group_create':
      onGroupCreate(client, msg);
      break;
    default:
      sendError(client, 'unknown_type');
  }
}

function onHello(client, msg) {
  if (client.joined) { // a joined client can't rename itself or replay history
    sendError(client, 'already_joined');
    return;
  }
  // The token proves who this is. The username comes from the database, never from
  // the client, so nobody can join under someone else's name.
  const user = auth.userForToken(msg.token);
  if (!user) {
    sendError(client, 'bad_token');
    return;
  }
  const name = user.username;
  // `since` only means something within the run that issued those seq numbers
  const sameRun = msg.runId === RUN_ID;
  const lastMsg = sameRun && Number.isInteger(msg.since) && msg.since >= 0 ? msg.since : 0;

  // the name may be held by this person's old, dead connection, so the new one wins
  const previous = connections.findByUsername(name);
  if (previous) connections.evict(previous, CLOSE_REPLACED, 'replaced');

  client.userId = user.id;
  client.username = name;
  client.joined = true;

  // welcome goes first so the client can see a new runId and reset before the replay
  connections.send(client, { type: 'welcome', username: name, lastSeq: db.lastSeq(), runId: RUN_ID });
  // The people this user can chat with, before the history so the chat list is ready.
  connections.send(client, { type: 'users', users: db.listUsernames() });
  // Then this user's groups, so group messages in the history land in a known chat.
  for (const group of db.groupsOfUser(user.id)) connections.send(client, groupPayload(group));
  for (const stored of db.messagesSince(lastMsg, user.id)) {
    connections.send(client, { type: 'msg', ...stored });
  }
}

function onMsg(client, msg) {
  if (!client.joined) {
    sendError(client, 'not_joined');
    return;
  }
  // Stored exactly as typed: spaces, tabs and new lines at the ends are part of the
  // message. trim() is only used to refuse a message that is nothing but whitespace.
  const body = typeof msg.body === 'string' ? msg.body : '';
  const validId = typeof msg.id === 'string' && msg.id.length >= 1 && msg.id.length <= 64;
  if (!validId || !body.trim() || body.length > MAX_BODY) {
    sendError(client, 'bad_message');
    return;
  }

  // A message goes to exactly one target: another registered user (to) or a group the
  // sender belongs to (group). Both are checked in the database, so nobody can post into
  // a group they aren't in or start a chat with a made-up user.
  const toGroup = msg.group !== undefined && msg.group !== null;
  const toUser = msg.to !== undefined && msg.to !== null;
  let target = null;
  if (toGroup && !toUser && Number.isInteger(msg.group)) {
    const group = db.findGroup(msg.group);
    if (group && group.members.some((m) => m.id === client.userId)) target = { recipient: null, group };
  } else if (toUser && !toGroup && typeof msg.to === 'string') {
    const recipient = db.findUserByName(msg.to);
    if (recipient && recipient.id !== client.userId) target = { recipient, group: null };
  }
  if (!target) {
    sendError(client, 'bad_recipient');
    return;
  }

  // A retry (the ack got lost) has the same sender and id: re-send the ack, store nothing.
  // The lookup is in the database, so this also works after a server restart.
  const existing = db.findMessage(client.userId, msg.id);
  if (existing) {
    connections.send(client, { type: 'ack', id: msg.id, seq: existing.seq });
    return;
  }

  // Saved before the ack: once the client sees an ack, the message is on disk.
  const sender = { id: client.userId, username: client.username };
  const stored = db.saveMessage(msg.id, sender, target, body, Date.now());
  metrics.recordMessage(); // here so retries, which return earlier, aren't counted
  connections.send(client, { type: 'ack', id: msg.id, seq: stored.seq });
  // Only the people in this chat get it: the two people of a one-to-one chat, or every
  // member of the group. The sender is one of them, which confirms its own bubble.
  // Members who are offline get it later from the database when they reconnect.
  const readers = target.group ? target.group.members.map((m) => m.id) : [client.userId, target.recipient.id];
  connections.sendToUsers(readers, { type: 'msg', ...stored });
}

// Creates a group: the creator plus at least two other registered users.
function onGroupCreate(client, msg) {
  if (!client.joined) {
    sendError(client, 'not_joined');
    return;
  }
  const name = typeof msg.name === 'string' ? msg.name.trim() : '';
  const names = Array.isArray(msg.members) ? msg.members : [];
  // Each member must be a real user other than the creator; duplicates count once.
  const others = new Map();
  for (const memberName of names) {
    const user = typeof memberName === 'string' ? db.findUserByName(memberName) : null;
    if (!user || user.id === client.userId) {
      sendError(client, 'bad_group');
      return;
    }
    others.set(user.id, user);
  }
  if (!name || name.length > MAX_GROUP_NAME || others.size < MIN_GROUP_OTHERS || others.size > MAX_GROUP_OTHERS) {
    sendError(client, 'bad_group');
    return;
  }
  const groupId = db.createGroup(name, client.userId, [client.userId, ...others.keys()]);
  const group = db.findGroup(groupId);
  // Every member who is online sees the new group straight away; the others get it in
  // their next hello.
  connections.sendToUsers(group.members.map((m) => m.id), groupPayload(group));
}

// What phones receive about a group: its id, name and member names.
function groupPayload(group) {
  return { type: 'group', id: group.id, name: group.name, members: group.members.map((m) => m.username) };
}

// Called after a registration, so phones that are already open can chat with the new user
// right away, without reconnecting.
function announceUsers() {
  connections.broadcast({ type: 'users', users: db.listUsernames() });
}

function sendError(client, code) {
  connections.send(client, { type: 'error', code });
}

module.exports = { handle, announceUsers };
