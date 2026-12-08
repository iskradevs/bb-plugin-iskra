// Loaded only by the isolated bb test instance. No real credentials or cloud calls.
const original = globalThis.fetch;
if (original) {
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'cloud.iskrabot.ru') return original(input, init);
    const auth = new Headers(init?.headers).get('authorization');
    if (!['a', 'b'].some(char => auth === 'Bearer isk_' + char.repeat(43))) {
      return new Response(null, { status: 401 });
    }
    if (url.pathname === '/api/v1/me') return Response.json({ scopes: ['chat:run'] });
    if (url.pathname !== '/api/openai/v1/chat/completions') throw new Error('Unexpected cloud endpoint');
    const body = JSON.parse(init.body);
    const text = body.messages.at(-1).content;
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
