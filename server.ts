import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { model } from './model.mjs';

export default function iskra(bb: BbPluginApi) {
  bb.providers.register({
    id: 'iskra',
    displayName: 'Искра',
    icon: './assets/iskra.svg',
    strings: {
      signInHint: 'Отправьте первое сообщение и подключите ключ в открывшемся окне macOS.',
      expiredHint: 'Выберите /iskra-connect в треде Искры, чтобы заменить ключ.',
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
    models: { scope: 'host', fallback: [model] },
  });
}
