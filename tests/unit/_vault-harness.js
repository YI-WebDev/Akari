// The fake chrome.storage / alarms and the vault service built on them, shared by the vault tests.
// Each area can be told to fail its next writes (`failNext`), for fault-injection tests.
import { createVaultService } from '../../extension/src/background/vault-service.js';
import { MSG } from '../../extension/src/shared/messages.js';

export const PW = 'master-password-1';

export function fakeArea() {
  const map = new Map();
  const failures = { set: 0, remove: 0 };
  return {
    map,
    accessLevel: null,
    /** The next `count` calls of `op` ('set' or 'remove') reject, as a full disk or a dying context would. */
    failNext(op, count = 1) { failures[op] = count; },
    async get(keys) {
      const list = keys == null ? [...map.keys()] : Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (map.has(k)) out[k] = structuredClone(map.get(k));
      return out;
    },
    async set(obj) {
      if (failures.set > 0) { failures.set--; throw new Error('injected: storage.set failed'); }
      for (const [k, v] of Object.entries(obj)) map.set(k, structuredClone(v));
    },
    async remove(keys) {
      if (failures.remove > 0) { failures.remove--; throw new Error('injected: storage.remove failed'); }
      for (const k of Array.isArray(keys) ? keys : [keys]) map.delete(k);
    },
    async setAccessLevel({ accessLevel }) {
      this.accessLevel = accessLevel;
    },
  };
}

export function fakeChrome({ local = fakeArea(), session = fakeArea() } = {}) {
  const alarms = new Map();
  const listeners = [];
  return {
    storage: { local, session },
    alarms: {
      map: alarms,
      async create(name, info) { alarms.set(name, info); },
      async clear(name) { return alarms.delete(name); },
      onAlarm: { addListener: (fn) => listeners.push(fn) },
      async fire(name) {
        if (!alarms.get(name)?.periodInMinutes) alarms.delete(name);
        for (const fn of listeners) await fn({ name });
      },
    },
  };
}

export function makeService(opts = {}) {
  const chrome = opts.chrome || fakeChrome();
  const clock = { t: 1_000_000 };
  const sleeps = [];
  const svc = createVaultService({
    chrome,
    now: () => clock.t,
    iterations: 1000,
    sleep: async (ms) => { sleeps.push(ms); },
    ...opts.factory,
  });
  svc.install();
  const call = (type, payload = {}) => svc.handlers[type]({ type, ...payload }, {});
  return { chrome, clock, sleeps, svc, call };
}

export async function setupUnlocked(opts) {
  const ctx = makeService(opts);
  await ctx.call(MSG.VAULT_SETUP, { masterPassword: PW });
  return ctx;
}
