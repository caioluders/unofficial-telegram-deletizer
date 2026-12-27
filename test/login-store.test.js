import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoginStore } from '../src/login-store.js';

function area(initial = {}) {
  const data = { ...initial };
  return { data, async get(key) { return { [key]: data[key] }; },
    async set(value) { Object.assign(data, value); }, async remove(key) { delete data[key]; },
    async setAccessLevel(value) { this.access = value; },
  };
}
const login = { apiId: 123, apiHash: 'test', session: 'test-session' };

test('migrates existing temporary login and restricts persistent storage access', async () => {
  const storage = { local: area({ cooldown: 456 }), session: area({ login }) };
  const store = createLoginStore(storage);
  assert.deepEqual(await store.get('login'), { login });
  assert.deepEqual(storage.local.access, { accessLevel: 'TRUSTED_CONTEXTS' });
  assert.equal(storage.session.data.login, undefined);
  assert.equal(storage.local.data.cooldown, 456);
});

test('an existing persistent login wins over an older temporary login', async () => {
  const current = { ...login, session: 'current-session' };
  const storage = { local: area({ login: current }), session: area({ login }) };
  assert.deepEqual(await createLoginStore(storage).get('login'), { login: current });
  assert.equal(storage.session.data.login, undefined);
});

test('failed migration does not erase the previous login', async () => {
  const storage = { local: area(), session: area({ login }) };
  storage.local.set = async () => { throw new Error('Storage failed'); };
  await assert.rejects(createLoginStore(storage).get('login'), /Storage failed/);
  assert.deepEqual(storage.session.data.login, login);
});

test('saved login survives a fresh store and clearing session storage; removal keeps cooldowns', async () => {
  const storage = { local: area({ cooldown: 456 }), session: area() };
  await createLoginStore(storage).set({ login });
  storage.session = area();
  const restarted = createLoginStore(storage);
  assert.deepEqual(await restarted.get('login'), { login });
  await restarted.remove('login');
  assert.equal(storage.local.data.login, undefined);
  assert.equal(storage.session.data.login, undefined);
  assert.equal(storage.local.data.cooldown, 456);
});
