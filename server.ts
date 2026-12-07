import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { setupHint } from './credentials.mjs';
import { levels, model } from './model.mjs';

export default function iskra(bb: BbPluginApi) {
  bb.agents.configure(({ provider }) => ({
    tools: [],
    skills: [],
    instructions: provider.id === 'iskra' ? undefined : [
      'When the user asks to consult Искра (Iskra), e.g. «посоветуйся с Искрой» or «попроси Искру проверить diff», use the installed bb provider iskra unless the user specifies another route.',
      'Send the question and relevant text on stdin to: bb thread spawn --parent-self --provider iskra --environment "$BB_ENVIRONMENT_ID" --parent-notifications off --prompt-file - --json',
      'In PowerShell use "$env:BB_ENVIRONMENT_ID" for the environment and UTF-8 for stdin.',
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
