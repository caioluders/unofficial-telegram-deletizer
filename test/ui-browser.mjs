// End-to-end test of the workspace page and background worker in a real
// Chromium with the extension loaded. Telegram is replaced by fixtures.
import { chromium, expect } from '@playwright/test';
import { build } from 'esbuild';
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const executablePath = process.env.CHROMIUM_PATH || `${process.env.HOME}/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome`;
const dir = '.test-ui-extension';
await rm(dir, { recursive: true, force: true });
await mkdir('test-results', { recursive: true });
await cp('public', dir, { recursive: true });
await writeFile(`${dir}/control.html`, '<!doctype html><title>Test control</title>');
await build({ entryPoints: { app: 'test/browser-fixture.js', background: 'test/background-fixture.js' }, outdir: dir, platform: 'browser', bundle: true, format: 'iife', logLevel: 'warning' });

const profile = await mkdtemp(`${tmpdir()}/telegram-ui-test-`), extension = resolve(dir);
const errors = [];
let context;
const launch = () => chromium.launchPersistentContext(profile, { executablePath, headless: true, viewport: { width: 1280, height: 900 },
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--no-sandbox'] });
const watch = page => { page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); }); return page; };
const fx = (page, fn, arg) => page.evaluate(fn, arg);
const storage = page => page.evaluate(() => chrome.storage.local.get(null));

try {
  context = await launch();
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extId = worker.url().split('/')[2], url = `chrome-extension://${extId}/index.html`;
  let page = watch(await context.newPage());
  await page.goto(url);
  const chip = (group, name) => page.locator(`#${group} [role=radio]`, { hasText: name });
  const row = name => page.locator('#picker-list li', { hasText: name });

  // ---- Sign in: credentials → QR → password → home
  await expect(page.locator('#screen-login')).toBeVisible();
  await page.screenshot({ path: 'test-results/ui-login.png', fullPage: true });
  await page.fill('#api-id', '12345');
  await page.fill('#api-hash', 'a'.repeat(32));
  await page.click('#connect');
  await expect(page.locator('#qr-step')).toBeVisible();
  await fx(page, () => fixture.finishLogin());
  await expect(page.locator('#password-form')).toBeVisible();
  await page.fill('#password', 'secret');
  await page.locator('#password-form button').click();
  await expect(page.locator('#screen-home')).toBeVisible();
  await expect(page.locator('#account-name')).toHaveText('Test User');
  await expect(page.locator('#auto-switch')).toHaveAttribute('aria-checked', 'false');
  await page.screenshot({ path: 'test-results/ui-home-off.png', fullPage: true });

  // ---- The toolbar launcher can find this tab without the "tabs" permission
  assert.equal(await worker.evaluate(async u => (await chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [u] })).length, url), 1);

  // ---- Auto-delete: chips + switch take effect immediately
  await chip('auto-chips', '1 week').click();
  assert.equal((await storage(page))['auto-global:42'], undefined, 'choosing a time while off saves nothing');
  await page.click('#auto-switch');
  await expect(page.locator('#auto-switch')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#toast')).toContainText('1 week');
  await chip('auto-chips', 'Custom').click();
  await page.locator('#auto-chips input').fill('0');
  await page.locator('#auto-chips button', { hasText: 'Set' }).click();
  await expect(page.locator('#toast')).toHaveClass(/error/);
  await page.locator('#auto-chips input').fill('2');
  await page.locator('#auto-chips select').selectOption('weeks');
  await page.locator('#auto-chips button', { hasText: 'Set' }).click();
  await expect(chip('auto-chips', '2 weeks')).toHaveAttribute('aria-checked', 'true');
  await expect.poll(async () => (await storage(page))['auto-global:42'].retention).toBe(1209600);
  await chip('auto-chips', '1 day').click();
  await expect.poll(async () => (await storage(page))['auto-global:42'].retention).toBe(86400);
  await expect(page.locator('#auto-status')).toContainText(/Active|Checked/);

  // ---- Kept chats from the Auto-delete card
  await page.click('#auto-chats');
  await expect(page.locator('#view-picker')).toBeVisible();
  await expect(page.locator('#picker-title')).toHaveText('Auto-delete chats');
  await row('Morgan').locator('.row-title').click();
  await expect(row('Morgan').locator('.tag')).toHaveText('Kept');
  await expect(page.locator('#picker-summary')).toHaveText('1 chat kept');
  await page.click('#picker-next');
  await expect(page.locator('#view-main')).toBeVisible();
  await expect(page.locator('#auto-chats-text')).toHaveText('All chats except 1 kept chat');
  assert.deepEqual((await storage(page))['keep:42'], { 'user:78': 'Morgan' });
  assert.equal(await fx(page, () => fixture.deletes.length), 0, 'no deletion so far');

  // ---- Delete everything: choose → review → run
  await fx(page, () => { fixture.delay = 150; fixture.failChat = 'channel:88'; });
  await page.click('#wipe-start');
  await expect(page.locator('#picker-title')).toHaveText('Choose chats to clean');
  await expect(row('Morgan').locator('.tag')).toHaveText('Kept');
  await expect(row('Family').locator('.row-sub')).toHaveText('Group · 3 messages');
  await expect(page.locator('#picker-summary')).toHaveText('4 chats · 12 messages');
  // Preview shows the actual messages that would be deleted.
  await row('Family').locator('.peek').click();
  await expect(row('Family').locator('.preview li')).toHaveCount(3);
  await expect(row('Family').locator('.preview')).toContainText('My note');
  // Filters and search.
  await page.locator('[data-filter=people]').click();
  await expect(page.locator('#picker-list > li')).toHaveCount(2);
  await page.locator('[data-filter=all]').click();
  await page.fill('#picker-search', 'book');
  await expect(page.locator('#picker-list > li')).toHaveCount(1);
  await row('Book club').locator('.row-title').click();
  await page.fill('#picker-search', '');
  await page.dispatchEvent('#picker-search', 'input');
  await expect(page.locator('#picker-summary')).toHaveText('3 chats · 9 messages');
  await page.screenshot({ path: 'test-results/ui-picker.png', fullPage: true });

  await page.click('#picker-next');
  await expect(page.locator('#view-review')).toBeVisible();
  await expect(page.locator('#review-total')).toHaveText('9 messages');
  await expect(page.locator('#review-scope')).toHaveText('Yours, in 3 chats');
  await expect(page.locator('#review-kept-summary')).toHaveText('Keeping 2 chats');
  await expect(chip('review-chips', '1 day')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#review-go')).toBeDisabled();
  await page.fill('#review-confirm', 'delete');
  await expect(page.locator('#review-go')).toHaveText('Delete 9 messages');
  await page.screenshot({ path: 'test-results/ui-review.png', fullPage: true });
  await page.click('#review-go');

  await expect(page.locator('#wipe-job')).toBeVisible();
  await expect(page.locator('#wipe-log li')).toHaveCount(3);
  await expect(page.locator('#wipe-kept-summary')).toHaveText('Keeping 2 chats');
  await expect(page.locator('#wipe-log li.active')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/ui-wipe-running.png', fullPage: true });
  await page.click('#wipe-stop');
  await expect(page.locator('#wipe-title')).toHaveText('Paused');
  const deletedAtStop = await fx(page, () => fixture.deletes.length);
  await page.waitForTimeout(400);
  assert.equal(await fx(page, () => fixture.deletes.length), deletedAtStop, 'nothing is deleted while paused');
  await page.click('#wipe-resume');
  await expect(page.locator('#wipe-title')).toHaveText('Done', { timeout: 15000 });
  await expect(page.locator('#wipe-log li.failed')).toContainText('Old team');
  await expect(page.locator('#wipe-log li.done').first()).toContainText('3 deleted');
  await page.screenshot({ path: 'test-results/ui-wipe-done.png', fullPage: true });

  const mine = await fx(page, () => fixture.messages.filter(m => m.senderId === '42').map(m => m.peerId));
  assert.deepEqual([...new Set(mine)].sort(), ['channel:66', 'channel:88', 'user:78'], 'kept chats and the failed chat keep my messages');
  assert.equal(await fx(page, () => fixture.messages.filter(m => m.senderId === '7').length), 5, 'other people’s messages all remain');
  assert.equal(await fx(page, () => fixture.bothSides), 0);
  assert.deepEqual((await storage(page))['keep:42'], { 'channel:66': 'Book club', 'user:78': 'Morgan' });

  await fx(page, () => { fixture.failChat = null; fixture.delay = 0; });
  await page.click('#wipe-retry');
  await expect(page.locator('#wipe-log li.failed')).toHaveCount(0, { timeout: 10000 });
  await expect(page.locator('#wipe-sub')).toHaveText('9 messages deleted in 3 chats');

  // ---- Auto-delete skips kept chats too
  const start = (await storage(page))['auto-global:42'].startDate;
  await fx(page, s => {
    fixture.now = (s + 3 * 86400) * 1000; fixture.recent = true;
    for (const peer of ['55', 'channel:66', 'user:77', 'user:78']) fixture.messages.push(makeMessage(peer, '42', s + 60));
  }, start);
  const control = await context.newPage();
  await control.goto(`chrome-extension://${extId}/control.html`);
  await control.evaluate(() => chrome.runtime.sendMessage({ type: 'automation-tick' }).catch(() => {}));
  await expect.poll(() => fx(page, s => fixture.messages.filter(m => m.date === s + 60).map(m => m.peerId).sort(), start), { timeout: 10000 })
    .toEqual(['channel:66', 'user:78']);

  // ---- Reload: settings and result persist
  await page.reload();
  await expect(page.locator('#auto-switch')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#wipe-title')).toHaveText('Done');
  await page.click('#wipe-dismiss');
  await expect(page.locator('#wipe-idle')).toBeVisible();

  // ---- Mobile layout: no horizontal scrolling
  await page.setViewportSize({ width: 375, height: 800 });
  assert.equal(await fx(page, () => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: 'test-results/ui-mobile.png', fullPage: true });
  await page.click('#wipe-start');
  await expect(page.locator('#picker-summary')).toContainText('chats');
  assert.equal(await fx(page, () => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: 'test-results/ui-mobile-picker.png', fullPage: true });
  await page.click('#picker-back');
  await page.setViewportSize({ width: 1280, height: 900 });

  // ---- Background: an unfinished deletion continues with the tab closed
  await page.close();
  await control.evaluate(async () => {
    const msg = (id, peerId, senderId) => ({ id, peerId, senderId, kind: 'message', date: 1700000000 });
    await chrome.storage.local.set({
      testBackgroundMessages: [msg(3, '55', '42'), msg(2, '55', '7'), msg(1, 'user:77', '42')],
      'keep:42': { 'user:77': 'Alex <test>' },
      'wipe-job:42': { version: 1, accountId: '42', revision: 'bg', state: 'running', retention: 86400, createdAt: Date.now(), kept: [], log: [],
        chats: [{ id: '55', title: 'Family <test>', kind: 'basic', status: 'pending', deleted: 0 },
          { id: 'user:77', title: 'Alex <test>', kind: 'private', status: 'pending', deleted: 0 }] },
    });
    await chrome.alarms.create('telegram-own-auto-delete', { when: Date.now() + 100, periodInMinutes: 1 });
  });
  await expect.poll(() => control.evaluate(async () => (await chrome.storage.local.get('wipe-job:42'))['wipe-job:42'].state), { timeout: 15000 }).toBe('done');
  assert.deepEqual(await control.evaluate(async () => (await chrome.storage.local.get('testBackgroundMessages')).testBackgroundMessages.map(m => m.id)), [2, 1], 'kept chat skipped in the background too');
  assert.equal(await control.evaluate(async () => (await chrome.alarms.get('telegram-own-auto-delete')).periodInMinutes), 1);

  // ---- Sign out turns auto-delete off and forgets everything
  page = watch(await context.newPage());
  await page.goto(url);
  await expect(page.locator('#screen-home')).toBeVisible();
  await page.click('#logout');
  await page.click('#dialog-ok');
  await expect(page.locator('#screen-login')).toBeVisible();
  const after = await storage(control);
  assert.equal(after.login, undefined);
  assert.equal(after.testRevoked, true);
  assert.equal(after['auto-global:42'].enabled, false);
  assert.equal(after['wipe-job:42'], undefined);
  assert.equal(after['keep:42'], undefined);

  assert.deepEqual(errors, []);
  console.log('PASS: sign-in, immediate switch and chips, kept chats, picker counts/preview/filter/search, review, stop/resume, log, retry, auto-delete and background skip kept chats, persistence, mobile, launcher lookup, sign-out.');
} finally {
  await context?.close();
  await rm(profile, { recursive: true, force: true });
}
