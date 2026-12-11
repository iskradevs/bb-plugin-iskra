import assert from 'node:assert/strict';
import test from 'node:test';
import { keyName, readKeySettings, sameKeySettings, saveKey } from './key-settings.mjs';

test('a project can override the inherited key without rewriting the global value or the other variables', async () => {
  const global = { name: keyName, value: null, note: 'team' };
  const project = { ...global, note: 'demo' };
  const writes = [];
  const view = { inheritedVariables: [global], variables: [{ name: 'UNRELATED', value: null }] };
  const sdk = {
    projects: { get: async () => ({ name: 'Demo' }), machineEnvironment: async () => view,
      setMachineEnvironmentVariable: input => writes.push(input) },
    system: { setMachineEnvironmentVariable: input => writes.push(input) },
  };
  const before = await readKeySettings(sdk, 'demo');
  assert.equal(before.global.note, 'team');
  assert.equal(before.project, undefined);
  saveKey(sdk, 'demo', 'global', 'test-1', before);
  view.variables.push(project);
  const updated = await readKeySettings(sdk, 'demo');
  assert.equal(sameKeySettings(before, updated), false);
  assert.equal(sameKeySettings(updated, await readKeySettings(sdk, 'demo')), true);
  assert.throws(() => saveKey(sdk, 'demo', 'global', 'test-2', updated));
  saveKey(sdk, 'demo', 'project', 'test-2', updated);
  assert.deepEqual(writes, [{ name: keyName, value: 'test-1', note: 'team' },
    { name: keyName, value: 'test-2', note: 'demo', projectId: 'demo' }]);
});
