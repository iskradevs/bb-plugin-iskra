import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

// bb_smoke.py supplies a fresh loopback bb with a synthetic Iskra API.
const [origin, project, thread, parent, bbVersion] = process.argv.slice(2);
const original = 'Original question before setup';
const draft = 'Leave this draft here';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const config = await (await page.request.get(origin + '/api/v1/system/config')).json();
  assert.ok((await page.request.put(origin + '/api/v1/settings/general', {
    data: { ...config.generalSettings, onboardingCompletedAt: new Date().toISOString() },
  })).ok());
  const form = page.getByRole('dialog', { name: 'Ключ Искры', exact: true });
  const password = form.getByLabel('Личный API-ключ');
  const verify = form.getByRole('button', { name: 'Проверить ключ' });
  const checked = form.getByText(/Ключ проверен · ID профиля/);
  const editor = page.locator('[contenteditable=true]').first();
  const visit = async id => {
    await page.goto(origin + '/projects/' + project + '/threads/' + id);
    await editor.waitFor();
  };
  await visit(parent);
  await editor.fill(draft);
  await page.getByRole('button', { name: 'Prompt actions' }).click();
  await page.getByText('Ключ Искры', { exact: true }).click();
  const projectScope = form.getByRole('radio', { name: /Только в проекте/ });
  const all = form.getByRole('radio', { name: /Во всех проектах/ });
  assert.ok(await projectScope.isChecked());
  assert.equal(await password.getAttribute('type'), 'password');
  await password.fill('wrong');
  await password.press('Enter');
  await form.getByRole('alert').filter({ hasText: /Неверный формат/ }).waitFor();

  // Keep the first successful verification response in flight while editing.
  const pattern = '**/api/v1/plugins/iskra/rpc/verifyKey';
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  let intercepted;
  const started = new Promise(resolve => { intercepted = resolve; });
  await page.route(pattern, async route => {
    const response = await route.fetch();
    intercepted();
    await delayed;
    await route.fulfill({ response });
  }, { times: 1 });
  await password.fill('isk_' + 'a'.repeat(43));
  await verify.click();
  await started;
  await password.fill('isk_' + 'b'.repeat(43));
  const received = page.waitForResponse(pattern);
  release();
  await (await received).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await checked.count(), 0, 'A response for the old key must not authorize saving');
  assert.ok(await verify.isEnabled());
  await verify.click();
  await checked.filter({ hasText: 'bbbb5678' }).waitFor();
  await all.check();
  assert.equal(await checked.count(), 0);
  await verify.click();
  await checked.filter({ hasText: 'bbbb5678' }).waitFor();
  await form.getByRole('button', { name: 'Подключить во всех проектах' }).click();
  await form.getByText('Общий ключ сохранён.').waitFor();
  await form.getByRole('button', { name: 'Готово' }).click();
  assert.equal(await editor.innerText(), draft);

  await visit(thread);
  await page.getByText(/Проверьте ключ Искры.*Откройте/).filter({ visible: true }).first().waitFor();
  await page.getByRole('button', { name: 'Ключ Искры', exact: true }).click();
  await form.getByText('Задан общий ключ bb.').waitFor();
  await password.fill('isk_' + 'a'.repeat(43));
  await verify.click();
  await checked.filter({ hasText: '1234abcd' }).waitFor();
  await form.getByRole('button', { name: /Подключить к «/ }).click();
  await form.getByText(/Ключ сохранён для/).waitFor();
  await form.getByRole('button', { name: 'Готово' }).click();
  const resend = page.getByRole('button', { name: 'Resend', exact: true });
  if (bbVersion.startsWith('0.52.')) await resend.click();
  else {
    assert.ok(bbVersion.startsWith('0.51.') && !(await resend.isVisible()));
    await editor.fill(original);
    await editor.press('Enter');
  }
  await page.getByText('first ' + original, { exact: true }).waitFor();
  console.log('PASS: setup in another agent, stale verification, encrypted scopes, intact draft, original question answered');
} finally {
  await browser.close();
}
