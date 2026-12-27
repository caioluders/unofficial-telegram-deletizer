// "Kept chats": chats the user never wants touched. Both Auto-delete and
// Delete everything skip them, and both re-read this list before each chat,
// so keeping a chat takes effect even in the middle of a run.
export const KEEP_PREFIX = 'keep:';
const keyFor = accountId => `${KEEP_PREFIX}${accountId}`;
const CHAT_ID = /^(?:user:|channel:)?[1-9]\d*$/;

export function validKept(kept) {
  return !!kept && typeof kept === 'object' && !Array.isArray(kept) &&
    Object.entries(kept).every(([id, title]) => CHAT_ID.test(id) && typeof title === 'string');
}

export function createKeepStore(storage = chrome.storage.local) {
  return {
    // Returns { [chatId]: title }.
    async get(accountId) {
      const value = (await storage.get(keyFor(accountId)))[keyFor(accountId)];
      return validKept(value) ? value : {};
    },
    async set(accountId, kept) {
      if (!/^[1-9]\d*$/.test(accountId) || !validKept(kept)) throw new Error('Invalid kept chats.');
      await storage.set({ [keyFor(accountId)]: kept });
    },
    async clear(accountId) { await storage.remove(keyFor(accountId)); },
  };
}
