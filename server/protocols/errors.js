// server/protocols/errors.js: the one error type every protocol's decode() throws.
// It lives in its own file so protocol A and (later) protocol B share it without
// requiring each other, and so messages.js can tell a bad frame apart from a bug.

class ProtocolError extends Error {
  // `code` is the exact error code sent back to the client ('bad_json' or
  // 'bad_envelope'), so the codes the client relies on don't depend on the format.
  constructor(code, message) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

module.exports = { ProtocolError };
