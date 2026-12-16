import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refillOperation, serial } from './queue.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a lost acknowledgement reuses the refill operation until a successful save', async () => {
  const deliver = refillOperation();
  const body = { filled_at: '2025-08-03T10:00Z', liters: 500, total_eur: 550 };
  const attempts = [];
  const save = async (payload) => {
    attempts.push(payload);
    if (attempts.length === 1) throw new Error('offline');
  };
  await assert.rejects(deliver(save, body), /offline/);
  await deliver(save, { ...body });
  await deliver(save, { ...body });
  assert.match(attempts[0].operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.notEqual(attempts[2].operationId, attempts[1].operationId);
  assert.ok(!Object.hasOwn(body, 'operationId'));
});

test('a changed delivery starts a separate operation while prior acknowledgement is outstanding', async () => {
  const deliver = refillOperation();
  const attempts = [];
  const delayed = Promise.withResolvers();
  const first = deliver((payload) => {
    attempts.push(payload);
    return delayed.promise;
  }, { liters: 500 });
  await assert.rejects(deliver(async (payload) => {
    attempts.push(payload);
    throw new Error('offline');
  }, { liters: 501 }), /offline/);
  delayed.resolve();
  await first;
  await deliver((payload) => attempts.push(payload), { liters: 501 });
  assert.notEqual(attempts[0].operationId, attempts[1].operationId);
  assert.deepEqual(attempts[1], attempts[2]);
});

test('tasks finish in the order they were queued', async () => {
  const queue = serial();
  const order = [];
  await Promise.all([
    queue(async () => {
      await wait(30);
      order.push('first');
    }),
    queue(async () => order.push('second')),
  ]);
  assert.deepEqual(order, ['first', 'second']);
});

test('a failed task does not block the next one', async () => {
  const queue = serial();
  const failed = queue(async () => {
    throw new Error('offline');
  });
  await assert.rejects(failed, /offline/);
  assert.equal(await queue(async () => 'next'), 'next');
});
