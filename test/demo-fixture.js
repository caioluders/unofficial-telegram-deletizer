// Demo account for README screenshots (scripts/screenshots.mjs). Invented
// chats and messages; no real Telegram connection. Never shipped.
import { boot } from '../src/app.js';

const now = Math.floor(Date.now() / 1000);
const chats = [
  { id: '101', kind: 'basic', title: 'Family', count: 842, samples: ['Running 10 min late, start without me', 'Photo from Sunday 📸', 'Who’s bringing dessert?'] },
  { id: 'user:201', kind: 'private', title: 'Sam', count: 1204, samples: ['ok see you at 7', 'did you get the tickets?', 'haha yes'] },
  { id: 'channel:301', kind: 'supergroup', title: 'Weekend Hikes', count: 315, samples: ['Trail is muddy, bring boots', 'I’m in for Saturday', 'Map attached'] },
  { id: 'user:202', kind: 'private', title: 'Priya', count: 96, samples: ['Thanks again!', 'Sending the doc now', 'Sounds good'] },
  { id: 'channel:302', kind: 'supergroup', title: 'Design Team', count: 2731, samples: ['Pushed the new mockups', 'Can we move standup?', 'LGTM 👍'] },
  { id: 'user:203', kind: 'private', title: 'Mom', count: 158, samples: ['Call me when you can', 'Love you too', 'Did you eat?'] },
  { id: 'channel:303', kind: 'supergroup', title: 'Apartment 4B', count: 47, samples: ['Package is at the door', 'Rent reminder', 'Who left the window open?'] },
  { id: 'user:204', kind: 'private', title: 'Jordan', count: 23, samples: ['brb', 'lol', 'tomorrow?'] },
].map((chat, index) => ({ ...chat, accountId: '42', lastMessageAt: now - index * 3600 }));

const messagesFor = (chat, limit) => chat.samples.slice(0, limit).map((text, i) => ({
  id: 9000 - i, kind: 'message', peerId: chat.id, senderId: '42', date: now - (i + 1) * 86400 * 3, text, tags: text.includes('📸') ? ['media'] : [],
}));
const find = id => chats.find(chat => chat.id === id);

const api = {
  listGroups: async () => chats.filter(c => c.kind !== 'private'),
  getPrivateChats: () => chats.filter(c => c.kind === 'private'),
  getGroup: async id => ({ ...find(id) }),
  getPrivateChat: async id => ({ ...find(id) }),
  searchMessages: async (id, options) => {
    const chat = find(id);
    // Counting is paced a little so the picker visibly fills in.
    await new Promise(resolve => setTimeout(resolve, 60));
    return { count: chat.count, messages: messagesFor(chat, options.limit) };
  },
  // Deletion never finishes, so the progress view can be captured mid-run.
  deleteMessages: () => new Promise(() => {}),
  clearOwnHistory: () => new Promise(() => {}),
};

boot({
  createClient: () => ({
    connect: async () => {}, disconnect: async () => {},
    getMe: async () => ({ id: 42n, firstName: 'Alex', lastName: 'Morgan' }),
    session: { save: () => 'DEMO_SESSION' },
  }),
  createAdapter: () => api,
  revokeSession: async () => {},
  renderQR: async () => {},
});
