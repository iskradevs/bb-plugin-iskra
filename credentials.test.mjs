import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeKey, savedKey } from './credentials.mjs';

const key = 'isk_' + 'a'.repeat(43);

test('a configured project key takes priority, including an explicit empty or invalid override', async () => {
  const noFallback = () => assert.fail('unexpected Keychain access');
  assert.equal(await savedKey(' ' + key + ' ', noFallback), key);
  assert.equal(await savedKey('', noFallback), null);
  await assert.rejects(savedKey('invalid-override', noFallback),
    error => /ISKRA_API_KEY/.test(error.message) && !error.message.includes('invalid-override'));
  assert.equal(await savedKey(undefined, () => key), key);
  assert.equal(await savedKey(undefined, () => null), null);
  if (process.platform !== 'darwin') assert.equal(await savedKey(undefined), null);
});

test('connection check requires chat:run and never includes the key in errors', async () => {
  await authorizeKey(key, async () => Response.json({ scopes: ['chat:run'] }));
  await assert.rejects(authorizeKey(key, async () => Response.json({ scopes: [] })), /chat:run/);
  await assert.rejects(authorizeKey('invalid', () => assert.fail('unexpected request')), /формат/);
  await assert.rejects(authorizeKey(key, async () => new Response(null, {status: 401})),
    error => /ключ/.test(error.message) && !error.message.includes(key));
});
