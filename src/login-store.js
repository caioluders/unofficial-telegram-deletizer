// Persist authorization locally, never in browser sync. Keep access limited to
// extension pages/service workers and migrate the previous in-memory login.
export function createLoginStore(storage = chrome.storage) {
  let ready;
  async function prepare() {
    await storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    const current = await storage.local.get('login');
    if (!current.login) {
      const previous = await storage.session.get('login');
      if (previous.login) await storage.local.set({ login: previous.login });
    }
    // Only remove the old copy after a successful durable write.
    await storage.session.remove('login');
  }
  async function initialize() { await (ready ??= prepare()); }
  return {
    async get(key) { await initialize(); return storage.local.get(key); },
    async set(value) { await initialize(); await storage.local.set(value); },
    async remove(key) {
      await initialize();
      await storage.session.remove(key);
      await storage.local.remove(key);
    },
  };
}
