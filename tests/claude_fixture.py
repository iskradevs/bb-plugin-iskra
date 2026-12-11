"""A loopback Messages API for exercising real Claude Code and its Bash tool in bb."""
import json
import re
import shlex
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

QUESTION = 'check Iskra delegation'
SPAWN = ('bb thread spawn --parent-self --provider iskra --project "$BB_PROJECT_ID" --environment "$BB_ENVIRONMENT_ID" '
         '--parent-notifications off --prompt-file - --json')


def next_block(request):
    system = json.dumps(request.get('system', ''), ensure_ascii=False)
    messages = request['messages']
    # bb's provider supplies the plugin instructions in the Claude Code system prompt.
    prompt = system + json.dumps(messages, ensure_ascii=False)
    if QUESTION not in prompt:
        return {'type': 'text', 'text': 'fixture'}
    if SPAWN not in prompt.replace('\\"', '"'):
        return {'type': 'text', 'text': 'missing Iskra delegation instructions'}
    results = [b for m in messages if isinstance(m.get('content'), list)
               for b in m['content'] if b['type'] == 'tool_result']
    if not results:
        command = f"printf '%s' '{QUESTION}' | {SPAWN}"
        name = 'spawn'
    else:
        text = str(results[0]['content'])
        child = re.search(r'thr_[a-z0-9]+', text)
        if not child:
            return {'type': 'text', 'text': 'child command failed: ' + str(results[-1]['content'])[:500]}
        thread = child[0]
        if len(results) == 1:
            command = f'bb thread wait {thread} --timeout 60s --json && bb thread output {thread} --json'
            name = 'read'
        elif len(results) == 2 and results[-1].get('is_error') and 'bb thread log <child-id> --all --json' in system:
            read_reason = ('const events = JSON.parse(require("node:fs").readFileSync(0,"utf8"));'
                           'const turn = events.filter(e => e.type === "turn/completed").at(-1)?.data;'
                           'console.log(turn?.status === "failed" && turn.error?.message.startsWith("Проверьте ключ Искры")'
                           ' ? "ISKRA_KEY_REQUIRED" : "OTHER_FAILURE")')
            command = f'bb thread log {thread} --all --json | node -e {shlex.quote(read_reason)}'
            name = 'diagnose'
        elif len(results) == 3 and not results[-1].get('is_error') and 'ISKRA_KEY_REQUIRED' in str(results[-1]['content']):
            return {'type': 'text', 'text': 'Откройте + → Ключ Искры и повторите поручение.'}
        else:
            reply = 'first ' + QUESTION
            if reply not in str(results[-1]['content']):
                return {'type': 'text', 'text': 'child output missing'}
            return {'type': 'text', 'text': f'{reply} @thread:{thread}'}
    return {'type': 'tool_use', 'id': 'toolu_' + name, 'name': 'Bash',
            'input': {'command': command, 'description': 'Consult Iskra in bb'}}


class Messages(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['content-length'])))
        if self.path.split('?')[0] != '/v1/messages':
            self.send_error(404)
            return
        block = next_block(request)
        tool = block['type'] == 'tool_use'
        message = dict(type='message', id='msg_fixture', role='assistant', model=request['model'],
                       content=[], stop_reason=None, stop_sequence=None, usage=dict(input_tokens=20, output_tokens=1))
        stop = 'tool_use' if tool else 'end_turn'
        if request.get('stream'):
            initial = dict(block, input={}) if tool else dict(block, text='')
            delta = (dict(type='input_json_delta', partial_json=json.dumps(block['input'])) if tool
                     else dict(type='text_delta', text=block['text']))
            events = [
                dict(type='message_start', message=message),
                dict(type='content_block_start', index=0, content_block=initial),
                dict(type='content_block_delta', index=0, delta=delta),
                dict(type='content_block_stop', index=0),
                dict(type='message_delta', delta=dict(stop_reason=stop, stop_sequence=None), usage=dict(output_tokens=20)),
                dict(type='message_stop'),
            ]
            body = ''.join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()
            content_type = 'text/event-stream'
        else:
            body = json.dumps(dict(message, content=[block], stop_reason=stop)).encode()
            content_type = 'application/json'
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def local_claude_api():
    with ThreadingHTTPServer(('127.0.0.1', 0), Messages) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            worker.join()
