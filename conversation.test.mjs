import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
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

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bb-iskra-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const args = { dir, thread: 'bb-test', credential: 'fixture' };
  const send = (message, request, signal) => chatTurn({ ...args, message, request, signal });
  return { args, send };
}

test('retries the identical follow-up only for a confirmed busy generation', async t => {
  const { send } = await fixture(t);
  await send('Раньше', async () => ok('cloud', 'Да'));
  const requests = [];
  const answer = await send('Именно этот вопрос', async body => {
    requests.push(body);
    return requests.length === 1 ? error('generation_in_progress', 409) : ok('cloud', 'Получено');
  });
  assert.equal(answer, 'Получено');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(requests[1].messages, [user('Именно этот вопрос')]);
  assert.equal(requests[1].conversation_id, 'cloud');
  let calls = 0;
  await assert.rejects(send('Конфликт', async () => {
    calls++;
    return error('different_conflict', 409);
  }), /different_conflict/);
  assert.equal(calls, 1);
});

test('switches complexity within one thread and keeps the selected level on expiry', async t => {
  const { args } = await fixture(t);
  let conversationId;
  for (const [level, complexity] of [
    [undefined, undefined], ['hard', 'hard'], ['medium', undefined],
    ['simple', 'simple'], ['normal', 'normal'],
  ]) {
    let attempts = 0;
    await chatTurn({ ...args, message: 'Вопрос', reasoningLevel: level, request: async body => {
      attempts++;
      assert.equal(body.model, 'iskra');
      if (complexity) assert.deepEqual(body.iskra_exec, { complexity });
      else assert.ok(!Object.hasOwn(body, 'iskra_exec'));
      assert.equal(body.conversation_id, attempts === 1 ? conversationId : undefined);
      if (level === 'hard' && attempts === 1) return error('conversation_expired', 404);
      conversationId = attempts === 2 ? 'restored' : conversationId ?? 'first';
      return ok(conversationId, 'Ответ');
    }});
    assert.equal(attempts, level === 'hard' ? 2 : 1);
  }
  await assert.rejects(chatTurn({ ...args, message: 'Вопрос', reasoningLevel: 'typo',
    request: async () => assert.fail('Unexpected request') }), /уровень сложности/);
});

test('Stop cancels a busy wait before another request or history write', async t => {
  const { send } = await fixture(t);
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(send('Останови', async () => {
    calls++;
    setImmediate(() => controller.abort());
    return error('generation_in_progress', 409);
  }, controller.signal), { name: 'AbortError' });
  assert.equal(calls, 1);
  await send('Следующий', async body => {
    assert.equal(body.conversation_id, undefined);
    return ok('new', 'Да');
  });
});

test('expiry restores the newest 99 complete turns, preserving the original question', async t => {
  const { send } = await fixture(t);
  for (let i = 1; i <= 105; i++) await send('вопрос ' + i, async () => ok('old', 'ответ ' + i));
  let restored;
  await send('продолжай', async body => {
    if (body.conversation_id) return error('conversation_expired', 404);
    restored = body.messages;
    return ok('new', 'Готово');
  });
  assert.equal(restored.length, 199);
  assert.deepEqual(restored[0], user('вопрос 7'));
  assert.deepEqual(restored.slice(-3), [user('вопрос 105'), assistant('ответ 105'), user('продолжай')]);
  await send('ещё', async body => {
    assert.equal(body.conversation_id, 'new');
    assert.deepEqual(body.messages, [user('ещё')]);
    return ok('new', 'Да');
  });
});

test('expiry respects UTF-8 bytes and keeps the tail of an oversized last turn', async t => {
  const { send } = await fixture(t);
  const large = '🪐'.repeat(524288) + ' МЕТКА';
  await send('Расскажи', async () => ok('old', large));
  await send('Какая метка?', async body => {
    if (body.conversation_id) return error('conversation_expired', 404);
    const [question, answer, current] = body.messages;
    assert.deepEqual(question, user('Расскажи'));
    assert.equal(answer.role, 'assistant');
    assert.ok(answer.content.endsWith(' МЕТКА'));
    assert.ok(!answer.content.includes('\uFFFD'));
    assert.ok(Buffer.byteLength(question.content) + Buffer.byteLength(answer.content) <= 2 * 1024 * 1024);
    assert.deepEqual(current, user('Какая метка?'));
    return ok('new', 'МЕТКА');
  });
});

test('connection guidance matches the owner of the persisted thread', async t => {
  const { connectedThreadHint } = await import('./conversation.mjs');
  const { args, send } = await fixture(t);
  assert.match(await connectedThreadHint(args), /в этом треде/);
  await send('Создай диалог', async () => ok('cloud', 'Да'));
  assert.match(await connectedThreadHint(args), /в этом треде/);
  assert.match(await connectedThreadHint({ ...args, credential: 'another' }), /новый тред/);
  await assert.rejects(chatTurn({ ...args, credential: 'another', message: 'Вопрос',
    request: async () => assert.fail('must not send old history') }), /другой ключ/);
});

test('expiry omits an older oversized pair without changing the saved history', async t => {
  const { args, send } = await fixture(t);
  const large = 'Ж'.repeat(1024 * 1024 + 1);
  await send(large, async () => ok('old', 'Принято'));
  await send('Последняя метка', async () => ok('old', 'Клён'));
  await send('Какая метка?', async body => {
    if (body.conversation_id) return error('conversation_expired', 404);
    assert.deepEqual(body.messages, [user('Последняя метка'), assistant('Клён'), user('Какая метка?')]);
    return ok('new', 'Клён');
  });
  const [file] = await readdir(args.dir);
  const state = JSON.parse(await readFile(join(args.dir, file), 'utf8'));
  assert.equal(state.messages.length, 6);
  assert.deepEqual(state.messages[0], user(large));
});
