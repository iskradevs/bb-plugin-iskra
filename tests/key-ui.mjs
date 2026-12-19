import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

// bb_smoke.py supplies a fresh loopback bb with a synthetic Iskra API.
const [origin, project, thread, parent, bbVersion] = process.argv.slice(2);
const original = 'Original question before setup';
const draft = 'Leave this draft here';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const keysUrl = 'https://cloud.iskrabot.ru/settings/api-keys?preset=chat';
  const feedbackUrl = 'https://cloud.iskrabot.ru/help?feedback=bb';
  // Never reach the real site. Observe the URL the browser actually receives.
  const opened = [];
  await page.context().route('https://cloud.iskrabot.ru/**', async route => {
    opened.push(route.request().url());
    await route.fulfill({ contentType: 'text/html', body: 'Iskra test form' });
  });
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
  async function prepareDraft() {
    // bb mounts the editor before loading the provider and plugin contributions.
    // Opening the menu or palette during that update can dismiss it before activation.
    await editor.waitFor();
    await page.waitForLoadState('networkidle');
    await editor.fill(draft);
  }
  await page.goto(origin + '/projects/' + project);
  await prepareDraft();
  await page.getByRole('button', { name: 'Prompt actions' }).click();
  const feedback = page.getByRole('menuitem', { name: /Обратная связь об Искре/ });
  await feedback.waitFor();
  async function checkOpened(activate) {
    await Promise.all([
      page.context().waitForEvent('response', { predicate: r => r.url().startsWith('https://cloud.iskrabot.ru/') }),
      activate(),
    ]);
    assert.deepEqual(opened.splice(0), [feedbackUrl]);
    for (const tab of page.context().pages()) if (tab !== page) await tab.close();
    assert.equal(await editor.innerText(), draft);
  }
  await checkOpened(() => feedback.click());
  await visit(parent);
  await prepareDraft();
  await page.keyboard.press('ControlOrMeta+Shift+p');
  const search = page.getByPlaceholder('Search commands…');
  await search.fill('Обратная связь об Искре');
  await page.getByRole('option', { name: /Обратная связь об Искре/, selected: true }).waitFor();
  await checkOpened(() => search.press('Enter'));
  await page.getByRole('button', { name: 'Prompt actions' }).click();
  await page.getByText('Ключ Искры', { exact: true }).click();
  for (const url of [keysUrl, feedbackUrl]) {
    assert.equal(await form.getByText(url, { exact: true }).getAttribute('href'), url);
  }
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
  assert.equal(await page.getByRole('link', { name: /Обратная связь об Искре/ }).getAttribute('href'), feedbackUrl);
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
  console.log('PASS: feedback menu, palette, key error link, manual URLs and intact drafts');
  console.log('PASS: setup in another agent, stale verification, encrypted scopes, intact draft, original question answered');
} finally {
  await browser.close();
}
