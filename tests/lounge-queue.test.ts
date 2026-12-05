import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';

const { decodeReceiverQueue } = require(resolve('tests/lounge-queue.cjs')) as {
  decodeReceiverQueue(value: unknown): string[] | undefined;
};

test('real Lounge expanded queue accepts JSON arrays and comma-separated wire values without inventing a lost queue', () => {
  assert.deepEqual(decodeReceiverQueue('["first","second"]'), ['first', 'second']);
  assert.deepEqual(decodeReceiverQueue('first,second'), ['first', 'second']);
  assert.deepEqual(decodeReceiverQueue(['first', 'second']), ['first', 'second']);
  assert.deepEqual(decodeReceiverQueue(''), []);
  assert.deepEqual(decodeReceiverQueue('[]'), []);
  for (const value of [undefined, null, {}, '[1]', '{}']) assert.equal(decodeReceiverQueue(value), undefined);
});
