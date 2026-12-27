// Only bundled into the isolated test extension by ui-browser.mjs. Never shipped.
// A fake Telegram account: three groups and two people, with messages from
// "me" (42) and from others.
import { boot } from '../src/app.js';
import { sleep } from '../src/util.js';

const groups = [
  { id: '55', title: 'Family <test>', kind: 'basic', role: 'member', accountId: '42', lastMessageAt: 300 },
  { id: 'channel:66', title: 'Book club', kind: 'supergroup', role: 'member', accountId: '42', lastMessageAt: 200 },
  { id: 'channel:88', title: 'Old team', kind: 'supergroup', role: 'member', accountId: '42', lastMessageAt: 100 },
];
const people = [
  { id: 'user:77', kind: 'private', title: 'Alex <test>', accountId: '42', lastMessageAt: 500 },
  { id: 'user:78', kind: 'private', title: 'Morgan', accountId: '42', lastMessageAt: 400 },
];
let id = 1000;
const message = (peerId, senderId, date = 1700000000, text = senderId === '42' ? `My note ${id}` : 'Their reply') => ({ id: id--, peerId, senderId, kind: 'message', date, text, tags: [] });
globalThis.makeMessage = message;
const fixture = globalThis.fixture = {
  messages: [...groups, ...people].flatMap(chat => [
    ...Array.from({ length: 3 }, () => message(chat.id, '42')),
    message(chat.id, '7'),
  ]),
  deletes: [], bothSides: 0, delay: 0, failChat: null, now: undefined,
};

const api = {
  getRequestState: async () => ({ gapMs: 1000 }),
  listGroups: async () => groups.map(g => ({ ...g, lastMessageAt: fixture.recent ? Math.floor(fixture.now / 1000) : g.lastMessageAt })),
  getPrivateChats: () => people.map(p => ({ ...p, lastMessageAt: fixture.recent ? Math.floor(fixture.now / 1000) : p.lastMessageAt })),
  getGroup: async gid => {
    if (gid === fixture.failChat) return { ...groups.find(g => g.id === gid), left: true };
    return { ...groups.find(g => g.id === gid) };
  },
  getPrivateChat: async pid => ({ ...people.find(p => p.id === pid) }),
  searchMessages: async (peer, o, signal) => {
    signal?.throwIfAborted();
    const rows = fixture.messages.filter(m => m.peerId === peer && m.senderId === '42' &&
      (!o.maxId || m.id < o.maxId) && (!o.offsetId || m.id < o.offsetId) &&
      (!o.minId || m.id > o.minId) && (!o.minDate || m.date > o.minDate) && (!o.maxDate || m.date < o.maxDate))
      .sort((a, b) => b.id - a.id);
    return { count: rows.length, messages: rows.slice(0, o.limit) };
  },
  deleteMessages: async (peer, ids, revoke, signal) => {
    if (revoke !== true) throw new Error('revoke required');
    await sleep(fixture.delay, signal);
    fixture.deletes.push({ peer, ids });
    fixture.messages = fixture.messages.filter(m => m.peerId !== peer || !ids.includes(m.id));
  },
  clearOwnHistory: async () => { throw new Error('not used: no admin rights in this fixture'); },
  clearPrivateHistory: async () => { fixture.bothSides++; throw new Error('must never clear both sides'); },
};

boot({
  automationNow: () => fixture.now ?? Date.now(),
  createClient: () => ({
    connect: async () => {}, disconnect: async () => {},
    getMe: async () => ({ id: 42n, firstName: 'Test', lastName: 'User' }),
    session: { save: () => 'FAKE_TEST_SESSION' },
    signInUserWithQrCode: async (credentials, params) => {
      await params.qrCode({ token: { toString: () => 'abc123' } });
      await new Promise(resolve => { fixture.finishLogin = resolve; });
      await params.password();
    },
  }),
  createAdapter: () => api,
  revokeSession: async () => {
    if (fixture.revokeFails) throw new Error('Connection lost');
    await chrome.storage.local.set({ testRevoked: true });
  },
  renderQR: async canvas => { canvas.getContext('2d').fillRect(20, 20, 170, 170); },
});
