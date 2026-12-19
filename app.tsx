import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { definePluginApp, experimental_useThreadExtensionState, useBbNavigate, useComposer, useRpc, useSdk } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './server';
import { readKeySettings, sameKeySettings, saveKey } from './key-settings.mjs';

const popupId = 'iskra-key';
const settingsChanged = 'bb-plugin-iskra-key-saved';
const keysUrl = 'https://cloud.iskrabot.ru/settings/api-keys?preset=chat';
const feedbackUrl = 'https://cloud.iskrabot.ru/help?feedback=bb';
const feedbackLabel = 'Обратная связь об Искре ↗';
const secondary = 'rounded-md border border-border px-3 py-1.5 text-sm disabled:opacity-50';
const primary = 'rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50';
type Settings = Awaited<ReturnType<typeof readKeySettings>>;

function useKeySettings(projectId: string) {
  const sdk = useSdk();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setSettings(null);
    setFailed(false);
    readKeySettings(sdk, projectId).then(
      data => { if (active) setSettings(data); },
      () => { if (active) setFailed(true); },
    );
    const refresh = () => setAttempt(n => n + 1);
    window.addEventListener(settingsChanged, refresh);
    return () => { active = false; window.removeEventListener(settingsChanged, refresh); };
  }, [sdk, projectId, attempt]);
  return { settings, failed, reload: () => setAttempt(n => n + 1) };
}

function ProjectBanner({ projectId }: { projectId: string }) {
  const composer = useComposer();
  const { settings } = useKeySettings(projectId);
  if (!settings || settings.project || settings.global) return null;
  return <button type="button" className={secondary} onClick={() => composer.experimental_openPopup(popupId)}>
    Подключить Искру к «{settings.name}»
  </button>;
}

function KeyBanner() {
  const composer = useComposer();
  if (composer.selection?.providerId !== 'iskra') return null;
  if (composer.scope.kind === 'thread') return <ThreadBanner threadId={composer.scope.threadId} projectId={composer.scope.projectId} />;
  const projectId = composer.scope.projectId;
  return projectId ? <ProjectBanner key={projectId} projectId={projectId} /> : <small>Определяем проект…</small>;
}

function ThreadBanner({ threadId, projectId }: { threadId: string; projectId: string }) {
  const composer = useComposer();
  const help = experimental_useThreadExtensionState(threadId, 'key-help');
  if (typeof help !== 'string') return <ProjectBanner key={projectId} projectId={projectId} />;
  return <div className="space-y-1 text-sm"><p>Предыдущий запрос завершился с ошибкой. {help}</p>
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className={secondary} onClick={() => composer.experimental_openPopup(popupId)}>Ключ Искры</button>
      <CloudLink href={feedbackUrl} label={feedbackLabel} />
    </div></div>;
}

function CloudLink({ href, label }: { href: string; label: string }) {
  const navigate = useBbNavigate();
  return <a className="underline" href={href} target="_blank" rel="noreferrer"
    onClick={e => { if (navigate.openUrl(href)) e.preventDefault(); }}>{label}</a>;
}

function KeyPopup() {
  const projectId = useComposer().scope.projectId;
  return <div className="space-y-3 p-3 text-sm">
    <div><CloudLink href={keysUrl} label="Получить ключ для чата ↗" />
      <p>Для общения уже выбрано «Только чат» (chat:run). Если видите список ключей, нажмите «Создать ключ» и выберите этот набор.</p>
    </div>
    {projectId ? <KeyForm key={projectId} projectId={projectId} /> : <p>Определяем проект…</p>}
    <div className="select-text break-all text-xs text-muted-foreground">
      <p>Получить ключ<br /><CloudLink href={keysUrl} label={keysUrl} /></p>
      <p>Обратная связь<br /><CloudLink href={feedbackUrl} label={feedbackUrl} /></p>
    </div>
  </div>;
}

function KeyForm({ projectId }: { projectId: string }) {
  const composer = useComposer();
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const { settings, failed, reload } = useKeySettings(projectId);
  const [key, setKey] = useState('');
  const [scope, setScope] = useState<'project' | 'global'>('project');
  const [verified, setVerified] = useState<{ id: string; settings: Settings } | null>(null);
  const profile = verified?.id;
  const [error, setError] = useState('');
  const [phase, setPhase] = useState<'edit' | 'checking' | 'saving' | 'saved'>('edit');
  const [receipt, setReceipt] = useState('');
  const revision = useRef(0);
  const saving = useRef(false);
  useLayoutEffect(() => () => { ++revision.current; }, []);
  function isCurrent(request: number) {
    return request === revision.current && composer.scope.projectId === projectId;
  }
  function resetCheck() {
    ++revision.current;
    setVerified(null);
    setError('');
    setPhase('edit');
  }
  async function verify() {
    if (!settings) return;
    const request = ++revision.current;
    setError('');
    setPhase('checking');
    try {
      const result = await rpc.call('verifyKey', { key: key.trim() });
      if (!isCurrent(request)) return;
      if ('error' in result) setError(result.error);
      else setVerified({ id: result.profileId, settings });
    } catch {
      if (isCurrent(request)) setError('Не удалось проверить ключ. Проверьте соединение и повторите.');
    } finally {
      if (isCurrent(request)) setPhase('edit');
    }
  }
  async function save() {
    if (!verified || !settings || saving.current) return;
    const request = ++revision.current;
    saving.current = true;
    setPhase('saving');
    setError('');
    let sent = false;
    try {
      const current = await readKeySettings(sdk, projectId);
      if (!isCurrent(request)) return;
      if (!sameKeySettings(verified.settings, current) || (scope === 'global' && current.project)) {
        resetCheck();
        setScope('project');
        setError('Настройки ключа изменились. Проверьте область и ключ ещё раз.');
        reload();
        return;
      }
      const write = saveKey(sdk, projectId, scope, key.trim(), current);
      sent = true;
      await write;
      window.dispatchEvent(new Event(settingsChanged));
      if (!isCurrent(request)) return;
      setReceipt(scope === 'project' ? 'Ключ сохранён для «' + current.name + '».' : 'Общий ключ сохранён.');
      setKey('');
      setVerified(null);
      setPhase('saved');
    } catch {
      if (!isCurrent(request)) return;
      setError(sent ? 'Не удалось подтвердить сохранение. /iskra-connect проверит действующий ключ. При необходимости сохраните ключ ещё раз.'
        : 'Не удалось прочитать настройки bb. Повторите проверку.');
      setVerified(null);
      setPhase('edit');
      reload();
    } finally {
      saving.current = false;
    }
  }
  const close = () => composer.experimental_closePopup();
  if (phase === 'saved') return <div className="space-y-3 p-3 text-sm">
    <p role="status">{receipt}</p>
    {composer.scope.kind === 'thread' && composer.selection?.providerId === 'iskra' &&
      <p>Если вы сменили ключ, начните новый диалог. Для продолжения старого нужен прежний ключ.</p>}
    <button type="button" className={secondary} onClick={close}>Готово</button>
  </div>;
  if (!settings) return <div className="space-y-2" role="status">
    <p>{failed ? 'Не удалось прочитать настройки ключа в bb.' : 'Загружаем настройки ключа…'}</p>
    {error && <p>{error}</p>}
    {failed && <button type="button" className={secondary} onClick={reload}>Повторить</button>}
  </div>;
  const busy = phase === 'saving';
  const replace = Boolean(settings[scope]);
  const target = scope === 'global' ? 'общий ключ' : 'ключ проекта «' + settings.name + '»';
  function submit() {
    if (key.trim() && phase === 'edit') void (profile ? save() : verify());
  }
  return <div className="space-y-3" onKeyDown={e => {
    if (e.key !== 'Enter') return;
    e.stopPropagation();
    if (e.target instanceof HTMLInputElement) { e.preventDefault(); submit(); }
  }}>
    <div><strong>Ключ Искры</strong>
      <p className="text-muted-foreground">{settings.project ? 'Задан ключ проекта «' + settings.name + '».'
        : settings.global ? 'Задан общий ключ bb.' : 'В bb ключ не задан.'}</p>
    </div>
    <label className="block">Личный API-ключ
      <input type="password" autoComplete="off" spellCheck={false} value={key} maxLength={256} disabled={busy}
        className="mt-1 block w-full rounded-md border border-input bg-background px-2 py-1.5"
        onChange={e => { resetCheck(); setKey(e.target.value); }} />
    </label>
    <fieldset disabled={busy}><legend>Где использовать</legend>
      <label className="block"><input type="radio" name="scope" checked={scope === 'project'}
        onChange={() => { resetCheck(); setScope('project'); }} /> Только в проекте «{settings.name}»</label>
      <label className="block"><input type="radio" name="scope" disabled={Boolean(settings.project)} checked={scope === 'global'}
        onChange={() => { resetCheck(); setScope('global'); }} /> Во всех проектах и на всех машинах bb</label>
    </fieldset>
    <p className="text-muted-foreground">{scope === 'global' ? 'bb шифрует ключ. Он будет доступен агентам и новым терминалам во всех проектах на всех машинах bb.'
      : 'bb шифрует ключ. Он будет доступен агентам и новым терминалам этого проекта.'}</p>
    {profile && <div role="status"><details><summary>Ключ проверен · ID профиля …{profile.slice(-8)}</summary>{profile}</details>
      <p>Есть право на чат. При смене ключа начните новый диалог. Старые диалоги привязаны к прежнему ключу.</p></div>}
    {error && <p role="alert">{error}</p>}
    <div className="flex flex-wrap gap-2"><button type="button" onClick={submit} className={primary} disabled={!key.trim() || phase !== 'edit'}>
      {busy ? 'Сохраняем…' : phase === 'checking' ? 'Проверяем…' : !profile ? 'Проверить ключ'
        : replace ? 'Заменить ' + target : scope === 'global' ? 'Подключить во всех проектах' : 'Подключить к «' + settings.name + '»'}
    </button><button type="button" className={secondary} disabled={busy} onClick={close}>Отмена</button></div>
  </div>;
}

export default definePluginApp(app => {
  app.commands.register({
    id: 'feedback', title: feedbackLabel,
    run: ({ navigate }) => { navigate.openUrl(feedbackUrl); },
  });
  app.composer.customize({
    id: popupId, scopes: ['new-thread', 'thread'],
    banners: [{ id: 'connect', chrome: 'bare', component: KeyBanner }],
    plusMenu: [
      { id: 'key', label: 'Ключ Искры', run: ({ composer }) => { composer.experimental_openPopup(popupId); } },
      { id: 'feedback', label: feedbackLabel, run: ({ navigate }) => { navigate.openUrl(feedbackUrl); } },
    ],
    experimental_popups: [{ id: popupId, label: 'Ключ Искры', component: KeyPopup }],
  });
});
