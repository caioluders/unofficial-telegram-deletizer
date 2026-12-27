// "Delete everything": removes every message sent by the signed-in account in
// the chats the user chose. Other people's messages stay.
//
// Progress is saved after every step, so the job survives tab closes, reloads
// and browser restarts. Either the open workspace tab or the background worker
// (in short bursts) can continue it; the session lock keeps them exclusive.
import { checkpoint } from './util.js';
import { assertPrivateChat, prepareOwnCleanup, executeOwnCleanup, validateSearchPage, countOwnMessages, MAX_MESSAGE_ID } from './targeted.js';
import { validRetention } from './automation.js';

export const WIPE_PREFIX = 'wipe-job:';
const keyFor = accountId => `${WIPE_PREFIX}${accountId}`;
const CHAT_ID = /^(?:user:|channel:)?[1-9]\d*$/;
const KINDS = ['basic', 'supergroup', 'private'];
const STATES = ['running', 'stopped', 'done'];
// skipped: the chat was added to Kept chats after the job started.
const CHAT_STATES = ['pending', 'done', 'failed', 'skipped'];
const MAX_LOG = 200;

// Errors that mean "try again later", not "this chat cannot be cleaned".
export function isTransient(error) {
  if (error?.name === 'AbortError') return true;
  const text = `${error?.errorMessage || ''} ${error?.message || ''}`;
  return /TIMEOUT|NETWORK|CONNECTION|DISCONNECT|OFFLINE|FLOOD|AUTH_KEY|SESSION_|Failed to fetch|WebSocket/i.test(text);
}

const validChat = chat => !!chat && CHAT_ID.test(chat.id) && typeof chat.title === 'string' && KINDS.includes(chat.kind);
export function validJob(job) {
  return !!job && job.version === 1 && /^[1-9]\d*$/.test(job.accountId) &&
    typeof job.revision === 'string' && !!job.revision && STATES.includes(job.state) &&
    validRetention(job.retention) && Number.isSafeInteger(job.createdAt) &&
    Array.isArray(job.chats) && job.chats.length > 0 && job.chats.every(chat => validChat(chat) &&
      CHAT_STATES.includes(chat.status) && Number.isSafeInteger(chat.deleted) && chat.deleted >= 0) &&
    new Set(job.chats.map(chat => chat.id)).size === job.chats.length &&
    Array.isArray(job.kept) && job.kept.every(validChat) &&
    Array.isArray(job.log) && job.log.length <= MAX_LOG;
}

export function summarize(job) {
  const count = status => job.chats.filter(chat => chat.status === status).length;
  return {
    total: job.chats.length, done: count('done'), failed: count('failed'), pending: count('pending'), skipped: count('skipped'),
    deleted: job.chats.reduce((sum, chat) => sum + chat.deleted, 0),
  };
}

export function createWipeStore(storage = chrome.storage.local) {
  async function get(accountId) {
    const job = (await storage.get(keyFor(accountId)))[keyFor(accountId)];
    return validJob(job) && job.accountId === accountId ? job : null;
  }
  async function save(job) {
    if (!validJob(job)) throw new Error('Invalid deletion progress.');
    await storage.set({ [keyFor(job.accountId)]: job });
    return job;
  }
  return {
    get, save,
    async clear(accountId) { await storage.remove(keyFor(accountId)); },
    async setState(accountId, state) {
      const job = await get(accountId);
      return job ? save({ ...job, state }) : null;
    },
    async retryFailed(accountId) {
      const job = await get(accountId);
      if (!job) return null;
      return save({ ...job, state: 'running', chats: job.chats.map(chat => chat.status === 'failed' ? { ...chat, status: 'pending', error: undefined } : chat) });
    },
  };
}

// `chats` is the user's selection, `kept` the chats they chose to keep (shown
// in the progress view). Nothing is read from Telegram here.
export function createWipeJob(accountId, retention, chats, { kept = [], now = Date.now, revision = () => crypto.randomUUID() } = {}) {
  const pick = chat => ({ id: chat.id, title: chat.title, kind: chat.kind });
  const job = {
    version: 1, accountId, revision: revision(), state: 'running', retention, createdAt: now(),
    chats: chats.map(chat => ({ ...pick(chat), status: 'pending', deleted: 0 })),
    kept: kept.map(pick), log: [],
  };
  if (!validJob(job)) throw new Error('Choose at least one chat.');
  return job;
}

// How many messages the user has sent in a chat (one search request).
export async function countMine(api, chatId, accountId, signal) {
  return countOwnMessages(api, chatId, accountId, signal);
}

// The user's latest messages in a chat, for the "what will be deleted" preview.
export async function previewMine(api, chatId, accountId, signal, limit = 5) {
  const result = await api.searchMessages(chatId, { mine: true, limit }, signal);
  checkpoint(signal);
  return validateSearchPage(result.messages, chatId, MAX_MESSAGE_ID - 1, accountId, { skipNonMessages: true })
    .map(m => ({ id: m.id, date: m.date, text: m.text || '', tags: m.tags || [] }));
}

async function wipePrivateChat(api, chat, accountId, { signal, onDeleted }) {
  const current = await api.getPrivateChat(chat.id, signal);
  assertPrivateChat(current);
  if (current.id !== chat.id || current.accountId !== accountId) throw new Error('The private chat or account changed.');
  let offset = 0;
  for (;;) {
    checkpoint(signal);
    const result = await api.searchMessages(chat.id, { mine: true, offsetId: offset, limit: 100 }, signal);
    checkpoint(signal);
    const mine = validateSearchPage(result.messages, chat.id, offset ? offset - 1 : MAX_MESSAGE_ID - 1, accountId, { skipNonMessages: true });
    if (!result.messages.length) return;
    offset = Math.min(...result.messages.map(m => m.id));
    if (mine.length) {
      await api.deleteMessages(chat.id, mine.map(m => m.id), true, signal);
      await onDeleted(mine.length);
    }
    if (offset === 1) return;
  }
}

async function wipeGroup(api, chat, accountId, { signal, onDeleted }) {
  const plan = await prepareOwnCleanup(api, chat.id, { signal, preferBulk: true });
  if (plan.group.id !== chat.id || plan.group.accountId !== accountId) throw new Error('The group or account changed.');
  if (!plan.maxId) return;
  // executeOwnCleanup reports progress synchronously; serialize the saves.
  let reported = 0, writes = Promise.resolve(), failure;
  const result = await executeOwnCleanup(api, plan, {
    signal, onProgress: progress => {
      if (progress.accepted == null || progress.accepted <= reported) return;
      const added = progress.accepted - reported; reported = progress.accepted;
      writes = writes.then(() => onDeleted(added)).catch(error => { failure ??= error; });
    },
  });
  await writes;
  if (failure) throw failure;
  // Bulk deletion does not report a message count; use the review's count.
  if (result.mode === 'bulk') await onDeleted(plan.count);
}

// Works through pending chats in order. Returns when the job is finished, or
// when `deadline` (a Date.now() timestamp) passes between two chats. Stop and
// network problems leave the current chat pending so it is retried later.
// Chat access hashes live only in the adapter's memory, so a fresh adapter
// must list chats first; pass listed=true if this adapter just did.
export async function runWipe(api, store, accountId, { signal, deadline = Infinity, listed = false, getKept = async () => ({}), onProgress = () => {} } = {}) {
  let job = await store.get(accountId);
  if (!job || job.state !== 'running') return job;
  if (!listed && job.chats.some(c => c.status === 'pending')) { await api.listGroups(signal); checkpoint(signal); }
  const revision = job.revision;
  const commit = async change => {
    const current = await store.get(accountId);
    if (!current || current.revision !== revision || current.state !== 'running') throw new DOMException('Deletion was stopped or replaced.', 'AbortError');
    job = await store.save(change(current));
    onProgress(job);
    return job;
  };
  const finishChat = (id, patch, entry) => commit(current => ({
    ...current, currentChat: null,
    chats: current.chats.map(chat => chat.id === id ? { ...chat, ...patch } : chat),
    log: [...current.log, { at: Date.now(), ...entry }].slice(-MAX_LOG),
  }));
  onProgress(job);
  for (;;) {
    checkpoint(signal);
    const chat = job.chats.find(c => c.status === 'pending');
    if (!chat) return commit(current => ({ ...current, state: 'done', currentChat: null }));
    if (Date.now() >= deadline) return job;
    if ((await getKept())[chat.id]) {
      await finishChat(chat.id, { status: 'skipped' }, { id: chat.id, title: chat.title, level: 'info', text: 'Kept, skipped' });
      continue;
    }
    await commit(current => ({ ...current, currentChat: chat.id }));
    const deletedNow = () => job.chats.find(c => c.id === chat.id).deleted;
    const onDeleted = count => commit(current => ({ ...current, chats: current.chats.map(c => c.id === chat.id ? { ...c, deleted: c.deleted + count } : c) }));
    try {
      if (chat.kind === 'private') await wipePrivateChat(api, chat, accountId, { signal, onDeleted });
      else await wipeGroup(api, chat, accountId, { signal, onDeleted });
      const n = deletedNow();
      await finishChat(chat.id, { status: 'done' }, { id: chat.id, title: chat.title, level: 'ok', count: n, text: n ? `${n} deleted` : 'Nothing to delete' });
    } catch (error) {
      if (signal?.aborted || isTransient(error)) throw error;
      const reason = error.errorMessage || error.message || 'Could not clean this chat.';
      await finishChat(chat.id, { status: 'failed', error: reason }, { id: chat.id, title: chat.title, level: 'error', text: reason });
    }
  }
}
