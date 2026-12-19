// Loaded only by the isolated bb test instance. No real credentials or cloud calls.
// Pause a history read before the bridge can acknowledge or send the question.
const files = require('node:fs/promises');
const path = require('node:path');
const markerDir = process.env.ISKRA_TEST_MARKERS;
if (markerDir) {
  const gate = path.join(markerDir, 'pause-history-read');
  const readFile = files.readFile;
  files.readFile = async function (file, ...args) {
    if (typeof file === 'string' && path.basename(path.dirname(file)) === 'bridge-data' &&
        require('node:fs').existsSync(gate)) {
      await files.writeFile(path.join(markerDir, 'wait-for-stop-preaccept'), '');
      const deadline = Date.now() + 20000;
      while (require('node:fs').existsSync(gate)) {
        if (Date.now() >= deadline) throw new Error('History read barrier timed out');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    return readFile.call(this, file, ...args);
  };
  require('node:module').syncBuiltinESMExports();
}
// Delay only the isolated bridge's queue insertion to reproduce Stop winning the race.
if (process.argv.includes('queue') && process.argv.includes('create') && process.argv.includes('--message-file')) {
  const gate = require('node:path').join(process.env.ISKRA_TEST_MARKERS, 'pause-queue-handoff');
  if (require('node:fs').existsSync(gate)) require('node:fs').writeFileSync(gate + '.started', '');
  const deadline = Date.now() + 15000;
  const lock = new Int32Array(new SharedArrayBuffer(4));
  while (require('node:fs').existsSync(gate)) {
    if (Date.now() >= deadline) throw new Error('Queue handoff barrier timed out');
    Atomics.wait(lock, 0, 0, 50);
  }
}
const original = globalThis.fetch;
if (original) {
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'cloud.iskrabot.ru') return original(input, init);
    const auth = new Headers(init?.headers).get('authorization');
    if (!['a', 'b'].some(char => auth === 'Bearer isk_' + char.repeat(43))) {
      return new Response(null, { status: 401 });
    }
    if (url.pathname === '/api/v1/me') return Response.json({
      profile_id: auth.endsWith('a') ? 'profile-1234abcd' : 'profile-bbbb5678', scopes: ['chat:run'],
    });
    if (url.pathname !== '/api/openai/v1/chat/completions') throw new Error('Unexpected cloud endpoint');
    const body = JSON.parse(init.body);
    const text = body.messages.at(-1).content;
    if (text.startsWith('Please keep this clarification 🪐 ')) {
      await files.appendFile(path.join(markerDir, 'clarifications'), text + '\n');
    }
    if (text === 'wait-for-stop-preaccept') await files.writeFile(path.join(markerDir, 'sent-after-stop'), '');
    if (text === 'simulate policy refusal') return Response.json({ error: { code: 'forbidden' } }, { status: 403 });
    if (text === 'simulate revoked key') return Response.json({ error: { code: 'invalid_api_key' } }, { status: 401 });
    if (text === 'simulate bad gateway') return new Response('<html>Bad gateway</html>', { status: 502 });
    if (text.startsWith('wait-for-stop-')) {
      const fs = require('node:fs/promises');
      const path = require('node:path');
      const { setTimeout } = require('node:timers/promises');
      await fs.writeFile(path.join(process.env.ISKRA_TEST_MARKERS, text), '');
      const release = path.join(process.env.ISKRA_TEST_MARKERS, text + '.release');
      while (!(await fs.access(release).then(() => true, () => false))) {
        await setTimeout(100, undefined, { signal: init.signal });
      }
    }
    const answer = (body.conversation_id === 'fixture-id' ? 'again ' : 'first ') + text;
    return Response.json({ conversation_id: 'fixture-id', choices: [{ message: { content: answer } }] });
  };
}
