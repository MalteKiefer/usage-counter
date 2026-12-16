// Runs tasks one after another, so an earlier request cannot finish after a newer one and overwrite it.
export function serial() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
}

function operationId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // Browsers on a local HTTP network only expose getRandomValues.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

// Each mounted form has one pending delivery. An acknowledgement completes it,
// so another identical delivery in the same minute gets a new identifier.
export function refillOperation() {
  let pending;
  return async (save, body) => {
    const payload = JSON.stringify(body);
    if (pending?.payload !== payload) pending = { payload, id: operationId() };
    const attempt = pending;
    await save({ ...body, operationId: attempt.id });
    if (pending === attempt) pending = undefined;
  };
}
