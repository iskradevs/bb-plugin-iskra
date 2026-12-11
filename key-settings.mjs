export const keyName = 'ISKRA_API_KEY';

// bb exposes names and notes but masks every value, including an empty override.
export async function readKeySettings(sdk, projectId) {
  const [project, view] = await Promise.all([
    sdk.projects.get({ projectId }),
    sdk.projects.machineEnvironment({ projectId }),
  ]);
  return {
    name: project.name,
    project: view.variables.find(row => row.name === keyName),
    global: view.inheritedVariables.find(row => row.name === keyName),
  };
}

export function sameKeySettings(a, b) {
  return ['project', 'global'].every(scope =>
    Boolean(a[scope]) === Boolean(b[scope]) && a[scope]?.note === b[scope]?.note);
}

export function saveKey(sdk, projectId, scope, key, settings) {
  const value = { name: keyName, value: key, note: settings[scope]?.note ?? null };
  if (scope === 'project') return sdk.projects.setMachineEnvironmentVariable({ projectId, ...value });
  if (scope === 'global' && !settings.project) return sdk.system.setMachineEnvironmentVariable(value);
  throw new Error('В этом проекте уже задан отдельный ключ.');
}
