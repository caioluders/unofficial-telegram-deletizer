import test from 'node:test';
import assert from 'node:assert/strict';
import { createWipeStore, createWipeJob, runWipe, summarize, validJob, isTransient, previewMine, countMine } from '../src/wipe.js';

const groups = [
  { id: '55', kind: 'basic', title: 'Family', accountId: '42' },
  { id: 'channel:66', kind: 'supergroup', title: 'Club', accountId: '42' },
  { id: 'channel:88', kind: 'supergroup', title: 'Admin group', accountId: '42', canDeleteOwnHistory: true },
];
const people = [{ id: 'user:77', kind: 'private', title: 'Alex', accountId: '42' }];

function memoryStore() {
  const values = {};
  const storage = {
    get: async key => structuredClone({ [key]: values[key] }),
    set: async patch => Object.assign(values, structuredClone(patch)),
    remove: async key => { delete values[key]; },
  };
  return { values, store: createWipeStore(storage) };
}

function fakeApi(rows) {
  let messages = rows.map(m => ({ kind: 'message', date: 1700000000, ...m }));
  const calls = { deleted: [], bulk: [], listed: 0, bothSides: 0 };
  const api = {
    calls, remaining: () => messages,
    listGroups: async () => { calls.listed++; return groups; },
    getPrivateChats: () => people,
    getGroup: async id => ({ ...groups.find(g => g.id === id) }),
    getPrivateChat: async id => ({ ...people.find(p => p.id === id) }),
    searchMessages: async (id, o) => {
      assert.equal(o.mine, true, 'only sender-filtered searches are allowed');
      const rows = messages.filter(m => m.peerId === id && m.senderId === '42' &&
        (!o.maxId || m.id < o.maxId) && (!o.offsetId || m.id < o.offsetId)).sort((a, b) => b.id - a.id);
      return { count: rows.length, messages: rows.slice(0, o.limit) };
    },
    deleteMessages: async (id, ids, revoke) => {
      assert.equal(revoke, true);
      calls.deleted.push({ id, ids });
      messages = messages.filter(m => m.peerId !== id || !ids.includes(m.id));
    },
    clearOwnHistory: async id => {
      calls.bulk.push(id);
      messages = messages.filter(m => m.peerId !== id || m.senderId !== '42');
      return { remaining: 0 };
    },
    clearPrivateHistory: async () => { calls.bothSides++; throw new Error('must never clear both sides'); },
  };
  return api;
}

const rows = [
  { id: 10, peerId: '55', senderId: '42' }, { id: 11, peerId: '55', senderId: '9' },
  { id: 12, peerId: 'channel:66', senderId: '42' }, { id: 13, peerId: 'channel:66', senderId: '9' },
  { id: 14, peerId: 'channel:88', senderId: '42' }, { id: 15, peerId: 'channel:88', senderId: '9' },
  { id: 16, peerId: 'user:77', senderId: '42' }, { id: 17, peerId: 'user:77', senderId: '77' },
];

const all = [...groups, ...people];
test('a job covers exactly the chosen chats and remembers the kept ones', () => {
  const job = createWipeJob('42', 86400, all.slice(1), { kept: [all[0]], now: () => 5, revision: () => 'r1' });
  assert.equal(validJob(job), true);
  assert.deepEqual(job.chats.map(c => c.id), ['channel:66', 'channel:88', 'user:77']);
  assert.deepEqual(job.kept.map(c => c.id), ['55']);
  assert.ok(job.chats.every(c => c.status === 'pending' && c.deleted === 0));
  assert.throws(() => createWipeJob('42', 86400, []), /at least one/);
  assert.throws(() => createWipeJob('42', 30, all), /at least one|Choose/);
});

test('kept chats are never touched, even when kept after the job started', async () => {
  const { store } = memoryStore(), api = fakeApi(rows);
  await store.save(createWipeJob('42', 86400, all.filter(c => c.id !== 'user:77'), { kept: [people[0]] }));
  const job = await runWipe(api, store, '42', { listed: true, getKept: async () => ({ 'user:77': 'Alex', 'channel:66': 'Club' }) });
  assert.equal(job.chats.find(c => c.id === 'channel:66').status, 'skipped');
  const left = api.remaining().map(m => m.id);
  assert.ok(left.includes(12) && left.includes(16), 'kept chats keep my messages');
  assert.ok(!left.includes(10) && !left.includes(14));
});

test('the log records what happened in each chat', async () => {
  const { store } = memoryStore(), api = fakeApi(rows);
  await store.save(createWipeJob('42', 86400, all));
  const job = await runWipe(api, store, '42', { listed: true });
  assert.deepEqual(job.log.map(e => [e.title, e.text]), [['Family', '1 deleted'], ['Club', '1 deleted'], ['Admin group', '1 deleted'], ['Alex', '1 deleted']]);
});

test('preview and count only read my own messages in the chosen chat', async () => {
  const api = fakeApi(rows.map(m => ({ ...m, text: `msg ${m.id}` })));
  assert.deepEqual((await previewMine(api, '55', '42')).map(m => m.text), ['msg 10']);
  assert.equal((await countMine(api, 'user:77', '42')).count, 1);
  assert.equal(api.calls.deleted.length, 0);
});

test('deletes only my messages everywhere, never clears both sides, and finishes', async () => {
  const { store } = memoryStore(), api = fakeApi(rows);
  await store.save(createWipeJob('42', 86400, all));
  const job = await runWipe(api, store, '42', { listed: true });
  assert.equal(job.state, 'done');
  assert.deepEqual(api.remaining().map(m => m.id), [11, 13, 15, 17]);
  assert.deepEqual(api.calls.bulk, ['channel:88']);
  assert.equal(api.calls.bothSides, 0);
  assert.deepEqual(summarize(job), { total: 4, done: 4, failed: 0, pending: 0, skipped: 0, deleted: 4 });
});

test('a chat that cannot be cleaned is recorded and the rest continue', async () => {
  const { store } = memoryStore(), api = fakeApi(rows);
  api.getGroup = async id => id === '55' ? { ...groups[0], left: true } : { ...groups.find(g => g.id === id) };
  await store.save(createWipeJob('42', 86400, all));
  const job = await runWipe(api, store, '42', { listed: true });
  assert.equal(job.state, 'done');
  assert.equal(job.chats[0].status, 'failed');
  assert.match(job.chats[0].error, /unavailable/);
  assert.equal(summarize(job).done, 3);
  const retried = await store.retryFailed('42');
  assert.equal(retried.state, 'running');
  assert.equal(retried.chats[0].status, 'pending');
});

test('network problems leave the chat pending for a later retry', async () => {
  const { store } = memoryStore(), api = fakeApi(rows);
  const original = api.deleteMessages;
  let fail = true;
  api.deleteMessages = async (...args) => { if (fail) { fail = false; throw new Error('Connection lost: NETWORK'); } return original(...args); };
  await store.save(createWipeJob('42', 86400, all));
  await assert.rejects(runWipe(api, store, '42', { listed: true }), /NETWORK/);
  assert.equal((await store.get('42')).chats[0].status, 'pending');
  const job = await runWipe(api, store, '42', { listed: true });
  assert.equal(job.state, 'done');
  assert.equal(summarize(job).failed, 0);
});

test('a deadline pauses between chats; a fresh adapter lists chats before resuming', async () => {
  const { store } = memoryStore(), api = fakeApi(rows);
  await store.save(createWipeJob('42', 86400, all));
  const paused = await runWipe(api, store, '42', { listed: true, deadline: Date.now() - 1 });
  assert.equal(paused.state, 'running');
  assert.equal(summarize(paused).pending, 4);
  const listedBefore = api.calls.listed;
  const job = await runWipe(api, store, '42');
  assert.equal(api.calls.listed, listedBefore + 1);
  assert.equal(job.state, 'done');
});

test('Stop takes effect at the next save, and a stopped job does nothing', async () => {
  const { store } = memoryStore(), api = fakeApi(rows);
  await store.save(createWipeJob('42', 86400, all));
  const original = api.deleteMessages;
  api.deleteMessages = async (...args) => { await original(...args); await store.setState('42', 'stopped'); };
  await assert.rejects(runWipe(api, store, '42', { listed: true }), error => error.name === 'AbortError');
  assert.equal(api.calls.deleted.length, 1);
  const again = await runWipe(api, store, '42', { listed: true });
  assert.equal(again.state, 'stopped');
  assert.equal(api.calls.deleted.length, 1);
});

test('transient errors are told apart from permanent ones', () => {
  assert.equal(isTransient({ errorMessage: 'FLOOD_WAIT_30' }), true);
  assert.equal(isTransient(new Error('Network offline')), true);
  assert.equal(isTransient(new DOMException('x', 'AbortError')), true);
  assert.equal(isTransient({ errorMessage: 'CHAT_WRITE_FORBIDDEN' }), false);
});
