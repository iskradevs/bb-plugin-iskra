import {
  BRIDGE_JSON_RPC_ERRORS as errors, BRIDGE_NOTIFICATION_METHODS, PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_NOTIFICATION_METHOD, createBridgeIo, createBridgeLineHandler,
  experimental_buildProviderCliEnv, experimental_killPortableProcess, experimental_spawnPortableProcess, experimental_defineProviderBridge, commandListParamsSchema, initializeParamsSchema, modelListParamsSchema, providerMaintenanceParamsSchema,
  threadResumeParamsSchema, threadStartParamsSchema, threadStopParamsSchema, turnStartParamsSchema,
  turnSteerParamsSchema, type PromptInput, type ProviderHealth, type ThreadDelta,
} from '@get-bb/plugin-sdk/provider-bridge';
import { chatTurn, connectedThreadHint, ThreadKeyMismatchError } from './conversation.mjs';
import { model } from './model.mjs';
import { authorizeKey, KeySetupError, savedKey, setupHint } from './credentials.mjs';

const io = createBridgeIo();
const api = 'https://cloud.iskrabot.ru/api/openai/v1';
let dataDir: string;

const connectCommand = 'iskra-connect';

async function readHealth(configured?: string): Promise<ProviderHealth> {
  const health: ProviderHealth = {
    status: 'unauthenticated', statusMessage: null, accountEmail: null, planLabel: null,
    installedVersion: null, minimumSupportedVersion: null, canInstall: false,
    canUpdate: false, loginCommand: null,
  };
  try {
    const key = await savedKey(configured);
    if (!key) return { ...health, status: 'unknown', statusMessage: 'Ключ проекта проверяется при обращении. ' + setupHint };
    await authorizeKey(key);
    return { ...health, status: 'ready' };
  } catch (error) {
    return { ...health, status: 'unknown', statusMessage: error instanceof Error ? error.message : 'Ошибка подключения.' };
  }
}

async function reply(session: Session, message: string, signal: AbortSignal, onSend: () => void, reasoningLevel?: string, configured?: string): Promise<string> {
  const credential = await savedKey(configured);
  signal.throwIfAborted();
  if (!credential) throw new KeySetupError('Ключ не задан.');
  if (message.trim() === '/' + connectCommand) {
    const profileId = await authorizeKey(credential, fetch, signal);
    const hint = await connectedThreadHint({ dir: dataDir, thread: session.thread, credential });
    signal.throwIfAborted();
    onSend();
    return hint + ' ID профиля ' + profileId.slice(-8) + '.';
  }
  return chatTurn({
    dir: dataDir, thread: session.thread, message, credential, signal, reasoningLevel, onSend,
    onBusy: () => emit(session, { kind: 'provider.warning',
      summary: 'Искра ещё готовит предыдущий ответ. Текущий вопрос отправится автоматически.' }),
    request: (body: unknown) => fetch(api + '/chat/completions', {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
}

type Turn = { input: PromptInput[]; clientRequestId?: string; reasoningLevel?: string; configuredKey?: string };
type Session = { thread: string; active?: { controller: AbortController; handoffs: Set<Promise<void>> } };
const sessions = new Map<string, Session>();
function notify(method: string, params: unknown) {
  io.send({ jsonrpc: '2.0', method, params });
}
function emit(session: Session, ...deltas: ThreadDelta[]) {
  notify(THREAD_DELTA_NOTIFICATION_METHOD, { threadId: session.thread, deltas });
}

function inputText(input: PromptInput[]): string {
  if (input.some(part => part.type !== 'text')) {
    throw new Error('Искра для bb поддерживает текст. Вставьте содержимое вложения в сообщение.');
  }
  const text = input.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
  if (!text.trim()) throw new Error('Введите текст сообщения.');
  return text;
}

// Явный Send now обходит серверный message.dispatch. Если ход ещё идёт,
// возвращаем сообщение в штатную очередь до подтверждения доставки мостом.
async function enqueueBusyTurn(thread: string, turn: Turn, envVars?: Record<string, string>) {
  const text = inputText(turn.input);
  const env = experimental_buildProviderCliEnv(envVars);
  const args = ['thread', 'queue', 'create', thread, '--message-file', '-', '--json'];
  const child = experimental_spawnPortableProcess({
    command: env.BB_CLI || 'bb', args, env, stdio: ['pipe', 'ignore', 'ignore'],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('bb не подтвердил запись уточнения. Проверьте очередь перед повторной отправкой.'));
      experimental_killPortableProcess(child, 'SIGKILL');
    }, 8000);
    const fail = () => {
      clearTimeout(timer);
      reject(new Error('bb не смог добавить уточнение в очередь. Повторите отправку.'));
    };
    child.once('error', fail);
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else fail();
    });
    child.stdin!.on('error', fail);
    child.stdin!.end(text);
  });
}

async function runTurn(session: Session, turn: Turn) {
  const active = { controller: new AbortController(), handoffs: new Set<Promise<void>>() };
  const { signal } = active.controller;
  session.active = active;
  emit(session, { kind: 'turn.open' },
    { kind: 'extension.state', extensionKind: 'iskra/key-help', payload: null });
  let checkingConnection = false;
  let end: ThreadDelta[];
  try {
    const message = inputText(turn.input);
    checkingConnection = message.trim() === '/' + connectCommand;
    const text = await reply(session, message, signal, () => {
      if (turn.clientRequestId) emit(session, { kind: 'input.accepted', clientRequestId: turn.clientRequestId });
    }, turn.reasoningLevel, turn.configuredKey);
    const key = { channel: 'assistant' };
    end = [
      { kind: 'item.textDelta', key, channel: 'agentMessage', text },
      { kind: 'item.textClose', key, channel: 'agentMessage' },
      { kind: 'turn.boundary', status: 'completed' },
    ];
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Ошибка обращения к Искре.';
    end = [];
    if (error instanceof KeySetupError || error instanceof ThreadKeyMismatchError || checkingConnection) {
      end.push({ kind: 'provider.warning', summary: message },
        { kind: 'extension.state', extensionKind: 'iskra/key-help', payload: message });
    }
    end.push({ kind: 'turn.boundary', status: 'failed', error: { message } });
  }
  // После turn.boundary bb отнесёт поздний input.accepted к следующему ходу.
  while (active.handoffs.size) await Promise.all(active.handoffs);
  if (!signal.aborted) emit(session, ...end);
  session.active = undefined;
}

const handlers = {
  initialize: initializeParamsSchema,
  'model/list': modelListParamsSchema,
  'commands/list': commandListParamsSchema,
  'provider/health': providerMaintenanceParamsSchema,
  'thread/start': threadStartParamsSchema,
  'thread/resume': threadResumeParamsSchema,
  'thread/stop': threadStopParamsSchema,
  'turn/start': turnStartParamsSchema,
  'turn/steer': turnSteerParamsSchema,
};

export const experimental_providerBridge = experimental_defineProviderBridge({
  start(context) { dataDir = context.dataDir; },
  handleLine: createBridgeLineHandler({ handleParsedMessage(wire) {
    if (!wire || typeof wire !== 'object' || !('id' in wire) || !('method' in wire)) return;
    const { id, method } = wire;
    if ((typeof id !== 'string' && typeof id !== 'number') || typeof method !== 'string') return;
    if (!Object.hasOwn(handlers, method)) {
      return io.sendError(id, errors.METHOD_NOT_FOUND, 'Unsupported method: ' + method);
    }
    const params = 'params' in wire ? wire.params : undefined;
    const valid = handlers[method as keyof typeof handlers].safeParse(params);
    if (!valid.success) return io.sendError(id, errors.INVALID_PARAMS, 'Invalid parameters: ' + method);
    if (method === 'initialize') {
      return io.sendResult(id, { protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION, capabilities: {
        grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
        commands: { list: true }, sessionRestore: true, fork: 'none', approvalEnforcedBy: 'runtime', steerMode: 'queue',
      } });
    }
    if (method === 'provider/health') {
      void readHealth(providerMaintenanceParamsSchema.parse(params).envVars?.ISKRA_API_KEY).then(health => io.sendResult(id, { supported: true, health }));
      return;
    }
    if (method === 'commands/list') {
      return io.sendResult(id, { commands: [{ name: connectCommand, description: 'Проверить подключение Искры и ключ для этого треда' }] });
    }
    if (method === 'model/list') return io.sendResult(id, { models: [{ ...model, model: model.id }], selectedOnlyModels: [] });
    const data = valid.data;
    const thread = String(data.threadId);
    if (method === 'thread/start' || method === 'thread/resume') {
      if (method === 'thread/resume' && data.providerThreadId !== thread) {
        return io.sendError(id, errors.SESSION_NOT_RESTORABLE, 'Этот диалог принадлежит другому треду.');
      }
      if (sessions.get(thread)?.active) return io.sendError(id, errors.BRIDGE_ERROR, 'Дождитесь ответа Искры.');
      const session: Session = { thread };
      sessions.set(thread, session);
      notify(BRIDGE_NOTIFICATION_METHODS.threadIdentity, { threadId: thread, providerThreadId: thread });
      emit(session, { kind: 'session.reset' });
      io.sendResult(id, { providerThreadId: thread, sessionRestorable: true });
      if (Array.isArray(data.input) && data.input.length) {
        void runTurn(session, { input: data.input, reasoningLevel: data.options.reasoningLevel, configuredKey: data.options.envVars?.ISKRA_API_KEY });
      }
      return;
    }
    const session = sessions.get(thread);
    if (!session || data.providerThreadId !== thread) return io.sendError(id, errors.INVALID_PARAMS, 'Нет активного диалога.');
    if (method === 'thread/stop') {
      sessions.delete(thread);
      const active = session.active;
      if (!active) return io.sendResult(id, {});
      active.controller.abort();
      void Promise.all(active.handoffs).then(() => {
        if (data.intent === 'interrupt') emit(session, { kind: 'turn.boundary', status: 'interrupted' });
        io.sendResult(id, {});
      });
      return;
    }
    if (method === 'turn/steer' && !session.active) return io.sendError(id, errors.NO_ACTIVE_TURN, 'Ход уже завершён.');
    const turn = { input: data.input as PromptInput[], clientRequestId: data.clientRequestId as string,
      reasoningLevel: data.options.reasoningLevel, configuredKey: data.options.envVars?.ISKRA_API_KEY };
    if (session.active) {
      const { handoffs } = session.active;
      const handoff = enqueueBusyTurn(thread, turn, data.options.envVars).then(
        () => {
          // У записи в очереди будет свой ID. Закрываем исходную команду Send now.
          if (method === 'turn/steer') emit(session,
            { kind: 'input.accepted', clientRequestId: turn.clientRequestId },
            { kind: 'provider.warning', summary: 'Уточнение вернулось в очередь bb. Текущий ответ не изменился.' });
          io.sendResult(id, {});
        },
        error => io.sendError(id, errors.BRIDGE_ERROR, error.message),
      );
      handoffs.add(handoff);
      void handoff.then(() => handoffs.delete(handoff));
      return;
    }
    io.sendResult(id, {});
    void runTurn(session, turn);
  } }),
});
