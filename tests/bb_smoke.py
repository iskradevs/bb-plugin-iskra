"""Run bb's catalog build, local install and thread flows against a synthetic cloud."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from claude_fixture import QUESTION, local_claude_api

repo = Path(__file__).resolve().parents[1]
dist = Path(sys.argv[1]).resolve() / 'dist'
bb_version = json.loads((dist.parent / 'package.json').read_text(encoding='utf-8'))['version']
node = 'node'

with tempfile.TemporaryDirectory(prefix='bb-iskra-e2e-') as tmp, local_claude_api() as api_url:
    root = Path(tmp)
    data = root / 'bb-data'
    fixture = root / 'checkout'
    fixture.mkdir()
    subprocess.run(['git', 'init', '-q', str(fixture)], check=True)
    subprocess.run(['git', '-C', str(fixture), '-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid',
                    'commit', '--allow-empty', '-qm', 'Fixture'], check=True)
    env = dict(os.environ, ISKRA_TEST_MARKERS=str(root), BB_DATA_DIR=str(data), BB_SERVER_URL='http://127.0.0.1:39756', BB_TELEMETRY='0',
               NODE_OPTIONS='--require "' + (repo / 'tests/cloud-fixture.cjs').as_posix() + '"')

    config = root / 'claude-config'
    config.mkdir()
    env.update(ANTHROPIC_BASE_URL=api_url, ANTHROPIC_API_KEY='bb-test-key',
               CLAUDE_CONFIG_DIR=str(config), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',
               BB_CLAUDE_CODE_EXECUTABLE=str(Path(sys.argv[2]).resolve()))

    def cli(*args, value=None, timeout=60):
        proc = subprocess.run([node, str(dist / 'bb.js'), *args, '--json'], cwd=repo, env=env,
                              input=value, encoding='utf-8', capture_output=True, timeout=timeout)
        if proc.returncode:
            raise RuntimeError(f'{args[0:2]}: {proc.stderr.strip()} {proc.stdout.strip()}')
        return json.loads(proc.stdout)

    logfile = (root / 'bb.log').open('wb')
    app = [node, str(dist / 'bb-app.js')]
    process = subprocess.Popen([*app, '--data-dir', str(data), '--server-bind-host', '127.0.0.1',
                                '--server-port', '39756', '--host-daemon-port', '39757',
                                '--bundled', '--no-in-app-updates'], env=env, stdout=logfile, stderr=logfile)
    try:
        until = time.monotonic() + 90
        while True:
            try:
                host = next(h['id'] for h in cli('host', 'list') if h['status'] == 'connected')
                break
            except (RuntimeError, StopIteration, ValueError):
                if process.poll() is not None or time.monotonic() >= until:
                    raise RuntimeError('bb failed to start: ' + (root / 'bb.log').read_text(errors='replace')[-3500:])
                time.sleep(1)
        subprocess.run([node, str(dist / 'bb.js'), 'plugin', 'build', str(repo)], env=env, check=True)
        cli('plugin', 'install', str(repo), '--yes')
        project = cli('project', 'create', '--machine', host, '--root', str(fixture), '--name', 'Iskra test')['id']

        def check_delegation(key_missing=False):
            parent = cli('thread', 'spawn', '--project', project, '--machine', host, '--environment',
                         str(fixture), '--provider', 'claude-code', '--model', 'sonnet', '--permission-mode', 'full',
                         '--prompt', 'Попроси Искру: ' + QUESTION)['id']
            result = wait_turn(parent, 1)
            assert not result.get('error'), result
            reply = output(parent)
            children = [t for t in cli('thread', 'list', '--project', project, '--include-hidden')
                        if t.get('parentThreadId') == parent]
            assert len(children) == 1 and children[0]['providerId'] == 'iskra', reply
            child = children[0]['id']
            if key_missing:
                assert wait_turn(child, 1)['error']['message'].startswith('Проверьте ключ Искры')
                assert 'Ключ Искры' in reply and 'first ' + QUESTION not in reply, reply
            else:
                assert output(child) == 'first ' + QUESTION
                assert output(child) in reply and '@thread:' + child in reply, reply
            print('PASS: Claude Code reported the missing key' if key_missing else
                  'PASS: Claude Code delegated through bb and returned the child answer and link')

        def configure(key):
            config = cli('machine', 'env', 'set', 'ISKRA_API_KEY', '--project', project, value=key)
            assert config['variables'][0]['value'] is None

        def spawn(message):
            return cli('thread', 'spawn', '--project', project, '--machine', host, '--environment',
                       str(fixture), '--provider', 'iskra', '--prompt', message)['id']

        def wait_turn(thread, number):
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                events = cli('thread', 'log', thread, '--all')
                completed = [e['data'] for e in events if e['type'] == 'turn/completed']
                if len(completed) >= number:
                    assert all(k not in json.dumps(events) for k in keys)
                    return completed[number-1]
                time.sleep(0.5)
            raise RuntimeError(f'No completion for turn {number}: {[e["type"] for e in events][-15:]}')

        def follow(thread, message):
            cli('thread', 'tell', thread, message)

        def output(thread):
            return cli('thread', 'output', thread)['output'].strip()

        def check_queue(action):
            marker = 'wait-for-stop-' + action
            if action == 'preaccept':
                (root / 'pause-history-read').touch()
            waiting = spawn(marker)
            deadline = time.monotonic() + 40
            while not (root / marker).exists():
                if time.monotonic() >= deadline:
                    raise RuntimeError('The cloud did not receive the initial request: ' + str([e['data'].get('error') for e in cli('thread', 'log', waiting, '--all') if e['type'] == 'turn/completed']))
                time.sleep(0.1)
            clarification = 'Please keep this clarification 🪐'
            delivery = cli('thread', 'tell', waiting, clarification, '--mode', 'steer', '--reasoning-level', 'hard')
            assert delivery['delivery'] == 'queued', delivery
            row = delivery['queuedMessage']
            if action == 'finish':
                (root / (marker + '.release')).touch()
                assert not wait_turn(waiting, 2).get('error')
                assert output(waiting) == 'again ' + clarification
                assert not cli('thread', 'queue', 'list', waiting)
                print('PASS: clarification delivered after natural completion')
                return
            gate = root / 'pause-queue-handoff'
            if action == 'send-now':
                gate.touch()
                cli('thread', 'queue', 'send', waiting, row['id'])
                # The host can serialize Stop behind the ongoing handoff. Release as
                # soon as the server has seen Stop, before waiting for host completion.
                with ThreadPoolExecutor(max_workers=1) as pool:
                    stop = pool.submit(cli, 'thread', 'stop', waiting)
                    try:
                        deadline = time.monotonic() + 10
                        while not stop.done():
                            info = cli('thread', 'show', waiting)['thread']
                            if info['status'] in ('stopping', 'idle'):
                                break
                            if time.monotonic() >= deadline:
                                raise AssertionError('bb did not accept Stop during handoff')
                    finally:
                        gate.unlink()
                    stop.result()
            else:
                cli('thread', 'stop', waiting)
            if action == 'preaccept':
                (root / 'pause-history-read').unlink()
            cli('thread', 'wait', waiting, '--status', 'idle', '--timeout', '40s')
            remaining = cli('thread', 'queue', 'list', waiting)
            deadline = time.monotonic() + 10
            def safely_queued():
                return (len(remaining) == 1 and
                        (action != 'send-now' or remaining[0]['waitingOn']['kind'] in ('thread-busy', 'plugin')))
            while not safely_queued() and time.monotonic() < deadline:
                time.sleep(0.2)
                remaining = cli('thread', 'queue', 'list', waiting)
            if not remaining:
                events = cli('thread', 'log', waiting, '--all')
                raise AssertionError([(e['type'], e['data'].get('error')) for e in events][-20:])
            assert len(remaining) == 1 and clarification in json.dumps(remaining[0], ensure_ascii=False), remaining
            row = remaining[0]
            assert safely_queued() and row['reasoningLevel'] == 'hard', row
            if action == 'preaccept':
                events = cli('thread', 'log', waiting, '--all')
                assert not any(e['type'] == 'turn/input/accepted' for e in events)
            cli('thread', 'queue', 'send', waiting, row['id'])
            assert not wait_turn(waiting, 2).get('error')
            assert output(waiting) == 'first ' + clarification
            assert not cli('thread', 'queue', 'list', waiting)
            assert not (root / 'sent-after-stop').exists()
            print(f'PASS: {action} keeps the clarification in the bb queue and Send delivers it')

        def check_recovery():
            thread = spawn('first question')
            assert not wait_turn(thread, 1).get('error')
            state_path = data / 'plugins/iskra/bridge-data' / (hashlib.sha256(thread.encode()).hexdigest() + '.json')
            original = state_path.read_bytes()
            follow(thread, 'simulate bad gateway')
            assert 'HTTP 502' in wait_turn(thread, 2)['error']['message']
            assert state_path.read_bytes() == original

            # Files from v0.3.0 can be larger than the restore budget.
            state = json.loads(original)
            state['messages'] *= 110
            state_path.write_text(json.dumps(state), encoding='utf-8')
            follow(thread, 'resume old conversation')
            assert not wait_turn(thread, 3).get('error')
            assert output(thread) == 'again resume old conversation'
            compact = json.loads(state_path.read_bytes())
            assert compact['conversation_id'] == state['conversation_id']
            assert len(compact['messages']) == 198
            assert compact['messages'][-1]['content'] == output(thread)

            state_path.write_bytes(b'{"owner":')
            follow(thread, 'resume damaged conversation')
            message = wait_turn(thread, 4)['error']['message']
            assert 'повреждена' in message and 'новый тред' in message, message
            assert state_path.read_bytes() == b'{"owner":'
            print('PASS: HTTP 502, legacy history compaction and damaged-state recovery guidance')

        keys = ['isk_' + c*43 for c in 'ab']
        configure('')
        blocked = spawn('first question before setup')
        reason = wait_turn(blocked, 1)['error']['message']
        assert reason.startswith('Проверьте ключ Искры') and '+ → Ключ Искры' in reason
        events = cli('thread', 'log', blocked, '--all')
        assert any(e['type'] == 'provider/warning' and e['data'].get('summary') == reason for e in events)
        assert not any(e['type'] == 'turn/input/accepted' for e in events)
        check_delegation(key_missing=True)
        ui_thread = spawn('Original question before setup')
        assert wait_turn(ui_thread, 1).get('error')
        parent = cli('thread', 'spawn', '--project', project, '--machine', host, '--environment',
                     str(fixture), '--provider', 'claude-code', '--model', 'sonnet', '--prompt', 'UI fixture')['id']
        assert not wait_turn(parent, 1).get('error')
        cli('machine', 'env', 'unset', 'ISKRA_API_KEY', '--project', project)
        subprocess.run([node, str(repo / 'tests/key-ui.mjs'), env['BB_SERVER_URL'], project, ui_thread, parent, bb_version],
                       env=env, check=True, timeout=100)
        follow(ui_thread, '/iskra-connect')
        assert not wait_turn(ui_thread, 3).get('error') and '1234abcd' in output(ui_thread)
        cli('machine', 'env', 'unset', 'ISKRA_API_KEY', '--project', project)
        follow(ui_thread, '/iskra-connect')
        assert not wait_turn(ui_thread, 4).get('error') and 'bbbb5678' in output(ui_thread)
        configure(keys[0])
        cli('thread', 'retry', blocked)
        assert not wait_turn(blocked, 2).get('error')
        assert output(blocked) == 'first first question before setup'
        follow(blocked, 'simulate policy refusal')
        assert not wait_turn(blocked, 3)['error']['message'].startswith('Проверьте ключ Искры')
        follow(blocked, 'simulate revoked key')
        revoked = wait_turn(blocked, 4)['error']['message']
        assert revoked.startswith('Проверьте ключ Искры') and 'Continue' in revoked
        for action in ('preaccept', 'stop', 'send-now', 'finish'):
            check_queue(action)
        check_recovery()
        thread = spawn('hello')
        assert not wait_turn(thread, 1).get('error')
        assert output(thread) == 'first hello'
        follow(thread, 'follow-up')
        assert not wait_turn(thread, 2).get('error')
        assert output(thread) == 'again follow-up'
        follow(thread, '/iskra-connect')
        assert not wait_turn(thread, 3).get('error')
        assert 'подключена' in output(thread) and '1234abcd' in output(thread)
        configure(keys[1])
        follow(thread, 'rotated')
        assert 'другой ключ' in wait_turn(thread, 4)['error']['message']
        another = spawn('new account')
        assert not wait_turn(another, 1).get('error')
        assert output(another) == 'first new account'
        configure('invalid-test-override')
        follow(another, 'invalid key')
        assert 'Неверный формат' in wait_turn(another, 2)['error']['message']
        cli('machine', 'env', 'set', 'ISKRA_API_KEY', value=keys[1])
        cli('machine', 'env', 'unset', 'ISKRA_API_KEY', '--project', project)
        follow(another, 'inherited')
        assert not wait_turn(another, 3).get('error')
        assert output(another) == 'again inherited'
        configure('')
        follow(another, 'empty override')
        assert '+ → Ключ Искры' in wait_turn(another, 4)['error']['message']
        configure(keys[0])
        check_delegation()
        for path in [data / 'bb.db', data / 'bb.db-wal', *data.glob('plugins/iskra/bridge-data/*.json'), *data.glob('plugins/iskra/logs/*.log'),
                     *data.glob('logs/*.log'), root / 'bb.log']:
            if path.exists():
                contents = path.read_bytes()
                assert all(key.encode() not in contents for key in keys), f'Unmasked test key in {path.name}'
        print('PASS: project and global keys, chat, follow-up, auth check, rotation and empty override')
    finally:
        subprocess.run([*app, 'stop'], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        logfile.close()
