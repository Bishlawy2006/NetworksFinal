// server/db.js: persistent storage in SQLite, using Node's built-in node:sqlite
// (Node 22.13+), so there is no extra npm dependency and no separate database server.
// Every query is a prepared statement with ? placeholders: user input is passed as a
// value, never pasted into the SQL text, so it can't change the query (SQL injection).
//
// The file is data/chat.db. `npm run bench-server` (node server.js --bench) uses
// data/bench.db instead, so benchmark accounts and messages never appear in the real chat.
// Set DB_PATH to use any other file, e.g. a throwaway database for tests.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_FILE = process.argv.includes('--bench') ? 'bench.db' : 'chat.db';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', DB_FILE);
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true }); // first run: data/ doesn't exist yet

const db = new DatabaseSync(DB_PATH);
// WAL (write-ahead log): a write appends to a log instead of rewriting pages in place,
// so writes are faster and a crash mid-write can't corrupt the database.
db.exec('PRAGMA journal_mode = WAL');
// SQLite ignores REFERENCES unless this is on, so a message can't point at a missing user.
db.exec('PRAGMA foreign_keys = ON');

// IF NOT EXISTS: the tables are created on the first start and kept on every later one.
//
// A message goes either to one user (recipient_id) or to a group (group_id), never both.
// A group message is stored ONCE, not once per member: who may read it is decided by
// group_members when it is delivered or caught up on.
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id          INTEGER PRIMARY KEY,
    username    TEXT UNIQUE COLLATE NOCASE,  -- NOCASE: "Ali" and "ali" are the same account
    pass_salt   TEXT,
    pass_hash   TEXT,
    created_at  INTEGER
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token       TEXT PRIMARY KEY,            -- SHA-256 of the login token, never the token itself
    user_id     INTEGER REFERENCES users(id),
    created_at  INTEGER
  );
  CREATE TABLE IF NOT EXISTS messages (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT, -- AUTOINCREMENT: a seq is never reused
    msg_id      TEXT,                        -- the client's own id, used to spot retries
    sender_id   INTEGER REFERENCES users(id),
    recipient_id INTEGER REFERENCES users(id), -- one-to-one: only sender and recipient see it
    group_id    INTEGER REFERENCES chat_groups(id), -- group: every member sees it
    body        TEXT,
    ts          INTEGER,
    UNIQUE (sender_id, msg_id)               -- one row per message, however often it is retried
  );
  -- "chat_groups", not "groups": GROUPS is an SQL keyword in SQLite.
  CREATE TABLE IF NOT EXISTS chat_groups (
    id          INTEGER PRIMARY KEY,
    name        TEXT,
    created_by  INTEGER REFERENCES users(id),
    created_at  INTEGER
  );
  CREATE TABLE IF NOT EXISTS group_members (
    group_id    INTEGER REFERENCES chat_groups(id),
    user_id     INTEGER REFERENCES users(id),
    PRIMARY KEY (group_id, user_id)          -- a user is in a group at most once
  );
  CREATE TABLE IF NOT EXISTS meta (
    key         TEXT PRIMARY KEY,
    value       TEXT
  );
`);

// A database made before group chat has a messages table without group_id. CREATE TABLE
// IF NOT EXISTS doesn't change an existing table, so add the column here; old rows keep
// NULL, which correctly means "not a group message".
const messageColumns = db.prepare('PRAGMA table_info(messages)').all().map((col) => col.name);
if (!messageColumns.includes('group_id')) {
  db.exec('ALTER TABLE messages ADD COLUMN group_id INTEGER REFERENCES chat_groups(id)');
}

// The database's own id, made once when the database is created. OR IGNORE keeps the
// existing value on every later start, so the id only changes if the database is deleted.
db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('db_id', ?)").run(crypto.randomUUID());
const DB_ID = db.prepare("SELECT value FROM meta WHERE key = 'db_id'").get().value;

// Prepared once at start-up, then reused for every call.
const stmt = {
  // ON CONFLICT DO NOTHING + RETURNING: a taken name returns no row instead of throwing
  createUser: db.prepare(`
    INSERT INTO users (username, pass_salt, pass_hash, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (username) DO NOTHING RETURNING id`),
  findUserByName: db.prepare('SELECT id, username, pass_salt, pass_hash FROM users WHERE username = ?'),
  createSession: db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)'),
  findUserByToken: db.prepare(`
    SELECT users.id, users.username FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token = ?`),
  listUsernames: db.prepare('SELECT username FROM users ORDER BY username COLLATE NOCASE'),
  saveMessage: db.prepare(`
    INSERT INTO messages (msg_id, sender_id, recipient_id, group_id, body, ts) VALUES (?, ?, ?, ?, ?, ?)
    RETURNING seq`),
  // The columns are renamed to the shape the protocols send: { seq, id, from, to, group, body, ts }.
  // LEFT JOIN: a group message has no recipient, so "to" is NULL (and "group" is NULL for one-to-one).
  findMessage: db.prepare(`
    SELECT m.seq, m.msg_id AS id, s.username AS "from", r.username AS "to", m.group_id AS "group", m.body, m.ts
    FROM messages m JOIN users s ON s.id = m.sender_id LEFT JOIN users r ON r.id = m.recipient_id
    WHERE m.sender_id = ? AND m.msg_id = ?`),
  // Only messages this user sent, received, or that went to one of their groups:
  // nobody can catch up on chats they aren't in.
  messagesSince: db.prepare(`
    SELECT m.seq, m.msg_id AS id, s.username AS "from", r.username AS "to", m.group_id AS "group", m.body, m.ts
    FROM messages m JOIN users s ON s.id = m.sender_id LEFT JOIN users r ON r.id = m.recipient_id
    WHERE m.seq > ? AND (
      m.sender_id = ? OR m.recipient_id = ?
      OR m.group_id IN (SELECT group_id FROM group_members WHERE user_id = ?)
    ) ORDER BY m.seq`),
  createGroup: db.prepare('INSERT INTO chat_groups (name, created_by, created_at) VALUES (?, ?, ?) RETURNING id'),
  addGroupMember: db.prepare('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)'),
  groupsOfUser: db.prepare(`
    SELECT g.id, g.name FROM chat_groups g JOIN group_members gm ON gm.group_id = g.id
    WHERE gm.user_id = ? ORDER BY g.id`),
  groupMembers: db.prepare(`
    SELECT u.id, u.username FROM group_members gm JOIN users u ON u.id = gm.user_id
    WHERE gm.group_id = ? ORDER BY u.username COLLATE NOCASE`),
  findGroup: db.prepare('SELECT id, name FROM chat_groups WHERE id = ?'),
  lastSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages'),
};

// The token is stored hashed: anyone who copies the database file gets hashes, which
// can't be sent in a hello. A plain SHA-256 is enough because the token is 32 random
// bytes, so it can't be guessed (unlike a password, which needs the slow scrypt).
function tokenKey(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Returns the new user's id, or null if the name is taken (in any letter case).
function createUser(username, passSalt, passHash) {
  const row = stmt.createUser.get(username, passSalt, passHash, Date.now());
  return row ? row.id : null;
}

function findUserByName(username) {
  return stmt.findUserByName.get(username) || null;
}

function createSession(token, userId) {
  stmt.createSession.run(tokenKey(token), userId, Date.now());
}

// Returns { id, username } for a valid token, otherwise null.
function findUserByToken(token) {
  return stmt.findUserByToken.get(tokenKey(token)) || null;
}

// Every registered username, A to Z: the people a user can start a chat with.
function listUsernames() {
  return stmt.listUsernames.all().map((row) => row.username);
}

// Stores a new message and returns it as { seq, id, from, to, group, body, ts }.
// sender is a { id, username } user row; the target is either a recipient user row
// (one-to-one) or a group row { id, name }; the other one is null.
function saveMessage(msgId, sender, { recipient, group }, body, ts) {
  const { seq } = stmt.saveMessage.get(msgId, sender.id, recipient ? recipient.id : null, group ? group.id : null, body, ts);
  return { seq, id: msgId, from: sender.username, to: recipient ? recipient.username : null, group: group ? group.id : null, body, ts };
}

// Creates a group with these members (creator included) and returns its id. One
// transaction: a group is never left half-made with only some of its members.
function createGroup(name, creatorId, memberIds) {
  db.exec('BEGIN');
  try {
    const { id } = stmt.createGroup.get(name, creatorId, Date.now());
    for (const userId of memberIds) stmt.addGroupMember.run(id, userId);
    db.exec('COMMIT');
    return id;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// { id, name, members: [{ id, username }] }, or null if there is no such group.
function findGroup(groupId) {
  const group = stmt.findGroup.get(groupId);
  return group ? { id: group.id, name: group.name, members: stmt.groupMembers.all(groupId) } : null;
}

// Every group this user is in, each with its members, oldest group first.
function groupsOfUser(userId) {
  return stmt.groupsOfUser.all(userId).map((group) => findGroup(group.id));
}

// The message this sender already stored under this id, or null (used to spot retries).
function findMessage(senderId, msgId) {
  return stmt.findMessage.get(senderId, msgId) || null;
}

// This user's messages (sent or received) after seq `since`, oldest first: the
// catch-up a client missed. seq is global, so a user's own seq numbers have gaps
// (other people's chats); that's fine, the client only needs them in order.
function messagesSince(since, userId) {
  return stmt.messagesSince.all(since, userId, userId, userId);
}

function lastSeq() {
  return stmt.lastSeq.get().seq;
}

function getDbId() {
  return DB_ID;
}

module.exports = {
  createUser, findUserByName, createSession, findUserByToken, listUsernames,
  saveMessage, findMessage, messagesSince, lastSeq, getDbId,
  createGroup, findGroup, groupsOfUser,
};
