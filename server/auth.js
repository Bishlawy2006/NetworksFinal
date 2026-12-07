// server/auth.js: accounts. Registers users, checks passwords and hands out login
// tokens. Passwords are never stored or logged, only a salted scrypt hash of them.
const crypto = require('crypto');
const { promisify } = require('util');
const db = require('./db');

const MAX_NAME = 24; // same rule as the chat had before accounts
const MIN_PASSWORD = 6;
const MAX_PASSWORD = 100; // scrypt is slow on purpose, so cap how much work one request asks for
const KEY_LENGTH = 64;

// The async version runs on Node's worker threads, so hashing doesn't freeze the chat.
const scrypt = promisify(crypto.scrypt);

// scrypt is deliberately slow and memory-hungry, so guessing passwords from a stolen
// hash is expensive. The random salt makes equal passwords hash differently, so one
// precomputed table can't crack every account at once.
async function hashPassword(password, saltHex) {
  const key = await scrypt(password, Buffer.from(saltHex, 'hex'), KEY_LENGTH);
  return key.toString('hex');
}

function newToken() {
  return crypto.randomBytes(32).toString('hex'); // 256 random bits: impossible to guess
}

// Returns { token, username } or { error }. The error codes are what the API sends back.
async function register(username, password) {
  const name = typeof username === 'string' ? username.trim() : '';
  if (!name || name.length > MAX_NAME) return { error: 'bad_username' };
  if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
    return { error: 'bad_password' };
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await hashPassword(password, salt);
  const userId = db.createUser(name, salt, hash);
  if (userId === null) return { error: 'username_taken' };

  const token = newToken();
  db.createSession(token, userId);
  return { token, username: name };
}

// Used when the username doesn't exist, so that case takes as long as a wrong
// password. Otherwise the response time would reveal which usernames are registered.
const DUMMY_SALT = crypto.randomBytes(16).toString('hex');

async function login(username, password) {
  const name = typeof username === 'string' ? username.trim() : '';
  const pass = typeof password === 'string' ? password : '';
  const user = name && name.length <= MAX_NAME ? db.findUserByName(name) : null;
  if (pass.length > MAX_PASSWORD) return { error: 'bad_login' };

  const hash = await hashPassword(pass, user ? user.pass_salt : DUMMY_SALT);
  // timingSafeEqual takes the same time however many leading characters match, so an
  // attacker can't learn the hash bit by bit from response times.
  const ok = user !== null && crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.pass_hash, 'hex'));
  // One error for "no such user" and "wrong password", so attackers can't list usernames.
  if (!ok) return { error: 'bad_login' };

  const token = newToken();
  db.createSession(token, user.id);
  return { token, username: user.username }; // the stored spelling, e.g. "Ali" for "ali"
}

// The user this token belongs to ({ id, username }), or null. The format check skips
// the database for obvious junk.
function userForToken(token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
  return db.findUserByToken(token);
}

module.exports = { register, login, userForToken };
