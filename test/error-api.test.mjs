import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MoltError, isMoltError } from 'moltbook-mastodon/errors';
import { isMoltError as fromRoot } from 'moltbook-mastodon';

test('MoltError matches by class and status', () => {
  assert.equal(fromRoot, isMoltError);
  const error = new MoltError('Try later', 429, 10);
  assert.equal(isMoltError(error, -1), false);
  assert.equal(isMoltError(error, -1, 429), true);
  assert.ok(isMoltError(error, 429));
  assert.ok(isMoltError(error));
  assert.equal(isMoltError({ status: 429 }), false);
  assert.equal(isMoltError(null), false);
});
