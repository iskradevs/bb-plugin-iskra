import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const digest = value => createHash('sha256').update(value).digest('hex');

export async function chatTurn({ dir, thread, message, credential, request }) {
  // bb задаёт имена тредов. Имя файла всегда остаётся внутри dataDir.
  const path = join(dir, digest(thread) + '.json');
  const owner = digest(credential);
  let state;
  try {
    state = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { owner, messages: [] };
  }
  if (state.owner !== owner) {
    throw new Error('В этом треде использовался другой ключ Искры. Откройте новый тред или верните прежний ключ.');
  }

  const user = { role: 'user', content: message };
  const submit = (messages, conversation_id) => request({ model: 'iskra', messages, conversation_id });
  let response = await submit([user], state.conversation_id);
  let data = await response.json();
  if (state.conversation_id && response.status === 404 && data.error?.code === 'conversation_expired') {
    // Только подтверждённое истечение срока допускает перенос истории в новый разговор.
    response = await submit([...state.messages, user]);
    data = await response.json();
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error('Проверьте доступ к Искре. Для подключения нового ключа выберите /iskra-connect.');
  }
  if (!response.ok) {
    throw new Error('Искра вернула HTTP ' + response.status + ' (' + (data.error?.code || 'ошибка API') + ').');
  }
  const answer = data.choices?.[0]?.message?.content;
  if (!data.conversation_id || typeof answer !== 'string' || !answer.trim()) {
    throw new Error('Искра не вернула текст ответа или идентификатор разговора.');
  }
  state.conversation_id = data.conversation_id;
  state.messages.push(user, { role: 'assistant', content: answer });
  const temp = path + '.' + randomUUID();
  await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
  await rename(temp, path);
  return answer;
}
