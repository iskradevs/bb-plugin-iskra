import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { setupHint } from './credentials.mjs';
import { levels, model } from './model.mjs';

const stopped = 'Тред остановлен. Нажмите Send now, чтобы отправить уточнение.';

export default function iskra(bb: BbPluginApi) {
  // Искра отвечает последовательно. Пусть уточнение хранится в очереди bb до следующего хода.
  bb.experimental_hooks.on('message.dispatch', async ({ requestedExecution, attempt, thread, queuedMessages }) => {
    if (requestedExecution.providerId !== 'iskra') return { action: 'proceed' };
    if (attempt === 'join-turn') {
      return { action: 'wait', reason: 'Искра готовит ответ на предыдущее сообщение.' };
    }
    if (queuedMessages.some(row => row.waitingOn?.kind === 'stopping' ||
        (row.waitingOn?.kind === 'plugin' && row.waitingOn.pluginId === 'iskra' && row.waitingOn.reason === stopped))) {
      return { action: 'wait', reason: stopped };
    }
    const held = queuedMessages.filter(row => row.waitingOn?.kind === 'plugin' && row.waitingOn.pluginId === 'iskra');
    if (held.length) {
      // bb автоматически перепроверяет ожидания плагинов даже после ручного Stop.
      // Явная команда Send now обходит этот хук и доставляет оставленное сообщение.
      const [stop] = await bb.sdk.threads.events.list({ threadId: thread.id,
        types: ['system/thread/interrupted'], order: 'desc', limit: '1' });
      if (thread.status === 'stopping' || (stop && held.some(row => row.createdAt <= stop.createdAt))) {
        return { action: 'wait', reason: stopped };
      }
    }
    return { action: 'proceed' };
  });
  bb.events.on('experimental_thread.settled', async ({ thread }) => {
    if (thread.providerId === 'iskra') await bb.experimental_hooks.recheck('message.dispatch');
  });

  bb.agents.configure(({ provider }) => ({
    tools: [],
    skills: [],
    instructions: provider.id === 'iskra' ? undefined : [
      'When the user asks to consult Искра (Iskra), e.g. «посоветуйся с Искрой» or «попроси Искру проверить diff», use the installed bb provider iskra unless the user specifies another route.',
      'Send the question and relevant text on stdin to: bb thread spawn --parent-self --provider iskra --project "$BB_PROJECT_ID" --environment "$BB_ENVIRONMENT_ID" --parent-notifications off --prompt-file - --json',
      'In PowerShell use "$env:BB_PROJECT_ID" and "$env:BB_ENVIRONMENT_ID" and UTF-8 for stdin.',
      'For a diff review, include the requested git diff itself. Iskra runs in the cloud and cannot read the local checkout.',
      'Use the returned child id with bb thread wait and bb thread output. Report Iskra’s actual reply here with @thread:<id>. If the child fails, report the error.',
    ].join('\n'),
  }));

  bb.providers.register({
    id: 'iskra',
    displayName: 'Искра',
    icon: './assets/iskra.svg',
    strings: {
      signInHint: setupHint,
      expiredHint: setupHint,
      installUrl: 'https://cloud.iskrabot.ru',
    },
    maintenance: { health: true, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: 'none',
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ['full'],
      reasoningLevels: ['medium'],
    },
    composerActions: [],
    reasoningLevels: levels,
    models: { scope: 'host', fallback: [model] },
  });
}
