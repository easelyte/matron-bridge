// Keeps the built-in fetch on HTTP/1.1.
//
// Node 26's fetch (undici 8) uses HTTP/2 with any server that offers it; up to
// Node 25 it never did. Before Node 26.15.0, a request aborted (a timeout, say)
// while its body was still waiting for the server could send Node's own HTTP/2
// code into an endless loop: no JavaScript runs again, and memory grows by
// hundreds of MB a second until the process dies
// (https://github.com/nodejs/undici/issues/6187, fixed by
// https://github.com/nodejs/node/pull/67372). A long upload to the journal plus
// small calls that time out is enough. HTTP/2 gains the bridge nothing it
// needs, so it is off on every Node version rather than only the broken ones.
//
// Node has no public setting for this. undici keeps the dispatcher fetch uses
// under a registered symbol, and its own setGlobalDispatcher writes there too.
// The older undici.globalDispatcher.1 slot is left alone: only a separate npm
// copy of undici 7 or older (one a plugin brings in, say) reads it, and from
// 26.1.0 on Node keeps that slot on HTTP/1.1 itself, so only Node 26.0 could
// still use HTTP/2 there.
const DISPATCHER = Symbol.for('undici.globalDispatcher.2');

// Returns 'set' when fetch has been switched, 'not-needed' when this Node's
// fetch does not use HTTP/2. Throws if the switch fails.
export function keepFetchOnHttp1(g = globalThis) {
  new g.Headers(); // Node loads undici, and sets the symbol, on first use.
  const current = g[DISPATCHER];
  if (!current) return 'not-needed';
  // The dispatcher in use stays (a proxy from the environment, or one a preload
  // installed, with its own connection settings); each request only asks it not
  // to use HTTP/2.
  g[DISPATCHER] = current.compose((dispatch) => (opts, handler) => dispatch({ ...opts, allowH2: false }, handler));
  return 'set';
}
