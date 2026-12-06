import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatTurn } from './conversation.mjs';

const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });
const ok = (id, content) => Response.json({
  conversation_id: id, choices: [{ message: assistant(content) }],
});
const error = (code, status) => Response.json({ error: { code } }, { status });

test('reopens the same thread, isolates another and restores text only after confirmed expiry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-iskra-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests = [];
  let replies = [ok('first', 'Орион'), ok('second', 'Лира'), ok('first', 'Да'), error('conversation_expired', 404), ok('restored', 'Орион')];
  const send = async (thread, message) => chatTurn({ dir, thread, message, credential: 'fixture', request: async body => {
    requests.push(body);
    return replies.shift();
  }});
  await send('a', 'Название?');
  await send('b', 'Другая тема');
  await send('a', 'Запомнила?');
  assert.equal(await send('a', 'Повтори'), 'Орион');
  assert.equal(requests[1].conversation_id, undefined);
  assert.deepEqual(requests[1].messages, [user('Другая тема')]);
  assert.equal(requests[2].conversation_id, 'first');
  assert.deepEqual(requests[2].messages, [user('Запомнила?')]);
  assert.equal(requests[3].conversation_id, 'first');
  assert.equal(requests[4].conversation_id, undefined);
  assert.deepEqual(requests[4].messages, [user('Название?'), assistant('Орион'), user('Запомнила?'), assistant('Да'), user('Повтори')]);
  replies = [error('not_found', 404)];
  await assert.rejects(send('a', 'Закрытый разговор'), /not_found/);
  assert.equal(requests.length, 6);
});
