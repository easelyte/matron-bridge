// Input still being delivered into a session: a message or a media frame that
// has arrived but has not yet set `busy` or reached a queue. A restart that
// ignores it drops the input. The count is kept per room, not on the session
// object: a session replaced under the same room keeps its hold, and the
// release decrements the same key it incremented. The restart hold reads
// `hasInflightInput` next to the queued-input signal.
//
// A session without a room id falls back to a counter on the object itself.
//
// begin() returns an idempotent release; call it in a finally.
const byRoom = new Map();

export function beginInflightInput(session) {
  if (!session || typeof session !== 'object') return () => {};
  const room = session.roomId;
  const keyed = typeof room === 'string' && room !== '';
  if (keyed) byRoom.set(room, (byRoom.get(room) || 0) + 1);
  else session._inflightInputs = (session._inflightInputs || 0) + 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (keyed) {
      const left = (byRoom.get(room) || 0) - 1;
      if (left > 0) byRoom.set(room, left);
      else byRoom.delete(room);
    } else {
      session._inflightInputs = Math.max(0, (session._inflightInputs || 0) - 1);
    }
  };
}

export function hasInflightInput(session) {
  if (!session || typeof session !== 'object') return false;
  const room = session.roomId;
  if (typeof room === 'string' && room !== '') return (byRoom.get(room) || 0) > 0;
  return (session._inflightInputs || 0) > 0;
}
