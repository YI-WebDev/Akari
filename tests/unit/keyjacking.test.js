import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browser, event, keydown } from './_fake-dom.js';

// Audit P2-01: a page could make the user hold Enter (or type fast) and call navigator.credentials, so that the
// passkey card shows up already focused and the next key press, meant for the page, confirms it. visibilityGuard is
// what content/webauthn-bridge.js and content/menu-view.js ask before acting on a key or a click.

const VISIBLE_MS = 500;

function armedGuard({ wait = VISIBLE_MS } = {}) {
  const env = browser();
  const { host, root } = env.ui.makeHost();
  const box = env.document.createElement('div');
  root.append(box);
  env.hit = host;
  const guard = env.ui.visibilityGuard(box, () => host);
  env.see(box);
  env.tick(wait);
  return { env, box, guard };
}

// What the browser sends for Enter on a focused button: keydown on the card, then a click with detail 0.
function pressEnter(box, init = {}) {
  box.dispatch(keydown('Enter', init));
  return box.dispatch(event('click', { detail: 0 }));
}

test('keyjacking: a held key (auto-repeat) never confirms', () => {
  const { box, guard } = armedGuard();
  assert.equal(guard.ok(keydown('Enter', { repeat: true })), false, 'menu-view path: a repeated keydown');
  assert.equal(guard.ok(pressEnter(box, { repeat: true })), false, 'bridge path: a click made by a repeated Enter');
});

test('keyjacking: a key pressed before the card could be read does not confirm it later', () => {
  const env = browser();
  const { host, root } = env.ui.makeHost();
  const box = env.document.createElement('div');
  root.append(box);
  env.hit = host;
  const guard = env.ui.visibilityGuard(box, () => host);
  env.see(box);
  env.tick(100);
  box.dispatch(keydown('Enter'));
  env.tick(VISIBLE_MS);
  assert.equal(guard.ok(event('click', { detail: 0 })), false);
});

test('keyjacking: a fresh press after the card has been visible still works', () => {
  const { env, box, guard } = armedGuard({ wait: 100 });
  box.dispatch(keydown('Enter'));
  env.tick(VISIBLE_MS);
  assert.equal(guard.ok(pressEnter(box)), true);
});

test('keyjacking: a click with no key behind it (assistive technology) is still accepted', () => {
  const { guard } = armedGuard();
  assert.equal(guard.ok(event('click', { detail: 0 })), true);
});

test('keyjacking: pointer clicks are unaffected by an earlier held key', () => {
  const { env, box, guard } = armedGuard({ wait: 100 });
  box.dispatch(keydown('Enter'));
  env.tick(VISIBLE_MS);
  assert.equal(guard.ok(event('click', { detail: 1 })), true);
});

test('keyjacking: a modifier cannot clear a Space held before the card was readable', () => {
  const { env, box, guard } = armedGuard({ wait: 100 });
  box.dispatch(keydown(' '));
  env.tick(VISIBLE_MS);
  box.dispatch(keydown('Shift'));
  box.dispatch(event('keyup', { key: ' ' }));
  assert.equal(guard.ok(event('click')), false);
  box.dispatch(keydown(' '));
  box.dispatch(event('keyup', { key: ' ' }));
  assert.equal(guard.ok(event('click')), true);
});

test('keyjacking: navigation does not block a later assistive click', () => {
  const { env, box, guard } = armedGuard({ wait: 100 });
  box.dispatch(keydown('Tab'));
  env.tick(VISIBLE_MS);
  assert.equal(guard.ok(event('click')), true);
});

test('keyjacking: an assistive click after the activation key has been released still works', async () => {
  const { env, box, guard } = armedGuard({ wait: 100 });
  box.dispatch(keydown(' '));
  env.tick(VISIBLE_MS);
  box.dispatch(event('keyup', { key: ' ' }));
  assert.equal(guard.ok(event('click')), false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(guard.ok(event('click')), true);
});

test('keyjacking: a reset while Space is down requires a fresh press', () => {
  const { env, box, guard } = armedGuard();
  box.dispatch(keydown(' '));
  guard.reset();
  env.tick(VISIBLE_MS);
  box.dispatch(event('keyup', { key: ' ' }));
  assert.equal(guard.ok(event('click')), false);
});

test('keyjacking: a release outside the card ends a stale activation', async () => {
  const { env, box, guard } = armedGuard({ wait: 100 });
  box.dispatch(keydown(' '));
  env.tick(VISIBLE_MS);
  env.document.dispatch(event('keyup', { key: ' ' }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(guard.ok(pressEnter(box)), true);
});

test('keyjacking: an occlusion and reappearance in one observer delivery restart the delay', () => {
  const { env, guard } = armedGuard();
  env.observers[0].callback([true, false, true].map((isVisible) => ({ isIntersecting: true, isVisible, intersectionRatio: 1 })));
  assert.equal(guard.ok(event('click')), false);
  env.tick(VISIBLE_MS);
  assert.equal(guard.ok(event('click')), true);
});
