import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { KeySetupError } from './credentials.mjs';
import { executionFields } from './model.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const maxHistoryTurns = 99;
const maxHistoryBytes = 2 * 1024 * 1024;
export class ThreadKeyMismatchError extends Error {}

async function readState(path, owner) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { owner, messages: [] };
    throw new Error('Не удалось прочитать локальную историю Искры. Проверьте доступ к файлам bb.');
  }
  const damaged = 'Локальная история Искры повреждена. Откройте новый тред.';
  let state;
  try {
    state = JSON.parse(raw);
  } catch {
    throw new Error(damaged);
  }
  if (typeof state?.owner !== 'string' || typeof state.conversation_id !== 'string' ||
      !state.conversation_id || !Array.isArray(state.messages) || state.messages.length % 2 !== 0 ||
      !state.messages.every((m, i) => m?.role === (i % 2 === 0 ? 'user' : 'assistant') && typeof m.content === 'string')) {
    throw new Error(damaged);
  }
  return state;
}

export async function connectedThreadHint({ dir, thread, credential }) {
  const owner = digest(credential);
  const state = await readState(join(dir, digest(thread) + '.json'), owner);
  if (state.owner !== owner) {
    return 'Новый ключ Искры подключён. Откройте новый тред. Для продолжения этого диалога верните прежний ключ.';
  }
  return 'Искра подключена. Задайте вопрос в этом треде.';
}

function textTail(text, budget) {
  if (Buffer.byteLength(text) <= budget) return text;
  const bytes = Buffer.from(text);
  // Оставляем место для многоточия и начинаем с границы символа UTF-8.
  let start = bytes.length - budget + Buffer.byteLength('…');
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return '…' + bytes.toString('utf8', start);
}

function historyWindow(history) {
  let start = history.length;
  let remaining = maxHistoryBytes;
  while (start >= 2 && history.length - start < 2 * maxHistoryTurns) {
    const question = history[start - 2];
    const answer = history[start - 1];
    const questionBytes = Buffer.byteLength(question.content);
    const answerBytes = Buffer.byteLength(answer.content);
    if (questionBytes + answerBytes > remaining) {
      // Если даже последний ход слишком велик, сохраняем конец обеих реплик.
      if (start === history.length) {
        const questionBudget = Math.min(questionBytes, Math.max(remaining / 2, remaining - answerBytes));
        return [
          { ...question, content: textTail(question.content, questionBudget) },
          { ...answer, content: textTail(answer.content, remaining - questionBudget) },
        ];
      }
      break;
    }
    remaining -= questionBytes + answerBytes;
    start -= 2;
  }
  return history.slice(start);
}

// 409 generation_in_progress означает, что именно этот запрос ещё не принят.
async function submit(request, body, signal, onBusy) {
  let waitMs = 1000;
  while (true) {
    signal?.throwIfAborted();
    const response = await request(body);
    let data;
    try {
      data = await response.json();
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof SyntaxError)) throw error;
      if (response.ok) throw new Error('Не удалось прочитать ответ Искры. Повторите запрос.');
    }
    if (response.status !== 409 || data?.error?.code !== 'generation_in_progress') {
      return { response, data };
    }
    signal?.throwIfAborted();
    if (waitMs === 1000) onBusy?.();
    await delay(waitMs, undefined, { signal });
    waitMs = Math.min(waitMs * 2, 10000);
  }
}

/** @param {{dir: string, thread: string, message: string, credential: string,
 * request: (body: object) => Promise<Response>, signal?: AbortSignal, reasoningLevel?: string, onBusy?: () => void, onSend?: () => void}} options */
export async function chatTurn({ dir, thread, message, credential, request, signal, reasoningLevel, onBusy, onSend }) {
  const path = join(dir, digest(thread) + '.json');
  const owner = digest(credential);
  const state = await readState(path, owner);
  if (state.owner !== owner) {
    throw new ThreadKeyMismatchError('В этом треде использовался другой ключ Искры. Откройте новый тред или верните прежний ключ.');
  }

  const user = { role: 'user', content: message };
  const options = { model: 'iskra', ...executionFields(reasoningLevel) };
  signal?.throwIfAborted();
  onSend?.();
  let { response, data } = await submit(request, {
    ...options, messages: [user], conversation_id: state.conversation_id,
  }, signal, onBusy);
  if (state.conversation_id && response.status === 404 && data?.error?.code === 'conversation_expired') {
    ({ response, data } = await submit(request, {
      ...options, messages: [...historyWindow(state.messages), user],
    }, signal, onBusy));
  }
  if (response.status === 401 || (response.status === 403 && data?.error?.code === 'scope_not_granted')) {
    throw new KeySetupError('Облако отклонило запрос. После подключения отправьте вопрос заново. Continue не повторит вопрос.');
  }
  if (!response.ok) {
    throw new Error('Искра вернула HTTP ' + response.status + ' (' + (data?.error?.code || 'ошибка API') + ').');
  }
  const answer = data?.choices?.[0]?.message?.content;
  if (typeof data?.conversation_id !== 'string' || !data.conversation_id || typeof answer !== 'string' || !answer.trim()) {
    throw new Error('Искра не вернула текст ответа или идентификатор разговора.');
  }
  signal?.throwIfAborted();
  state.conversation_id = data.conversation_id;
  state.messages = historyWindow([...state.messages, user, { role: 'assistant', content: answer }]);
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return answer;
}
