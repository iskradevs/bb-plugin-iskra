import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const security = '/usr/bin/security';
const account = 'bb-plugin-iskra';
const service = 'bb-iskra';
const keyFormat = /^isk_[A-Za-z0-9_-]{43}$/;
export const keyErrorPrefix = 'Проверьте ключ Искры';
export const setupHint = 'Откройте + → Ключ Искры, подключите личный ключ с правом chat:run и повторите вопрос.';

export class KeySetupError extends Error {
  constructor(reason) {
    super(keyErrorPrefix + '. ' + reason + ' ' + setupHint);
  }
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

async function legacyMacKey() {
  if (process.platform !== 'darwin') return null;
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

// bb resolves project overrides for each turn. An explicit empty value disables the fallback.
export async function savedKey(configured, fallback = legacyMacKey) {
  const key = configured === undefined ? await fallback() : configured.trim();
  if (!key) return null;
  if (!keyFormat.test(key)) throw new KeySetupError('Неверный формат API-ключа.');
  return key;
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
  if (response.status === 403) {
    const problem = await response.json().catch(() => null);
    if (problem?.code === 'scope_not_granted') throw new Error('У ключа отсутствует право chat:run.');
    if (problem?.code === 'own_api_key_required') throw new Error('Нужен собственный личный API-ключ Искры.');
    throw new Error('Искра запретила доступ (HTTP 403).');
  }
  if (!response.ok) throw new Error('Ошибка проверки доступа к Искре (HTTP ' + response.status + ').');
  let profile;
  try {
    profile = await response.json();
  } catch {
    signal?.throwIfAborted();
    throw new Error('Не удалось прочитать ответ Искры при проверке ключа.');
  }
  if (!Array.isArray(profile?.scopes) || !profile.scopes.includes('chat:run')) {
    throw new Error('У ключа отсутствует право chat:run.');
  }
  if (typeof profile.profile_id !== 'string' || !profile.profile_id.trim() ||
      profile.profile_id.includes(key)) throw new Error('Искра не подтвердила ID профиля.');
  return profile.profile_id;
}
