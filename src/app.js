// Workspace page: sign-in, Auto-delete and Delete everything.
// All Telegram work goes through the adapter (telegram.js) and the engines in
// global-automation.js and wipe.js; this file only wires them to the page.
import { createGlobalStore, globalRuleDue, runGlobalRule, GLOBAL_PREFIX } from './global-automation.js';
import { createAutomationStore, parseRetention, formatRetention, retentionParts, runDueRules, ruleDue, AUTOMATION_PREFIX, SESSION_LOCK } from './automation.js';
import { createWipeStore, createWipeJob, runWipe, summarize, isTransient, countMine, previewMine, WIPE_PREFIX } from './wipe.js';
import { createKeepStore, KEEP_PREFIX } from './keep.js';
import { createLoginStore } from './login-store.js';
import { sleep } from './util.js';

const PRESETS = [[3600, '1 hour'], [86400, '1 day'], [604800, '1 week'], [2592000, '30 days']];
const DEFAULT_RETENTION = 86400;
const AUTO_BUDGET_MS = 90 * 1000, AUTO_LIMIT_MS = 120 * 1000;
const WIPE_SLICE_MS = 5 * 60 * 1000, RETRY_MS = 30 * 1000;
const TAG_LABELS = { media: 'Photo or video', files: 'File', audio: 'Voice or music', stickers: 'Sticker', polls: 'Poll', locations: 'Location', contacts: 'Contact', links: 'Link' };
// Friendly names for the presets ("1 day", not "24 hours").
const timerName = seconds => PRESETS.find(([s]) => s === seconds)?.[1] ?? formatRetention(seconds);
const num = n => n.toLocaleString();
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(child => child != null));
  return node;
};

export function boot({ createClient, createAdapter, revokeSession, renderQR, store = createLoginStore(),
  automationStore = createAutomationStore(), globalStore = createGlobalStore(), wipeStore = createWipeStore(),
  keepStore = createKeepStore(), automationNow = Date.now }) {
  const $ = id => document.getElementById(id);
  let client, api, me, passwordReply;
  let busy = 'startup', controller, current;
  let rule = null, legacy = [], job = null, kept = {}, preparing = false;
  let chatList = null;                 // last chat listing, newest first
  const counts = new Map();            // chatId -> { count, inexact, lowerBound } | 'error'
  const accountId = () => me?.id.toString();

  // ---------- helpers ----------
  function show(name) {
    for (const screen of document.querySelectorAll('.screen')) screen.hidden = screen.id !== `screen-${name}`;
    $('account-area').hidden = name !== 'home';
  }
  function view(name) {
    for (const id of ['main', 'picker', 'review']) $(`view-${id}`).hidden = id !== name;
    window.scrollTo(0, 0);
  }
  let toastTimer;
  function toast(message, error = false) {
    clearTimeout(toastTimer);
    $('toast').textContent = message;
    $('toast').classList.toggle('error', error);
    $('toast').hidden = !message;
    if (message) toastTimer = setTimeout(() => { $('toast').hidden = true; }, error ? 8000 : 4000);
  }
  function errorText(error) {
    if (error?.name === 'AbortError' || error?.message === 'AUTH_USER_CANCEL') return 'Stopped.';
    const code = error?.errorMessage;
    if (code === 'API_ID_INVALID') return 'Telegram didn’t accept that API ID or hash.';
    if (code === 'AUTH_KEY_UNREGISTERED' || code === 'SESSION_REVOKED') return 'Your session ended. Sign out and connect again.';
    if (code?.startsWith('FLOOD_WAIT')) return 'Telegram asked us to slow down. Try again later.';
    return code || error?.message || 'Something went wrong.';
  }
  function ago(ms) {
    const minutes = Math.round((automationNow() - ms) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`;
    return new Date(ms).toLocaleDateString();
  }
  function showWait(text) { $('wipe-wait').hidden = !text; $('wipe-wait').textContent = text || ''; }
  function onRateWait(state) {
    if (busy !== 'wipe') return;
    const s = state?.seconds ?? 0;
    showWait(state ? `Telegram asked us to slow down · continuing in ${s >= 60 ? `${Math.floor(s / 60)}m ` : ''}${s % 60}s` : '');
  }
  function avatar(chat) {
    let hash = 0;
    for (const ch of chat.id) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
    const node = el('span', { className: 'avatar', textContent: ([...chat.title.trim()][0] || '?').toUpperCase() });
    node.style.setProperty('--h', String(hash));
    node.setAttribute('aria-hidden', 'true');
    return node;
  }
  const kindLabel = chat => chat.kind === 'private' ? 'Person' : 'Group';
  function countText(id) {
    const c = counts.get(id);
    if (c === 'error') return 'Couldn’t count';
    if (!c) return null;
    if (!c.count) return 'No messages';
    return `${c.lowerBound ? '≥' : c.inexact ? '~' : ''}${plural(c.count, 'message')}`;
  }

  // Duration chips: presets plus Custom. `onPick` runs on every choice.
  function chipGroup(container, onPick = () => {}) {
    let value = DEFAULT_RETENTION, customOpen = false, disabled = false;
    const amount = el('input', { type: 'number', min: 1, max: 525600, value: 2, inputMode: 'numeric' });
    amount.setAttribute('aria-label', 'Amount');
    const unit = el('select', {}, ...['minutes', 'hours', 'days', 'weeks'].map(u => el('option', { value: u, textContent: u })));
    unit.value = 'days'; unit.setAttribute('aria-label', 'Unit');
    const set = el('button', { type: 'button', className: 'primary', textContent: 'Set' });
    const row = el('div', { className: 'custom-row' }, amount, unit, set);
    const isPreset = seconds => PRESETS.some(([s]) => s === seconds);
    const chip = (label, checked, action) => {
      const button = el('button', { type: 'button', className: 'chip', textContent: label, disabled });
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', String(checked));
      button.addEventListener('click', action);
      return button;
    };
    function render() {
      row.hidden = !customOpen;
      container.replaceChildren(
        ...PRESETS.map(([s, label]) => chip(label, !customOpen && value === s, () => pick(s))),
        chip(isPreset(value) ? 'Custom' : timerName(value), customOpen || !isPreset(value), () => {
          customOpen = !customOpen;
          if (customOpen && !isPreset(value)) { const p = retentionParts(value); amount.value = p.value; unit.value = p.unit; }
          render();
          if (customOpen) amount.focus();
        }),
        row);
    }
    function pick(seconds) { value = seconds; customOpen = false; render(); onPick(seconds); }
    set.addEventListener('click', () => {
      try { pick(parseRetention(amount.value.trim(), unit.value)); }
      catch (error) { toast(error.message, true); }
    });
    amount.addEventListener('keydown', event => { if (event.key === 'Enter') set.click(); });
    render();
    return {
      get value() { return value; },
      set(seconds) { if (!customOpen) { value = seconds; render(); } },
      disable(flag) { if (flag !== disabled) { disabled = flag; render(); } },
    };
  }

  function ask({ title, body, ok }) {
    const dialog = $('dialog');
    $('dialog-title').textContent = title;
    $('dialog-body').textContent = body;
    $('dialog-ok').textContent = ok;
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true }));
  }

  // One piece of Telegram work at a time in this tab.
  function begin(kind, work) {
    const own = new AbortController();
    busy = kind; controller = own;
    const promise = (async () => {
      try { return await work(own.signal, own); }
      finally { if (controller === own) { busy = ''; controller = undefined; } render(); }
    })();
    current = promise;
    render();
    return promise;
  }
  async function interrupt() {
    controller?.abort();
    await current?.catch(() => {});
  }

  // ---------- state ----------
  async function refresh() {
    const id = accountId();
    if (!id) return;
    [rule, legacy, job, kept] = await Promise.all([
      globalStore.get(id),
      automationStore.list(id).then(rules => rules.filter(r => r.enabled)),
      wipeStore.get(id),
      keepStore.get(id),
    ]);
    render();
  }
  let refreshQueued = false;
  function queueRefresh() {
    if (refreshQueued) return;
    refreshQueued = true;
    setTimeout(() => { refreshQueued = false; refresh().catch(error => toast(errorText(error), true)); }, 150);
  }

  // ---------- auto-delete card ----------
  let savingNow = false;
  async function saving(action, done) {
    if (savingNow) return;
    savingNow = true; render();
    try { await action(); if (done) toast(done); }
    catch (error) { toast(errorText(error), true); }
    finally { savingNow = false; await refresh(); }
  }
  async function ensureAuto(retention) {
    const id = accountId();
    const existing = await globalStore.get(id);
    if (!existing?.enabled) await globalStore.enable(id, retention, automationNow());
    else if (existing.retention !== retention) await globalStore.configure(existing, retention, { now: automationNow() });
  }
  async function disableAllAuto() {
    const id = accountId();
    await globalStore.disable(id);
    for (const r of await automationStore.list(id)) if (r.enabled) await automationStore.disable(id, r.group.id);
  }
  const autoChips = chipGroup($('auto-chips'), seconds => {
    if (rule?.enabled && seconds !== rule.retention) saving(() => ensureAuto(seconds), `Saved · new messages last ${timerName(seconds)}`);
  });
  let autoSynced = null;

  function renderAuto() {
    const on = !!rule?.enabled;
    $('auto-switch').setAttribute('aria-checked', String(on));
    const sync = `${rule?.revision}:${on}`;
    if (on && sync !== autoSynced) autoChips.set(rule.retention);
    autoSynced = sync;
    const keptCount = Object.keys(kept).length;
    $('auto-chats-text').textContent = keptCount ? `All chats except ${plural(keptCount, 'kept chat')}` : 'All chats';
    let status = '';
    if (on) {
      status = rule.currentChat ? 'Checking now' : rule.lastCheckAt ? `Checked ${ago(rule.lastCheckAt)}` : 'Active';
      if (rule.acceptedTotal) status += ` · ${num(rule.acceptedTotal)} deleted`;
    }
    $('auto-status').textContent = status;
    const blocked = on ? Object.values(rule.blocked || {}) : [];
    $('auto-problems').hidden = !blocked.length;
    $('auto-problems-text').textContent = `Skipping ${plural(blocked.length, 'chat')} with errors.`;
    $('auto-problems').title = blocked.join('\n');
    $('legacy-note').hidden = on || !legacy.length;
    $('legacy-text').textContent = `Old per-chat rules are on in ${plural(legacy.length, 'chat')}.`;
  }

  $('auto-switch').addEventListener('click', () => {
    if (rule?.enabled) {
      saving(async () => { if (busy === 'auto') await interrupt(); await disableAllAuto(); }, 'Auto-delete off');
    } else {
      const seconds = autoChips.value;
      saving(() => ensureAuto(seconds), `Auto-delete on · messages you send now are deleted after ${timerName(seconds)}`);
    }
  });
  $('auto-chats').addEventListener('click', () => openPicker('keep'));
  $('legacy-off').addEventListener('click', () => saving(disableAllAuto, 'Old rules turned off'));
  $('auto-retry').addEventListener('click', () => saving(() => globalStore.configure(rule, rule.retention, { retry: true, now: automationNow() }), 'Those chats will be retried'));

  // ---------- wipe card (progress + log) ----------
  function logRow(chat, active) {
    const expected = Number.isSafeInteger(chat.expected) ? chat.expected : null;
    let icon = '·', text = expected ? `${num(expected)} to delete` : 'Waiting', cls = chat.status;
    if (active) { icon = '…'; cls = 'active'; text = `Deleting · ${num(chat.deleted)}${expected ? ` of ${num(expected)}` : ''}`; }
    else if (chat.status === 'done') { icon = '✓'; text = chat.deleted ? `${num(chat.deleted)} deleted` : 'Nothing to delete'; }
    else if (chat.status === 'failed') { icon = '!'; text = chat.error || 'Failed'; }
    else if (chat.status === 'skipped') { icon = '–'; text = 'Kept'; }
    const li = el('li', { className: cls }, el('span', { className: 'st', textContent: icon }), el('span', { className: 'name', textContent: chat.title }), el('span', { className: 'num', textContent: text }));
    li.querySelector('.st').setAttribute('aria-hidden', 'true');
    if (chat.status === 'failed') li.title = chat.error || '';
    return li;
  }
  function renderWipe() {
    const state = preparing ? 'running' : job?.state;
    $('wipe-idle').hidden = !!state;
    $('wipe-job').hidden = !state;
    if (!state) return;
    const s = job ? summarize(job) : { total: 0, done: 0, failed: 0, pending: 0, skipped: 0, deleted: 0 };
    const finished = s.total - s.pending;
    $('wipe-title').textContent = { running: 'Deleting…', stopped: 'Paused', done: 'Done' }[state];
    $('wipe-sub').textContent = !job ? 'Starting…'
      : state === 'done' ? `${plural(s.deleted, 'message')} deleted in ${plural(s.done, 'chat')}`
        : `${num(finished)} of ${plural(s.total, 'chat')} · ${num(s.deleted)} deleted`;
    $('wipe-badge').className = state === 'done' ? 'done' : state === 'running' ? 'running' : '';
    $('wipe-bar').hidden = state === 'done';
    $('wipe-bar-fill').style.width = `${s.total ? Math.round(finished * 100 / s.total) : 0}%`;
    $('wipe-bar').setAttribute('aria-valuemax', String(s.total));
    $('wipe-bar').setAttribute('aria-valuenow', String(finished));
    if (state !== 'running') showWait('');
    // Log order: the chat in progress, then the most recent results, then the queue.
    const chats = job?.chats || [];
    const active = chats.find(c => c.id === job.currentChat && c.status === 'pending');
    const recent = [...(job?.log || [])].reverse().map(entry => chats.find(c => c.id === entry.id)).filter((c, i, all) => c && c.status !== 'pending' && all.indexOf(c) === i);
    const rest = chats.filter(c => c !== active && !recent.includes(c));
    $('wipe-log').replaceChildren(...[active, ...recent, ...rest].filter(Boolean).map(c => logRow(c, c === active)));
    const keptChats = job?.kept || [];
    $('wipe-kept').hidden = !keptChats.length;
    $('wipe-kept-summary').textContent = `Keeping ${plural(keptChats.length, 'chat')}`;
    $('wipe-kept-list').replaceChildren(...keptChats.map(c => el('li', {}, el('span', { className: 'name', textContent: c.title }))));
    $('wipe-stop').hidden = state !== 'running';
    $('wipe-resume').hidden = $('wipe-cancel').hidden = state !== 'stopped';
    $('wipe-retry').hidden = state !== 'done' || !s.failed;
    $('wipe-dismiss').hidden = state !== 'done';
  }

  function render() {
    if (!me) return;
    renderAuto();
    renderWipe();
    const blocked = savingNow || ['startup', 'logout', 'login'].includes(busy);
    for (const id of ['auto-switch', 'auto-chats', 'auto-retry', 'legacy-off', 'wipe-start', 'wipe-resume', 'wipe-cancel', 'wipe-retry', 'wipe-dismiss', 'logout']) $(id).disabled = blocked;
    autoChips.disable(blocked);
    if (!$('view-picker').hidden) renderPickerSummary();
    if (!$('view-review').hidden) renderReview();
  }

  // ---------- chat picker ----------
  // Checked = will be cleaned. Unchecked chats become Kept chats, which both
  // Delete everything and Auto-delete skip.
  const picker = { mode: 'wipe', selected: new Set(), filter: 'all', query: '', open: new Set(), previews: new Map(), rows: new Map() };

  async function listChats(signal) {
    const groups = await api.listGroups(signal);
    const people = api.getPrivateChats();
    return [...groups, ...people].map(c => ({ id: c.id, title: c.title, kind: c.kind, lastMessageAt: c.lastMessageAt || 0 }))
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  }
  function shownChats() {
    const q = picker.query.trim().toLowerCase();
    return (chatList || []).filter(c => (picker.filter === 'all' || (picker.filter === 'people') === (c.kind === 'private')) &&
      (!q || c.title.toLowerCase().includes(q)));
  }
  function rowSub(chat) {
    const counted = countText(chat.id);
    return [kindLabel(chat), counted ?? (picker.mode === 'wipe' ? 'Counting…' : null)].filter(Boolean).join(' · ');
  }
  function renderRow(chat) {
    const checked = picker.selected.has(chat.id);
    const box = el('input', { type: 'checkbox', className: 'row-check', checked });
    box.setAttribute('aria-label', chat.title);
    const sub = el('span', { className: 'row-sub', textContent: rowSub(chat) });
    const c = counts.get(chat.id);
    const peek = picker.mode === 'wipe' && c && c !== 'error' && c.count > 0
      ? el('button', { type: 'button', className: 'peek', textContent: picker.open.has(chat.id) ? 'Hide' : 'Preview' }) : null;
    peek?.setAttribute('aria-expanded', String(picker.open.has(chat.id)));
    const row = el('div', { className: `row${checked ? '' : ' is-kept'}` }, box, avatar(chat),
      el('span', { className: 'row-main' }, el('span', { className: 'row-title', textContent: chat.title }), sub),
      checked ? null : el('span', { className: 'tag', textContent: 'Kept' }), peek);
    row.addEventListener('click', event => {
      if (event.target === box) return;
      if (peek && peek.contains(event.target)) { togglePreview(chat); return; }
      box.click();
    });
    box.addEventListener('change', () => {
      if (box.checked) picker.selected.add(chat.id); else picker.selected.delete(chat.id);
      updateRow(chat); renderPickerSummary();
    });
    const li = el('li', {}, row);
    if (picker.open.has(chat.id)) li.append(renderPreview(chat));
    picker.rows.set(chat.id, li);
    return li;
  }
  function updateRow(chat) {
    const li = picker.rows.get(chat.id);
    if (li?.isConnected) li.replaceWith(renderRow(chat));
  }
  function renderPreview(chat) {
    const items = picker.previews.get(chat.id);
    const list = el('ul', { className: 'preview' });
    list.setAttribute('aria-label', `Your latest messages in ${chat.title}`);
    if (!items) list.append(el('li', { className: 'more', textContent: 'Loading…' }));
    else if (items === 'error') list.append(el('li', { className: 'more', textContent: 'Couldn’t load a preview.' }));
    else {
      for (const m of items) {
        const text = m.text || m.tags.map(t => TAG_LABELS[t]).filter(Boolean).join(', ') || 'Message';
        list.append(el('li', {}, el('time', { textContent: new Date(m.date * 1000).toLocaleDateString() }), text));
      }
      const total = counts.get(chat.id)?.count || 0;
      if (total > items.length) list.append(el('li', { className: 'more', textContent: `and ${num(total - items.length)} more` }));
    }
    return list;
  }
  async function togglePreview(chat) {
    if (picker.open.has(chat.id)) { picker.open.delete(chat.id); updateRow(chat); return; }
    picker.open.add(chat.id); updateRow(chat);
    if (picker.previews.has(chat.id) && picker.previews.get(chat.id) !== 'error') return;
    try { picker.previews.set(chat.id, await previewMine(api, chat.id, accountId())); }
    catch { picker.previews.set(chat.id, 'error'); }
    updateRow(chat);
  }
  function renderPickerList() {
    const shown = shownChats();
    picker.rows.clear();
    $('picker-list').replaceChildren(...shown.map(renderRow));
    $('picker-empty').hidden = !chatList || shown.length > 0;
    $('picker-count').textContent = chatList ? plural(shown.length, 'chat') : 'Loading chats…';
    renderPickerSummary();
  }
  function selectionTotals() {
    let messages = 0, uncounted = 0;
    for (const id of picker.selected) {
      const c = counts.get(id);
      if (c && c !== 'error') messages += c.count; else uncounted++;
    }
    return { chats: picker.selected.size, messages, uncounted };
  }
  function renderPickerSummary() {
    if (picker.mode === 'keep') {
      const keptCount = (chatList || []).length - picker.selected.size;
      $('picker-summary').textContent = keptCount ? `${plural(keptCount, 'chat')} kept` : 'No chats kept';
      $('picker-next').textContent = 'Save';
      $('picker-next').disabled = !chatList || savingNow;
      return;
    }
    const t = selectionTotals();
    $('picker-summary').textContent = `${plural(t.chats, 'chat')} · ${num(t.messages)}${t.uncounted ? '+' : ''} messages`;
    $('picker-next').textContent = 'Review';
    $('picker-next').disabled = !t.chats;
  }

  async function countAll(signal) {
    const order = [...chatList].sort((a, b) => Number(picker.selected.has(b.id)) - Number(picker.selected.has(a.id)));
    for (const chat of order) {
      if (signal.aborted) return;
      if (counts.has(chat.id) && counts.get(chat.id) !== 'error') continue;
      try { counts.set(chat.id, await countMine(api, chat.id, accountId(), signal)); }
      catch (error) { if (signal.aborted || error.name === 'AbortError') return; counts.set(chat.id, 'error'); }
      updateRow(chat);
      if (!$('view-picker').hidden) renderPickerSummary();
      if (!$('view-review').hidden) renderReview();
    }
  }

  async function openPicker(mode) {
    if (busy === 'auto' || busy === 'count') await interrupt();
    picker.mode = mode; picker.query = ''; picker.filter = 'all'; picker.open.clear();
    $('picker-search').value = '';
    for (const tab of document.querySelectorAll('[data-filter]')) tab.setAttribute('aria-selected', String(tab.dataset.filter === 'all'));
    $('picker-title').textContent = mode === 'wipe' ? 'Choose chats to clean' : 'Auto-delete chats';
    $('picker-hint').textContent = mode === 'wipe' ? 'Counts are your messages · unchecked chats are kept' : 'Unchecked chats are kept and never touched';
    const select = () => { picker.selected = new Set((chatList || []).filter(c => !kept[c.id]).map(c => c.id)); };
    select();
    view('picker');
    renderPickerList();
    const needsList = !chatList;
    if (busy === 'wipe') {
      // Never re-list while a deletion runs; use what this tab already knows.
      if (needsList) { chatList = [...job.chats, ...job.kept].map(c => ({ ...c, lastMessageAt: 0 })); select(); renderPickerList(); }
      return;
    }
    if (!needsList && mode === 'keep') return;
    begin('count', async signal => {
      try {
        if (needsList) { chatList = await listChats(signal); select(); renderPickerList(); }
        if (mode === 'wipe') await countAll(signal);
      } catch (error) {
        if (!signal.aborted) { toast(errorText(error), true); if (!chatList) view('main'); }
      }
    });
  }
  function leavePicker() {
    if (busy === 'count') controller?.abort();
    view('main');
  }
  $('picker-back').addEventListener('click', leavePicker);
  $('picker-search').addEventListener('input', () => { picker.query = $('picker-search').value; renderPickerList(); });
  for (const tab of document.querySelectorAll('[data-filter]')) tab.addEventListener('click', () => {
    picker.filter = tab.dataset.filter;
    for (const other of document.querySelectorAll('[data-filter]')) other.setAttribute('aria-selected', String(other === tab));
    renderPickerList();
  });
  $('picker-all').addEventListener('click', () => { for (const c of shownChats()) picker.selected.add(c.id); renderPickerList(); });
  $('picker-none').addEventListener('click', () => { for (const c of shownChats()) picker.selected.delete(c.id); renderPickerList(); });
  function keptFromSelection() {
    // Chats not in this listing (e.g. ones you left) stay kept as before.
    const listed = new Set(chatList.map(c => c.id));
    const next = Object.fromEntries(Object.entries(kept).filter(([id]) => !listed.has(id)));
    for (const c of chatList) if (!picker.selected.has(c.id)) next[c.id] = c.title;
    return next;
  }
  $('picker-next').addEventListener('click', () => {
    if (picker.mode === 'keep') {
      const next = keptFromSelection();
      saving(() => keepStore.set(accountId(), next), Object.keys(next).length ? `Saved · ${plural(Object.keys(next).length, 'chat')} kept` : 'Saved · auto-delete covers all chats')
        .then(() => leavePicker());
      return;
    }
    $('review-confirm').value = '';
    reviewChips.set(rule?.enabled ? rule.retention : autoChips.value);
    view('review');
    renderReview();
  });

  // ---------- review ----------
  const reviewChips = chipGroup($('review-chips'));
  function renderReview() {
    const chosen = chatList.filter(c => picker.selected.has(c.id));
    const keptChats = chatList.filter(c => !picker.selected.has(c.id));
    const t = selectionTotals();
    const amount = `${num(t.messages)}${t.uncounted ? '+' : ''}`;
    $('review-total').textContent = `${amount} messages`;
    $('review-scope').textContent = `Yours, in ${plural(chosen.length, 'chat')}${t.uncounted ? ` · still counting ${num(t.uncounted)}` : ''}`;
    const sorted = [...chosen].sort((a, b) => ((counts.get(b.id)?.count) || 0) - ((counts.get(a.id)?.count) || 0));
    $('review-list').replaceChildren(...sorted.map(c => el('li', {}, avatar(c), el('span', { className: 'name', textContent: c.title }),
      el('span', { className: 'num', textContent: countText(c.id) ?? 'Counting…' }))));
    $('review-kept').hidden = !keptChats.length;
    $('review-kept-summary').textContent = `Keeping ${plural(keptChats.length, 'chat')}`;
    $('review-kept-list').replaceChildren(...keptChats.map(c => el('li', {}, el('span', { className: 'name', textContent: c.title }))));
    $('review-go').textContent = `Delete ${amount} messages`;
    $('review-go').disabled = !chosen.length || savingNow || $('review-confirm').value.trim().toUpperCase() !== 'DELETE';
  }
  $('review-confirm').addEventListener('input', renderReview);
  $('review-back').addEventListener('click', () => view('picker'));
  $('review-go').addEventListener('click', async () => {
    const id = accountId();
    const retention = reviewChips.value;
    const chosen = chatList.filter(c => picker.selected.has(c.id));
    const nextKept = keptFromSelection();
    const keptChats = chatList.filter(c => !picker.selected.has(c.id));
    await interrupt();
    if (busy) return;
    view('main');
    preparing = true;
    let created = false;
    try {
      await begin('wipe', async () => {
        await keepStore.set(id, nextKept);
        // Auto-delete starts now, so nothing sent during or after the
        // deletion is left behind.
        await ensureAuto(retention);
        const fresh = createWipeJob(id, retention, chosen, { kept: keptChats });
        fresh.chats = fresh.chats.map(c => ({ ...c, ...(counts.get(c.id)?.count != null ? { expected: counts.get(c.id).count } : {}) }));
        await wipeStore.save(fresh);
      });
      created = true;
    } catch (error) {
      toast(errorText(error), true);
    } finally { preparing = false; }
    counts.clear(); picker.previews.clear();
    // Start straight away, before a background tick can claim the tab.
    if (created) runWipeLoop({ listed: true }); else await refresh();
  });

  // ---------- auto-delete runs ----------
  const getKept = () => keepStore.get(accountId());
  async function runAutomatic() {
    if (busy || !api) return;
    const id = accountId();
    const global = await globalStore.get(id);
    const due = global?.enabled ? globalRuleDue(global, automationNow())
      : (await automationStore.list(id)).some(r => ruleDue(r, automationNow()));
    if (!due || busy) return;
    return begin('auto', async (signal, own) => {
      const timer = setTimeout(() => own.abort(), AUTO_LIMIT_MS);
      try {
        if (global?.enabled) await runGlobalRule(api, id, globalStore, { signal, getKept, now: automationNow, budgetMs: AUTO_BUDGET_MS });
        else { await api.listGroups(signal); await runDueRules(api, id, automationStore, { signal, now: automationNow }); }
      } catch { /* The rule records its own error and retry time. */ }
      finally { clearTimeout(timer); await refresh(); }
    });
  }

  // ---------- delete everything runs ----------
  function runWipeLoop({ listed = false } = {}) {
    if (busy) return;
    return begin('wipe', async signal => {
      const id = accountId();
      while (!signal.aborted) {
        try {
          // Keep auto-delete on schedule during a long deletion.
          const global = await globalStore.get(id);
          if (global?.enabled && globalRuleDue(global, automationNow())) {
            await runGlobalRule(api, id, globalStore, { signal, getKept, now: automationNow, budgetMs: 30 * 1000 });
            listed = true;
          }
          const result = await runWipe(api, wipeStore, id, {
            signal, listed, getKept, deadline: Date.now() + WIPE_SLICE_MS,
            onProgress: latest => { job = latest; renderWipe(); },
          });
          listed = true;
          job = result;
          if (result?.state !== 'running') break;
        } catch (error) {
          if (signal.aborted || error.name === 'AbortError') break;
          if (!isTransient(error)) {
            await wipeStore.setState(id, 'stopped');
            toast(`Paused: ${errorText(error)}`, true);
            break;
          }
          showWait(`Connection problem · retrying in ${RETRY_MS / 1000}s`);
          await sleep(RETRY_MS, signal).catch(() => {});
          showWait('');
          listed = false;
        }
      }
      await refresh();
      if (job?.state === 'done') toast(`Done · ${plural(summarize(job).deleted, 'message')} deleted`);
    });
  }
  $('wipe-start').addEventListener('click', () => openPicker('wipe'));
  $('wipe-stop').addEventListener('click', async () => {
    if (job?.state === 'running') await wipeStore.setState(accountId(), 'stopped');
    await interrupt();
    await refresh();
  });
  async function restartWipe(change) {
    await change();
    await refresh();
    if (busy === 'auto' || busy === 'count') await interrupt();
    runWipeLoop();
  }
  $('wipe-resume').addEventListener('click', () => restartWipe(() => wipeStore.setState(accountId(), 'running')));
  $('wipe-retry').addEventListener('click', () => restartWipe(() => wipeStore.retryFailed(accountId())));
  $('wipe-cancel').addEventListener('click', async () => { await wipeStore.clear(accountId()); await refresh(); });
  $('wipe-dismiss').addEventListener('click', async () => { await wipeStore.clear(accountId()); await refresh(); });

  // Background ticks arrive here while this tab holds the session.
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== chrome.runtime.id || message?.type !== 'automation-tick' || busy || !api) return;
    if (job?.state === 'running') runWipeLoop();
    else runAutomatic().catch(error => toast(errorText(error), true));
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && Object.keys(changes).some(key => [AUTOMATION_PREFIX, GLOBAL_PREFIX, WIPE_PREFIX, KEEP_PREFIX].some(prefix => key.startsWith(prefix)))) queueRefresh();
  });

  // ---------- sign in / out ----------
  async function enterWorkspace(credentials) {
    me = await client.getMe();
    if (me.bot) throw new Error('Please sign in with a personal account, not a bot.');
    await store.set({ login: { ...credentials, session: client.session.save(), accountId: me.id.toString() } });
    api = createAdapter(client, me, onRateWait);
    $('account-name').textContent = [me.firstName, me.lastName].filter(Boolean).join(' ') || me.username || `ID ${me.id}`;
    $('api-hash').value = '';
    $('password').value = '';
    show('home'); view('main');
    busy = '';
    await refresh();
    if (job?.state === 'running') runWipeLoop();
    else runAutomatic().catch(error => toast(errorText(error), true));
  }

  function askPassword(signal) {
    loginStep('password');
    $('password').value = '';
    $('password').focus();
    return new Promise((resolve, reject) => {
      const abort = () => {
        passwordReply = undefined;
        $('password').value = '';
        reject(new DOMException('Stopped', 'AbortError'));
      };
      if (signal.aborted) { abort(); return; }
      signal.addEventListener('abort', abort, { once: true });
      passwordReply = value => { signal.removeEventListener('abort', abort); passwordReply = undefined; resolve(value); };
    });
  }
  $('password-form').addEventListener('submit', event => {
    event.preventDefault();
    const value = $('password').value;
    $('password').value = '';
    passwordReply?.(value);
  });
  function loginStep(step) {
    $('login-form').hidden = step !== 'form';
    $('qr-step').hidden = step !== 'qr';
    $('password-form').hidden = step !== 'password';
  }
  $('login-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const apiId = Number($('api-id').value.trim());
    const apiHash = $('api-hash').value.trim();
    if (!Number.isSafeInteger(apiId) || apiId <= 0 || apiId > 2147483647 || !/^[a-f\d]{32}$/i.test(apiHash)) {
      toast('API ID is a number; API hash is 32 letters and digits.', true); return;
    }
    busy = 'login';
    const loginController = new AbortController();
    controller = loginController;
    const signal = loginController.signal;
    $('connect').disabled = true;
    $('connect').textContent = 'Connecting…';
    try {
      client = createClient(apiId, apiHash);
      await client.connect();
      signal.throwIfAborted();
      await client.signInUserWithQrCode({ apiId, apiHash }, {
        abortSignal: signal,
        qrCode: async ({ token }) => {
          signal.throwIfAborted();
          const encoded = token.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
          await renderQR($('qr'), `tg://login?token=${encoded}`);
          loginStep('qr');
        },
        password: () => askPassword(signal),
        onError: error => {
          if (error.errorMessage === 'PASSWORD_HASH_INVALID') { toast('Wrong password. Try again.', true); return false; }
          throw error;
        },
      });
      signal.throwIfAborted();
      await enterWorkspace({ apiId, apiHash });
    } catch (error) {
      if (!me) {
        if (error.name !== 'AbortError') toast(errorText(error), true);
        await client?.disconnect().catch(() => {});
        loginStep('form');
        busy = '';
      }
    } finally {
      $('password').value = '';
      $('connect').disabled = false;
      $('connect').textContent = 'Continue';
      if (busy === 'login') busy = '';
      if (controller === loginController) controller = undefined;
    }
  });
  $('cancel-login').addEventListener('click', () => controller?.abort());

  $('logout').addEventListener('click', async () => {
    if (busy === 'logout' || savingNow) return;
    const ok = await ask({ title: 'Sign out?', body: 'Auto-delete turns off and any deletion stops.', ok: 'Sign out' });
    if (!ok) return;
    await interrupt();
    busy = 'logout'; render();
    const forget = async () => {
      const id = accountId();
      await disableAllAuto();
      await wipeStore.clear(id);
      await keepStore.clear(id);
      await store.remove('login');
      location.reload();
    };
    try {
      await revokeSession(client);
      await forget();
    } catch (error) {
      // An already revoked or expired session needs no server-side sign-out.
      if (['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED'].includes(error.errorMessage)) { await forget(); return; }
      toast(`Couldn’t reach Telegram: ${errorText(error)}`, true);
      busy = ''; render();
      if (job?.state === 'running') runWipeLoop();
    }
  });

  $('retry-session').addEventListener('click', () => location.reload());
  $('forget-session').addEventListener('click', async () => { await store.remove('login'); location.reload(); });
  $('busy-reload').addEventListener('click', () => location.reload());

  // ---------- start ----------
  async function initialize() {
    try {
      const { login } = await store.get('login');
      if (!login) { show('login'); loginStep('form'); busy = ''; return; }
      client = createClient(login.apiId, login.apiHash, login.session);
      await client.connect();
      await enterWorkspace({ apiId: login.apiId, apiHash: login.apiHash });
    } catch (error) {
      // Keep the saved session on errors so a retry does not orphan it.
      await client?.disconnect().catch(() => {});
      $('recovery-detail').textContent = `${errorText(error)} Check your connection.`;
      show('recovery');
      busy = '';
    }
  }
  async function holdWorkspace() {
    await initialize();
    // The browser releases the lock when this tab closes, even after a crash.
    await new Promise(() => {});
  }
  navigator.locks.request(SESSION_LOCK, { ifAvailable: true }, async lock => {
    if (lock) return holdWorkspace();
    // The background worker may be mid-check: ask it to hand over.
    const reply = await chrome.runtime.sendMessage({ type: 'automation-yield' }).catch(() => null);
    if (reply?.yielded) return navigator.locks.request(SESSION_LOCK, holdWorkspace);
    show('busy');
  }).catch(error => toast(errorText(error), true));
}
