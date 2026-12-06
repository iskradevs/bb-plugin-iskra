import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const security = '/usr/bin/security';
const account = 'bb-plugin-iskra';
const service = 'bb-iskra';
const keyFormat = /^isk_[A-Za-z0-9_-]{43}$/;
const keySettings = 'https://cloud.iskrabot.ru/settings/api-keys';

function requireMac() {
  if (process.platform !== 'darwin') throw new Error('Для подключения Искры выберите машину с macOS.');
}

async function findPassword(name, accountName) {
  const args = ['find-generic-password', '-s', name, '-w'];
  if (accountName) args.push('-a', accountName);
  try {
    const { stdout } = await exec(security, args);
    return stdout.trim();
  } catch (error) {
    // errSecItemNotFound (-25300) = 44 в exit status security.
    if (error.code === 44) return null;
    throw new Error('Связка ключей macOS недоступна. Разблокируйте её и повторите запрос.');
  }
}

export async function savedKey() {
  requireMac();
  const key = await findPassword(service, account);
  if (key) return key;
  // Прототип поддерживал выбранную владельцем запись на этой машине.
  let previous = service;
  try {
    previous = (await readFile(join(homedir(), '.config/bb-iskra/keychain-service'), 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Не удалось прочитать локальную настройку Связки ключей.');
  }
  const legacyKey = previous && await findPassword(previous);
  return legacyKey && keyFormat.test(legacyKey) ? legacyKey : null;
}

/** @param {string} key @param {typeof fetch} [request] @param {AbortSignal} [signal] */
export async function authorizeKey(key, request = fetch, signal = undefined) {
  if (!keyFormat.test(key)) throw new Error('Неверный формат API-ключа Искры.');
  let response;
  try {
    const timeout = AbortSignal.timeout(10000);
    response = await request('https://cloud.iskrabot.ru/api/v1/me', {
      headers: { Authorization: 'Bearer ' + key }, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new Error('Не удалось связаться с облачной Искрой. Проверьте соединение.');
  }
  if (response.status === 401) throw new Error('Искра отклонила ключ. Выпустите новый в настройках Искры.');
  if (response.status === 403) throw new Error('У ключа отсутствует право chat:run.');
  if (!response.ok) throw new Error('Ошибка проверки доступа к Искре (HTTP ' + response.status + ').');
  const profile = await response.json();
  if (!Array.isArray(profile.scopes) || !profile.scopes.includes('chat:run')) {
    throw new Error('У ключа отсутствует право chat:run.');
  }
}

async function promptForKey(signal) {
  requireMac();
  const script = [
    'repeat',
    'try',
    'set choice to display dialog "Вставьте личный API-ключ Искры с правом chat:run. Он будет сохранён в Связке ключей этого Mac." with title "Подключить Искру к bb" default answer "" with hidden answer buttons {"Отмена", "Создать ключ", "Подключить"} default button "Подключить" cancel button "Отмена"',
    'on error number -128',
    'return ""',
    'end try',
    'if button returned of choice is "Подключить" then return text returned of choice',
    'open location "' + keySettings + '"',
    'end repeat',
  ].join('\n');
  try {
    const { stdout } = await exec('/usr/bin/osascript', ['-e', script], { signal });
    if (stdout.trim()) return stdout.trim();
  } catch {
    if (!signal?.aborted) throw new Error('Не удалось открыть окно подключения на этом Mac.');
  }
  throw new Error('Подключение ключа отменено.');
}

async function savePassword(key) {
  // security -i принимает команду через stdin. Ключ не попадает в argv или вывод bb.
  if (!keyFormat.test(key)) throw new Error('Неверный формат API-ключа Искры.');
  await new Promise((resolve, reject) => {
    const child = spawn(security, ['-i'], { stdio: ['pipe', 'ignore', 'ignore'] });
    const fail = () => reject(new Error('Не удалось сохранить ключ в Связке ключей macOS.'));
    child.on('error', fail);
    child.once('close', code => code === 0 ? resolve() : fail());
    child.stdin.on('error', fail);
    child.stdin.end('add-generic-password -U -a ' + account + ' -s ' + service + ' -w ' + key + '\n');
  });
  if (await findPassword(service, account) !== key) throw new Error('Связка ключей не подтвердила сохранение.');
}

/**
 * @param {{signal?: AbortSignal, prompt?: typeof promptForKey,
 * validate?: typeof authorizeKey, save?: typeof savePassword}} [options]
 */
export async function connectKey({ signal, prompt = promptForKey, validate = authorizeKey, save = savePassword } = {}) {
  const key = await prompt(signal);
  await validate(key, undefined, signal);
  signal?.throwIfAborted();
  await save(key);
  return key;
}
