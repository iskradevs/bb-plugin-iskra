"""Run bb's catalog build, local install and thread flows against a synthetic cloud."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

repo = Path(__file__).resolve().parents[1]
dist = Path(sys.argv[1]).resolve() / 'dist'
node = 'node'

with tempfile.TemporaryDirectory(prefix='bb-iskra-e2e-') as tmp:
    root = Path(tmp)
    data = root / 'bb-data'
    fixture = root / 'checkout'
    fixture.mkdir()
    subprocess.run(['git', 'init', '-q', str(fixture)], check=True)
    subprocess.run(['git', '-C', str(fixture), '-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid',
                    'commit', '--allow-empty', '-qm', 'Fixture'], check=True)
    env = dict(os.environ, BB_DATA_DIR=str(data), BB_SERVER_URL='http://127.0.0.1:39756', BB_TELEMETRY='0',
               NODE_OPTIONS='--require "' + (repo / 'tests/cloud-fixture.cjs').as_posix() + '"')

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

        def configure(key):
            config = cli('machine', 'env', 'set', 'ISKRA_API_KEY', '--project', project, value=key)
            assert config['variables'][0]['value'] is None

        def spawn(message):
            return cli('thread', 'spawn', '--project', project, '--machine', host, '--environment',
                       str(fixture), '--provider', 'iskra', '--prompt', message)['id']

        def wait_turn(thread, number):
            deadline = time.monotonic() + 55
            while time.monotonic() < deadline:
                events = cli('thread', 'log', thread, '--all')
                completed = [e['data'] for e in events if e['type'] == 'turn/completed']
                if len(completed) >= number:
                    assert all(k not in json.dumps(events) for k in keys)
                    return completed[number-1]
                time.sleep(0.5)
            raise RuntimeError(f'No completion for turn {number}')

        def follow(thread, message):
            cli('thread', 'tell', thread, message)

        def output(thread):
            return cli('thread', 'output', thread)['output'].strip()

        keys = ['isk_' + c*43 for c in 'ab']
        configure(keys[0])
        thread = spawn('hello')
        assert not wait_turn(thread, 1).get('error')
        assert output(thread) == 'first hello'
        follow(thread, 'follow-up')
        assert not wait_turn(thread, 2).get('error')
        assert output(thread) == 'again follow-up'
        follow(thread, '/iskra-connect')
        assert not wait_turn(thread, 3).get('error')
        assert 'подключена' in output(thread)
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
        assert 'Environment variables' in wait_turn(another, 4)['error']['message']
        for path in [data / 'bb.db', data / 'bb.db-wal', *data.glob('plugins/iskra/bridge-data/*.json')]:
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
