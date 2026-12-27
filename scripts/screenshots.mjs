// Regenerates the README screenshots in docs/screenshots/ from a demo account
// (test/demo-fixture.js). Usage: npm run screenshots
import { chromium, expect } from '@playwright/test';
import { build } from 'esbuild';
import { cp, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';

const executablePath = process.env.CHROMIUM_PATH || `${process.env.HOME}/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome`;
const dir = '.demo-extension', out = 'docs/screenshots';
await rm(dir, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await cp('public', dir, { recursive: true });
await build({ entryPoints: { app: 'test/demo-fixture.js', background: 'test/background-fixture.js' }, outdir: dir, platform: 'browser', bundle: true, format: 'iife', logLevel: 'warning' });

const profile = await mkdtemp(`${tmpdir()}/telegram-demo-`);
const context = await chromium.launchPersistentContext(profile, {
  executablePath, headless: true, viewport: { width: 680, height: 900 }, deviceScaleFactor: 2,
  args: [`--disable-extensions-except=${resolve(dir)}`, `--load-extension=${resolve(dir)}`, '--no-sandbox'],
});

try {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const url = `chrome-extension://${worker.url().split('/')[2]}/index.html`;
  const page = await context.newPage();
  await page.goto(url);
  await page.evaluate(() => chrome.storage.local.set({ login: { apiId: 1, apiHash: 'a'.repeat(32), accountId: '42', session: 'DEMO_SESSION' } }));

  // Frame the content: no empty viewport height, footer or toasts.
  const tidy = () => page.evaluate(() => {
    document.querySelector('.app').style.minHeight = '0';
    document.querySelector('footer').style.display = 'none';
    document.getElementById('toast').hidden = true;
    document.activeElement?.blur();
  });
  const shot = async name => { await tidy(); await page.waitForTimeout(300); await page.locator('.app').screenshot({ path: `${out}/${name}.png` }); };

  await page.reload();
  await expect(page.locator('#screen-home')).toBeVisible();

  // Auto-delete on, two chats kept.
  await page.click('#auto-switch');
  await expect(page.locator('#auto-switch')).toHaveAttribute('aria-checked', 'true');
  await page.click('#auto-chats');
  for (const name of ['Mom', 'Apartment 4B']) await page.locator('#picker-list li', { hasText: name }).locator('.row-title').click();
  await page.click('#picker-next');
  await expect(page.locator('#view-main')).toBeVisible();
  await shot('home');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot('home-dark');
  await page.emulateMedia({ colorScheme: 'light' });

  // Picker with counts and one preview open.
  await page.click('#wipe-start');
  await expect(page.locator('#picker-summary')).toHaveText(/^6 chats · 5,211 messages$/, { timeout: 15000 });
  await page.locator('#picker-list li', { hasText: 'Sam' }).locator('.peek').click();
  await expect(page.locator('#picker-list li', { hasText: 'Sam' }).locator('.preview li').first()).toContainText('see you');
  // A plain viewport capture keeps the sticky bar at the bottom edge.
  await tidy(); await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/choose.png` });

  // Review.
  await page.click('#picker-next');
  await page.fill('#review-confirm', 'DELETE');
  await shot('review');

  // Progress: a job part-way through, with the live log.
  await page.evaluate(async () => {
    const chat = (id, title, kind, status, deleted, expected) => ({ id, title, kind, status, deleted, expected });
    await chrome.storage.local.set({ 'wipe-job:42': {
      version: 1, accountId: '42', revision: 'demo', state: 'running', retention: 86400, createdAt: Date.now(),
      currentChat: 'channel:302',
      chats: [
        chat('channel:302', 'Design Team', 'supergroup', 'pending', 1240, 2731),
        chat('101', 'Family', 'basic', 'done', 842, 842),
        chat('user:201', 'Sam', 'private', 'done', 1204, 1204),
        chat('channel:301', 'Weekend Hikes', 'supergroup', 'pending', 0, 315),
        chat('user:202', 'Priya', 'private', 'pending', 0, 96),
        chat('user:204', 'Jordan', 'private', 'pending', 0, 23),
      ],
      kept: [{ id: 'user:203', title: 'Mom', kind: 'private' }, { id: 'channel:303', title: 'Apartment 4B', kind: 'supergroup' }],
      log: [{ at: Date.now() - 60000, id: '101', title: 'Family', level: 'ok', text: '842 deleted' }, { at: Date.now() - 30000, id: 'user:201', title: 'Sam', level: 'ok', text: '1204 deleted' }],
    } });
  });
  await page.reload();
  await expect(page.locator('#wipe-log li.active')).toContainText('Design Team');
  await shot('progress');
  console.log(`Saved screenshots to ${out}/`);
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
}
