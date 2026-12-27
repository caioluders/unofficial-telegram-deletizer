import { createGlobalStore, globalRuleDue, runGlobalRule } from './global-automation.js';
import { SESSION_LOCK, ruleDue, createAutomationStore } from './automation.js';
import { createLoginStore } from './login-store.js';
import { createWipeStore, runWipe } from './wipe.js';
import { createKeepStore } from './keep.js';

export const ALARM_NAME = 'telegram-own-auto-delete';
// A tick only reads local storage unless something is due, so a one-minute
// alarm is cheap and keeps short timers close to their target.
export const ALARM_PERIOD_MINUTES = 1;
const BUDGET_MS = 90 * 1000, HARD_LIMIT_MS = 120 * 1000;

export function installBackground({ createClient, createAdapter, runDueRules, chromeAPI = chrome, locks = navigator.locks,
  store = createAutomationStore(chromeAPI.storage.local, locks), globalStore = createGlobalStore(chromeAPI.storage.local, locks),
  wipeStore = createWipeStore(chromeAPI.storage.local), keepStore = createKeepStore(chromeAPI.storage.local), loginStore = createLoginStore(chromeAPI.storage) }) {
  let running = false, ownsSession = false, activeController;

  async function work(login, controller) {
    const accountId = login.accountId;
    const wipe = await wipeStore.get(accountId);
    const global = await globalStore.get(accountId);
    const wipeDue = wipe?.state === 'running';
    const globalDue = !!global?.enabled && globalRuleDue(global);
    const legacyDue = !global?.enabled && (await store.list(accountId)).some(r => ruleDue(r));
    if (!wipeDue && !globalDue && !legacyDue) return;
    const timer = setTimeout(() => controller.abort(), HARD_LIMIT_MS);
    const deadline = Date.now() + BUDGET_MS;
    let client;
    try {
      client = createClient(login.apiId, login.apiHash, login.session); await client.connect(); controller.signal.throwIfAborted();
      const me = await client.getMe(); controller.signal.throwIfAborted();
      if (me.bot || me.id.toString() !== accountId) throw new Error('Saved account does not match the saved settings.');
      const api = createAdapter(client, me);
      const signal = controller.signal;
      const getKept = () => keepStore.get(accountId);
      // Auto-delete first: it is quick and keeps new messages on schedule.
      if (globalDue) await runGlobalRule(api, accountId, globalStore, { signal, getKept, budgetMs: BUDGET_MS / (wipeDue ? 3 : 1) });
      else if (legacyDue) { await api.listGroups(signal); await runDueRules(api, accountId, store, { signal }); }
      if (wipeDue) await runWipe(api, wipeStore, accountId, { signal, getKept, deadline, listed: globalDue || legacyDue });
      await chromeAPI.storage.local.set({ automationStatus: { at: Date.now(), state: 'checked' } });
    } catch (error) {
      await chromeAPI.storage.local.set({ automationStatus: { at: Date.now(), state: 'waiting', error: error.errorMessage || error.message || 'Background check interrupted' } });
    } finally { clearTimeout(timer); await client?.disconnect().catch(() => {}); }
  }

  async function tick() {
    if (running) return; running = true;
    try {
      await locks.request(SESSION_LOCK, { ifAvailable: true }, async lock => {
        // The workspace tab holds the session: let it do the work instead.
        if (!lock) { await chromeAPI.runtime.sendMessage({ type: 'automation-tick' }).catch(() => {}); return; }
        ownsSession = true;
        const controller = new AbortController(); activeController = controller;
        try {
          const { login } = await loginStore.get('login');
          controller.signal.throwIfAborted();
          if (login?.accountId) await work(login, controller);
        } finally { ownsSession = false; activeController = undefined; }
      });
    } finally { running = false; }
  }

  async function ensureAlarm() {
    const alarm = await chromeAPI.alarms.get(ALARM_NAME);
    if (alarm?.periodInMinutes !== ALARM_PERIOD_MINUTES) await chromeAPI.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_PERIOD_MINUTES });
  }
  const safely = action => action().catch(async error => {
    await chromeAPI.storage.local.set({ automationStatus: { at: Date.now(), state: 'waiting', error: error.message || 'Scheduler failed' } }).catch(() => {});
  });
  const wake = () => safely(async () => { await ensureAlarm(); await tick(); });
  chromeAPI.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM_NAME) safely(tick); });
  chromeAPI.runtime.onInstalled.addListener(wake);
  chromeAPI.runtime.onStartup.addListener(wake);
  chromeAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chromeAPI.runtime.id) return;
    if (message?.type === 'automation-yield') {
      if (ownsSession) activeController?.abort();
      sendResponse({ yielded: ownsSession }); return;
    }
    if (message?.type === 'automation-wake') wake();
  });
  safely(ensureAlarm);
  return { tick, ensureAlarm };
}
