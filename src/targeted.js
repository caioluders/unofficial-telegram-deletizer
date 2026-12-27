import { checkpoint } from './util.js';

export const MAX_MESSAGE_ID = 2147483647;
export function assertAccessibleGroup(group, expected) {
  if (!group || !['basic', 'supergroup'].includes(group.kind) || group.left || group.deactivated || group.migrated ||
      !/^[1-9]\d*$/.test(group.accountId || '') ||
      !(group.kind === 'basic' ? /^[1-9]\d*$/ : /^channel:[1-9]\d*$/).test(group.id)) throw new Error('This group is unavailable. Refresh groups.');
  if (expected && ['id', 'kind', 'accountId', 'title'].some(key => group[key] !== expected[key])) throw new Error('The group or account changed. Review again.');
}
export function validateSearchPage(page, groupId, ceiling = MAX_MESSAGE_ID - 1, senderId, { skipNonMessages = false } = {}) {
  if (!Array.isArray(page) || page.length > 100) throw new Error('Unexpected search response.');
  const ids = new Set(), messages = [];
  for (const m of page) {
    if (!m || !Number.isSafeInteger(m.id) || m.id <= 0 || m.id > ceiling || ids.has(m.id)) throw new Error('Unexpected search message IDs (invalid, duplicated, or outside the page boundary).');
    ids.add(m.id);
    // Empty constructors have an ID but may omit the peer, date and sender.
    // Their IDs advance pagination only: they must never enter a delete call.
    const absentEmptyPeer = skipNonMessages && m.kind === 'empty' && m.peerId == null && m.peerType === 'missing';
    if (m.peerId !== groupId && !absentEmptyPeer) throw new Error(`Search group mismatch at message ${m.id}: expected ${groupId}, received ${m.peerId ?? m.peerType ?? 'missing peer'}. Nothing further will be deleted.`);
    if (skipNonMessages && m.kind === 'empty') continue;
    if (!['message', 'service'].includes(m.kind)) throw new Error(`Unsupported search entry at message ${m.id}: ${m.telegramType || m.kind || 'unknown type'}. Nothing further will be deleted.`);
    if (!Number.isSafeInteger(m.date) || m.date <= 0) throw new Error(`Invalid search date at message ${m.id} (${m.kind}). Nothing further will be deleted.`);
    if (skipNonMessages && m.kind === 'service') continue;
    if (m.kind !== 'message') throw new Error(`Unexpected service entry at message ${m.id}. Nothing further will be deleted.`);
    if (senderId && m.senderId !== senderId) throw new Error(`Search returned a message not sent by your account (message ${m.id}). Nothing further will be deleted.`);
    messages.push(m);
  }
  return messages;
}
export async function countOwnMessages(api, groupId, accountId, signal) {
  checkpoint(signal);
  const result = await api.searchMessages(groupId, { mine:true, limit:1 }, signal);
  checkpoint(signal);
  validateSearchPage(result.messages, groupId, MAX_MESSAGE_ID - 1, accountId, { skipNonMessages:true });
  if (result.messages.length > 1 || !Number.isSafeInteger(result.count) || result.count < result.messages.length) throw new Error('Telegram returned an invalid message count.');
  return { count:result.count, inexact:!!result.inexact, lowerBound:!!result.lowerBound };
}
export async function prepareOwnCleanup(api, groupId, { signal, preferBulk = true } = {}) {
  checkpoint(signal);
  const group = await api.getGroup(groupId, signal);
  assertAccessibleGroup(group);
  const result = await api.searchMessages(groupId, { mine: true, limit: 1 }, signal);
  checkpoint(signal);
  validateSearchPage(result.messages, groupId, MAX_MESSAGE_ID - 1, group.accountId, { skipNonMessages:true });
  if (result.messages.length > 1 || !Number.isSafeInteger(result.count) || result.count < result.messages.length) throw new Error('Telegram returned an invalid message count.');
  return Object.freeze({ group: Object.freeze({ ...group }), maxId: result.messages[0]?.id || 0,
    mode: preferBulk && group.kind === 'supergroup' && group.canDeleteOwnHistory === true ? 'bulk' : 'batched',
    count: result.count, inexact: result.inexact, lowerBound: !!result.lowerBound, sample: result.messages[0] || null });
}
export async function executeOwnCleanup(api, plan, { signal, onProgress = () => {} } = {}) {
  assertAccessibleGroup(plan.group);
  if (!Number.isSafeInteger(plan.maxId) || plan.maxId < 0 || plan.maxId >= MAX_MESSAGE_ID) throw new Error('Invalid message boundary.');
  if (!['bulk', 'batched'].includes(plan.mode)) throw new Error('Invalid own-message cleanup method. Review again.');
  if (plan.mode === 'bulk' && (plan.group.kind !== 'supergroup' || plan.group.canDeleteOwnHistory !== true)) throw new Error('Bulk sender deletion is not available for this group.');
  const progress = { mode: plan.mode, accepted: plan.mode === 'bulk' ? null : 0, requests: 0, read: 0, service:0, empty:0, completed: false };
  const emit = () => onProgress({ ...progress });
  checkpoint(signal);
  const current = await api.getGroup(plan.group.id, signal);
  assertAccessibleGroup(current, plan.group);
  if (plan.mode === 'bulk' && current.canDeleteOwnHistory !== true) throw new Error('Bulk sender-delete permission changed. Review again.');
  if (plan.mode === 'bulk' && plan.maxId) {
    // There is no date/ID bound on this API. The review explicitly authorizes
    // all history attributed to InputPeerSelf, including posts after review.
    let remaining;
    do {
      checkpoint(signal);
      const result = await api.clearOwnHistory(plan.group.id, plan.group.accountId, signal);
      progress.requests++; emit();
      remaining = result.remaining;
      if (!Number.isSafeInteger(remaining) || remaining < 0) throw new Error('Unexpected bulk sender-delete response. Review the group before continuing.');
    } while (remaining > 0);
    checkpoint(signal);
    const left = await api.searchMessages(plan.group.id, { mine: true, limit: 1 }, signal);
    checkpoint(signal);
    validateSearchPage(left.messages, plan.group.id, MAX_MESSAGE_ID - 1, plan.group.accountId, { skipNonMessages:true });
    progress.remainingVisible = left.messages.length > 0;
    assertAccessibleGroup(await api.getGroup(plan.group.id, signal), plan.group);
    progress.completed = true; emit(); return progress;
  }
  let offset = 0;
  if (plan.maxId) for (;;) {
    checkpoint(signal);
    const result = await api.searchMessages(plan.group.id, { mine: true, maxId: plan.maxId + 1, offsetId: offset, limit: 100 }, signal);
    checkpoint(signal);
    const messages = validateSearchPage(result.messages, plan.group.id, offset ? offset - 1 : plan.maxId, plan.group.accountId, { skipNonMessages:true });
    if (!result.messages.length) break;
    offset = Math.min(...result.messages.map(m => m.id));
    progress.read += result.messages.length;
    progress.service += result.messages.filter(m=>m.kind==='service').length;
    progress.empty += result.messages.filter(m=>m.kind==='empty').length;
    if (messages.length) {
      await api.deleteMessages(plan.group.id, messages.map(m => m.id), true, signal);
      progress.accepted += messages.length; progress.requests++;
    }
    emit();
    if (offset === 1) break;
  }
  progress.completed = true; emit(); return progress;
}

export function assertPrivateChat(chat, expected) {
  if(!chat || chat.kind!=='private' || !/^user:[1-9]\d*$/.test(chat.id) || !/^[1-9]\d*$/.test(chat.accountId) || chat.id===`user:${chat.accountId}` || chat.bot || chat.deleted || chat.self)throw new Error('An accessible one-to-one chat with another person is required.');
  if(expected && ['id','kind','accountId','title'].some(key=>chat[key]!==expected[key]))throw new Error('The private chat or account changed. Review again.');
}
