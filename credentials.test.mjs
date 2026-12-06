import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeKey, connectKey } from './credentials.mjs';

const fixture = 'isk_' + 'a'.repeat(43);

test('validates the chat permission before saving a replacement key', async () => {
  const saved = [];
  const save = async key => saved.push(key);
  const prompt = async () => fixture;
  await assert.rejects(connectKey({ prompt, save, validate: key =>
    authorizeKey(key, async () => Response.json({ scopes: ['files:read'] })) }), /chat:run/);
  assert.deepEqual(saved, []);
  const key = await connectKey({ prompt, save, validate: key =>
    authorizeKey(key, async () => Response.json({ scopes: ['chat:run'] })) });
  assert.equal(key, fixture);
  assert.deepEqual(saved, [fixture]);
});

test('rejects malformed or revoked credentials without disclosing the value', async () => {
  await assert.rejects(authorizeKey('wrong input', () => assert.fail('unexpected request')), /формат/);
  await assert.rejects(authorizeKey(fixture, async () => new Response(null, {status: 401})),
    error => /ключ/.test(error.message) && !error.message.includes(fixture));
});
