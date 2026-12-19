import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as health from '../../extension/src/lib/health.js';
import { DAY_MS } from '../../extension/src/shared/time.js';
import { daysUntil } from '../../extension/src/popup/views/format.js';
import { compileQuery } from '../../extension/src/popup/search.js';
import { expiryEntries, backupLabel, priorityLogins } from '../../extension/src/popup/views/dashboard.js';
import {
  S, clearSecrets, healthCounts, setItems, setTrash, setVaultFilter, issuesOf, removeItems, replaceItem,
} from '../../extension/src/popup/state.js';

const now = new Date(2028, 1, 29, 19).getTime();
const login = (id, password, extra = {}) => ({
  id, title: id, type: 'login', vault: 'personal', password, createdAt: now, ...extra,
});

afterEach(() => {
  clearSecrets();
  setVaultFilter('all');
});

test('a second factor saved in an extra TOTP field is registered, an empty field or note is not', () => {
  const entries = [
    login('otp', 'dummy', { extra: [{ kind: 'totp', value: 'JBSWY3DPEHPK3PXP' }] }),
    login('other', 'dummy', { extra: [{ kind: 'text', value: 'dummy' }, { kind: 'totp', value: ' ' }] }),
    login('empty', 'dummy', { extra: [null] }),
  ];
  const report = health.passwordHealth(entries);
  assert.equal(report.counts.no2fa, 2);
  assert.ok(!report.issues.get('otp').includes('no2fa'));
});

test('a long-running window rechecks age when opening the overview at the 365-day boundary', () => {
  const it = login('turns-old', 'dummy', { createdAt: now - health.OLD_AFTER_DAYS * DAY_MS });
  setItems([it]);
  assert.equal(healthCounts(now - 1).old, 0);
  assert.equal(healthCounts(now).old, 1);
  assert.ok(issuesOf(it).includes('old'));
});

test('zero or missing password update dates fall back to the recorded creation date', () => {
  const createdAt = now - 400 * DAY_MS;
  for (const passwordUpdatedAt of [0, null, undefined]) {
    const it = login('imported', 'dummy', { passwordUpdatedAt, createdAt });
    assert.equal(health.passwordAgeDays(it, now), 400);
    assert.equal(health.passwordHealth([it], { now }).counts.old, 1);
  }
});

test('extra authenticator fields agree across the diagnosis and search operators', () => {
  const it = login('extra', 'dummy', { extra: [{ kind: 'totp', value: 'JBSWY3DPEHPK3PXP' }] });
  setItems([it]);
  const matches = (query) => compileQuery(query, { issuesOf }).test(it);
  assert.ok(matches('has:totp'));
  assert.ok(matches('has:2fa'));
  assert.ok(!matches('is:no2fa'));
  assert.ok(!matches('has:passkey'));
});

test('expiry uses the local calendar, includes the last day of the month and rejects rollovers', () => {
  assert.equal(daysUntil('2028-02', now), 0);
  assert.equal(daysUntil('2028-02-28', now), -1);
  assert.equal(daysUntil('2028-03-01', now), 1);
  for (const value of ['2028-00', '2028-13', '2027-02-29', '2028-04-31', 'invalid', null]) {
    assert.equal(daysUntil(value, now), null);
  }
});

test('the score uses distinct actionable logins, scoped by vault, with reuse checked across vaults', () => {
  const twin = login('elsewhere', '123', { vault: 'work' });
  const weak = login('weak', '123', { createdAt: now - 400 * DAY_MS });
  const good = login('unique', 'v8#Lq2!mTz9@rWk4pE');
  setItems([weak, twin, good, login('passkey-only', ''), { id: 'note', type: 'note', vault: 'personal' }]);
  setTrash([login('trashed', good.password)]);
  setVaultFilter('personal');
  const counts = healthCounts(now);
  assert.deepEqual(counts, { logins: 2, action: 1, weak: 1, reused: 1, old: 1, no2fa: 2 });
  assert.equal(health.passwordScore(counts), 50);
  setVaultFilter('all');
  assert.equal(health.passwordScore(healthCounts(now)), 33);
  removeItems(['elsewhere']);
  assert.equal(healthCounts(now).reused, 0);
  replaceItem(login('weak', 'g3@L7!M4pU#r9zxH2'));
  assert.equal(health.passwordScore(healthCounts(now)), 100);
  assert.equal(healthCounts(now).no2fa, 2);
  clearSecrets();
  assert.equal(S.items.length, 0);
  assert.equal(health.passwordScore(healthCounts(now)), null);
});

test('no perfect score while an issue remains, even in a large vault', () => {
  assert.equal(health.passwordScore({ action: 1, logins: 1001 }), 99);
  assert.equal(health.passwordScore({ action: 3, logins: 3 }), 0);
});

test('expiry lists only supported fields, with expired first, including today and day 60', () => {
  const entry = (type, expiry) => ({ id: expiry, type, fields: { expiry, pin: 'dummy-private' } });
  const items = [
    entry('passport', '2028-04-29'), entry('passport', '2028-04-30'), entry('card', '2028-02'),
    entry('card', '2028-01'), entry('note', '2028-02-24'), entry('card', '2028-18'), login('other', ''),
  ];
  const results = expiryEntries(items, now);
  assert.deepEqual(results.map((r) => [r.id, r.days]), [['2028-01', -29], ['2028-02', 0], ['2028-04-29', 60]]);
  assert.ok(!JSON.stringify(results).includes('dummy-private'));
});

test('priorities distinguish combined findings and advice without sorting stored items', () => {
  const items = [
    login('advice', 'y8#Kp2!mTz9@rWk4pE'), login('weak', '123'),
    login('both', '1234'), login('twin', '1234'), login('old', 'w7#Lp2!mTz9@rWk4pE', { createdAt: now - 400 * DAY_MS }),
  ];
  setItems(items);
  healthCounts(now);
  assert.deepEqual(priorityLogins(items).map((x) => x.id), ['both', 'twin', 'weak', 'old']);
  assert.equal(items[0].id, 'advice');
});

test('backup labels distinguish no record, read errors and the recorded date', () => {
  assert.equal(backupLabel({ lastAt: null, days: 300 }), '記録なし');
  assert.match(backupLabel({ lastAt: now, days: 0 }), /2028\/02\/29/);
  for (const value of [null, {}, { lastAt: 'invalid' }, { lastAt: Infinity }]) {
    assert.equal(backupLabel(value), '取得できません');
  }
});
