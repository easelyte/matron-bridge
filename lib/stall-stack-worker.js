// Fetches the stack of a stuck main thread for the stall watchdog
// (lib/stall-watchdog.js), in a worker of its own.
//
// On a request over `port` it attaches the inspector to the main thread,
// pauses it, and answers with one line naming the frames (formatStack:
// names and file:line only, never values), or '' when it cannot. V8 takes
// the pause at its next interrupt check, which a loop of JavaScript reaches
// within milliseconds; a main thread stuck in a native call never takes it,
// and the watchdog stops waiting.
//
// Its own worker because V8 sends the whole stack, however deep, before
// anything can trim it: if that runs this worker out of heap, only this
// worker dies, and the watchdog's kill goes ahead on its own timers.
import { workerData } from 'node:worker_threads';
import { formatStack } from './stall-watchdog.js';

const { port } = workerData;
let busy = false;

port.on('message', async () => {
  if (busy) return;
  busy = true;
  const answer = (line) => { try { port.postMessage(line); } catch { /* the watchdog stops waiting */ } };
  let inspector;
  try { inspector = await import('node:inspector'); } catch { answer(''); return; }
  try {
    const session = new inspector.Session();
    session.connectToMainThread();
    // A paused frame names its script by id and often leaves the url empty
    // (Node's own modules); the scripts announced on enable fill it in.
    const urls = new Map();
    session.on('Debugger.scriptParsed', (m) => { if (m?.params?.url) urls.set(m.params.scriptId, m.params.url); });
    session.once('Debugger.paused', (m) => {
      let line = '';
      try {
        const frames = (m?.params?.callFrames || []).map((f) => ({ ...f, url: f.url || urls.get(f.location?.scriptId) || '' }));
        line = formatStack(frames);
      } catch { /* answer without it */ }
      answer(line);
    });
    session.post('Debugger.enable', (err) => {
      if (err) { answer(''); return; }
      session.post('Debugger.pause', (err2) => { if (err2) answer(''); });
    });
  } catch { answer(''); }
});
