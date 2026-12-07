// server/protocols/index.js: the registry of application-layer protocols.
// Every protocol module exports the same interface { name, encode, decode }, so the
// rest of the server never needs to know which format a client speaks.
const protocolA = require('./protocolA');
const protocolB = require('./protocolB');

// Looked up by name, e.g. from /ws?protocol=B.
const protocols = {
  [protocolA.name]: protocolA,
  [protocolB.name]: protocolB,
};

// New connections use A when they don't ask, so older clients keep working unchanged.
const defaultProtocol = protocolA;

// Returns the protocol with this name, or null. hasOwn matters: the name comes from
// the URL, and protocols['toString'] would otherwise find a built-in function.
function getProtocol(name) {
  return Object.hasOwn(protocols, name) ? protocols[name] : null;
}

module.exports = { protocols, defaultProtocol, getProtocol };
