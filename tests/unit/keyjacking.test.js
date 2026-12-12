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
