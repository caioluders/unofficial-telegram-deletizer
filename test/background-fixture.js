// Isolated browser tests only. No real Telegram connection or credentials.
// Messages live in chrome.storage so the test page can inspect them.
import '../public/background.js';
import { installBackground } from '../src/background-runner.js';
import { runDueRules } from '../src/automation.js';
const group = { id: '55', title: 'Family <test>', accountId: '42', kind: 'basic' };
const person = { id: 'user:77', title: 'Alex <test>', accountId: '42', kind: 'private' };
const rows = async () => (await chrome.storage.local.get('testBackgroundMessages')).testBackgroundMessages || [];
installBackground({
  createClient: () => ({ connect: async () => {}, getMe: async () => ({ id: 42n }), disconnect: async () => {} }),
  createAdapter: () => ({
    listGroups: async () => [group], getGroup: async () => group,
    getPrivateChats: () => [person], getPrivateChat: async () => person,
    searchMessages: async (id, o) => {
      const matches = (await rows()).filter(m => m.peerId === id && m.senderId === '42' &&
        (!o.minId || m.id > o.minId) && (!o.minDate || m.date > o.minDate) && (!o.maxDate || m.date < o.maxDate) &&
        (!o.maxId || m.id < o.maxId) && (!o.offsetId || m.id < o.offsetId)).sort((a, b) => b.id - a.id);
      return { count: matches.length, messages: matches.slice(0, o.limit) };
    },
    deleteMessages: async (id, ids, revoke) => {
      if (![group.id, person.id].includes(id) || !revoke) throw new Error('Invalid test deletion');
      const { testBackgroundCalls = [] } = await chrome.storage.local.get('testBackgroundCalls');
      await chrome.storage.local.set({
        testBackgroundMessages: (await rows()).filter(m => m.peerId !== id || !ids.includes(m.id)),
        testBackgroundCalls: [...testBackgroundCalls, { id, ids, revoke }],
      });
    },
  }), runDueRules,
});
