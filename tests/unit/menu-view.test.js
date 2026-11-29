import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browser, event, keydown } from './_fake-dom.js';

// content/menu-view.js with the real content/shadow-ui.js (visibilityGuard included), on the stand-in DOM of _fake-dom.js.
// What only a browser can show (Tab, Space on the checkbox, focus after a click) is in tests/e2e/menu-view.test.js.

const VISIBLE_MS = 500;

const ROWS = [
  { glyph: 'G', hue: 40, title: 'GitHub', sub: 'alice' },
  { glyph: 'E', hue: 200, title: 'Example', sub: '' },
];

function open(opts = {}, { visibleFor = VISIBLE_MS } = {}) {
  const env = browser();
  const { host, root } = env.ui.makeHost();
  const log = { picked: [], alts: [], closed: 0, queries: [], links: [] };
  const rowsOf = (list) => (list || []).map(({ alt, ...r }, i) => ({
    ...r,
    choose: () => log.picked.push(i),
    ...(alt ? { alt: () => log.alts.push(i) } : {}),
  }));
  const { rows = ROWS, search, link, ...rest } = opts;
  const view = env.menuView.render({
    root,
    rows: rowsOf(rows),
    onClose: () => { log.closed++; },
    getHost: () => host,
    ...(search ? { search: { ...search, onInput: (q) => log.queries.push(q) } } : {}),
    ...(link ? { link: { ...link, onChange: (on) => log.links.push(on) } } : {}),
    ...rest,
  });
  env.hit = host;
  if (visibleFor != null) {
    env.see(view.menu);
    env.tick(visibleFor);
  }
  return { env, host, root, view, log, rowsOf };
}

const PROPS = ['type', 'title', 'placeholder', 'checked'];

function outline(node, depth = 0) {
  const pad = '  '.repeat(depth);
  if (typeof node === 'string') return [`${pad}"${node}"`];
  const head = [
    node.tagName.toLowerCase() + node.className.split(' ').filter(Boolean).map((c) => '.' + c).join(''),
    ...[...node.attrs].map(([k, v]) => `${k}=${v}`),
    ...PROPS.filter((p) => node[p] !== undefined).map((p) => `${p}=${node[p]}`),
    ...(node.style.getPropertyValue('--h') ? [`--h=${node.style.getPropertyValue('--h')}`] : []),
  ];
  const kids = node.childNodes;
  if (kids.length && kids.every((k) => typeof k === 'string')) return [`${pad}${head.join(' ')} "${kids.join('')}"`];
  return [`${pad}${head.join(' ')}`, ...kids.flatMap((k) => outline(k, depth + 1))];
}

const classes = (menu) => menu.children.map((n) => n.className);
const hints = (menu) => menu.find('foot')[0].children.map((n) => n.textContent);
const hi = (menu) => menu.find('row').map((r) => r.classList.contains('hi'));
const click = (init = {}) => event('click', { detail: 1, ...init });

test('without the new options the menu is built as before', () => {
  const { view, root } = open({ note: 'note text' });
  assert.deepEqual(outline(root), [
    '#shadow-root',
    '  div.menu role=listbox',
    '    div.note "note text"',
    '    div.row role=option',
    '      span.tile --h=40 "G"',
    '      span.txt',
    '        span.t "GitHub"',
    '        span.u "alice"',
    '    div.row role=option',
    '      span.tile --h=200 "E"',
    '      span.txt',
    '        span.t "Example"',
    '    div.foot',
    '      span.mark "灯"',
    '      span.grow',
    '      span',
    '        span.k "↑↓"',
    '        "選択"',
    '      span',
    '        span.k "⏎"',
    '        "入力"',
    '      button.x.x-sm aria-label=閉じる type=button title=閉じる (esc) "×"',
  ]);
  assert.equal(view.input, null);

  view.setRows([], 'locked');
  assert.deepEqual(outline(view.menu), [
    'div.menu role=listbox',
    '  div.note "locked"',
    '  div.foot',
    '    span.mark "灯"',
    '    span.grow',
    '    button.x.x-sm aria-label=閉じる type=button title=閉じる (esc) "×"',
  ]);
});

test('without the new options the header and the search box keep their places', () => {
  const { view, rowsOf } = open({ header: { name: 'Example App', warnings: ['Signer changed'] }, search: { placeholder: 'Search' } });
  assert.deepEqual(classes(view.menu), ['app-head', 'find', 'row', 'row', 'foot']);
  assert.deepEqual(outline(view.menu).slice(0, 7), [
    'div.menu role=listbox',
    '  div.app-head',
    '    div.app-id',
    '      div.app-txt',
    '        div.app-name "Example App"',
    '    div.app-warn "Signer changed"',
    '  input.find aria-label=Search type=search placeholder=Search',
  ]);
  assert.equal(view.input, view.menu.find('find')[0]);
  view.setRows(rowsOf(ROWS.slice(0, 1)), 'filtered');
  assert.deepEqual(classes(view.menu), ['app-head', 'find', 'note', 'row', 'foot']);
});

test('↓ and ↑ move the highlight and wrap, Enter chooses the highlighted row', () => {
  const { view, log } = open();
  assert.deepEqual(hi(view.menu), [false, false]);
  assert.equal(view.key(keydown('Enter')), false, 'nothing highlighted: the key is left to the page');
  assert.deepEqual(log.picked, []);

  assert.equal(view.key(keydown('ArrowDown')), true);
  assert.deepEqual(hi(view.menu), [true, false]);
  assert.equal(view.key(keydown('ArrowDown')), true);
  assert.deepEqual(hi(view.menu), [false, true]);
  view.key(keydown('ArrowDown'));
  assert.deepEqual(hi(view.menu), [true, false], 'wraps at the end');
  assert.equal(view.key(keydown('ArrowUp')), true);
  assert.deepEqual(hi(view.menu), [false, true], 'wraps at the start');

  assert.equal(view.key(keydown('Enter')), true);
  assert.deepEqual(log.picked, [1]);
  assert.equal(view.key(keydown('a')), false, 'other keys are not handled');
  assert.equal(view.key(keydown(' ')), false);
  assert.equal(view.key(keydown('Tab')), false);
});

test('the first ↑ highlights the row before the last one', () => {
  const three = open({ rows: [...ROWS, { glyph: 'X', hue: 1, title: 'Third', sub: '' }] });
  three.view.key(keydown('ArrowUp'));
  assert.deepEqual(hi(three.view.menu), [false, true, false]);
  const one = open({ rows: ROWS.slice(0, 1) });
  one.view.key(keydown('ArrowUp'));
  assert.deepEqual(hi(one.view.menu), [true]);
});

test('Esc closes at once, with or without rows', () => {
  const early = open({}, { visibleFor: null });
  assert.equal(early.view.key(keydown('Escape')), true);
  assert.equal(early.log.closed, 1, 'Esc does not wait for the visible time');
  const empty = open({ rows: [], note: 'locked' });
  assert.equal(empty.view.key(keydown('ArrowDown')), true);
  assert.equal(empty.view.key(keydown('Enter')), false);
  assert.equal(empty.view.key(keydown('Escape')), true);
  assert.equal(empty.log.closed, 1);
});

test('Enter and a click count only after 500 ms of being visible', () => {
  const { env, view, log, host } = open({}, { visibleFor: null });
  const row = view.menu.find('row')[0];
  view.key(keydown('ArrowDown'));
  assert.equal(view.key(keydown('Enter')), false, 'not seen yet');
  row.dispatch(click());
  env.see(view.menu);
  env.tick(VISIBLE_MS - 1);
  assert.equal(view.key(keydown('Enter')), false, '499 ms');
  row.dispatch(click());
  assert.deepEqual(log.picked, []);

  env.tick(1);
  assert.equal(view.key(keydown('Enter')), true, '500 ms');
  row.dispatch(click());
  assert.deepEqual(log.picked, [0, 0]);

  assert.equal(view.key(keydown('Enter', { isTrusted: false })), false, 'a scripted key');
  row.dispatch(click({ isTrusted: false }));
  env.hit = env.document.body;
  row.dispatch(click());
  assert.deepEqual(log.picked, [0, 0], 'something else is at the pointer');
  env.hit = host;

  view.reset();
  assert.equal(view.key(keydown('Enter')), false, 'reset() starts the wait again');
  env.tick(VISIBLE_MS);
  assert.equal(view.key(keydown('Enter')), true);

  env.see(view.menu, false);
  env.tick(VISIBLE_MS);
  assert.equal(view.key(keydown('Enter')), false, 'covered or scrolled away');
  assert.deepEqual(log.picked, [0, 0, 0]);
});

test('destroy() removes the menu and stops the keys from choosing', () => {
  const { view, log, root } = open();
  view.key(keydown('ArrowDown'));
  view.destroy();
  assert.deepEqual(root.children, []);
  assert.equal(view.key(keydown('Enter')), false);
  assert.deepEqual(log.picked, []);
});

test('with a search box, keys pressed while composing text are left alone', () => {
  const { view, log } = open({ search: { placeholder: 'Search' }, rows: [{ ...ROWS[0], alt: true }] });
  view.key(keydown('ArrowDown'));
  for (const key of ['ArrowDown', 'Enter', 'Escape']) {
    assert.equal(view.key(keydown(key, { isComposing: true })), false, key);
  }
  assert.equal(view.key(keydown('Enter', { isComposing: true, shiftKey: true })), false);
  assert.deepEqual([log.picked, log.alts, log.closed], [[], [], 0]);
  assert.deepEqual(hi(view.menu), [true]);
  view.input.value = 'gi';
  view.input.dispatch(event('input'));
  assert.deepEqual(log.queries, ['gi']);
});

test('with altLabel, Shift+Enter on a row without alt does nothing; without altLabel it chooses, as before', () => {
  const { view, log } = open({ altLabel: 'Copy password', rows: [ROWS[0], { ...ROWS[1], alt: true }] });
  view.key(keydown('ArrowDown'));
  assert.equal(view.key(keydown('Enter', { shiftKey: true })), true, 'the key is still taken');
  assert.deepEqual([log.picked, log.alts], [[], []], 'not the main action instead');
  view.key(keydown('ArrowDown'));
  view.key(keydown('Enter', { shiftKey: true }));
  assert.deepEqual([log.picked, log.alts], [[], [1]]);
  // The extension's own menus (no altLabel): Shift+Enter is Enter.
  const plain = open();
  plain.view.key(keydown('ArrowDown'));
  assert.equal(plain.view.key(keydown('Enter', { shiftKey: true })), true);
  assert.deepEqual([plain.log.picked, plain.log.alts], [[0], []]);
});

test('Shift+Enter calls alt, Enter calls choose, both under the same conditions', () => {
  const { env, view, log } = open({ rows: ROWS.map((r) => ({ ...r, alt: true })) }, { visibleFor: null });
  assert.equal(view.key(keydown('Enter', { shiftKey: true })), false, 'nothing highlighted');
  view.key(keydown('ArrowDown'));
  view.key(keydown('ArrowDown'));
  env.see(view.menu);
  env.tick(VISIBLE_MS - 1);
  assert.equal(view.key(keydown('Enter', { shiftKey: true })), false, '499 ms');
  assert.equal(view.key(keydown('Enter')), false, '499 ms');
  env.tick(1);
  assert.equal(view.key(keydown('Enter', { shiftKey: true, isTrusted: false })), false, 'a scripted key');
  assert.deepEqual([log.picked, log.alts], [[], []]);

  assert.equal(view.key(keydown('Enter', { shiftKey: true })), true);
  assert.deepEqual([log.picked, log.alts], [[], [1]]);
  assert.equal(view.key(keydown('Enter')), true);
  assert.deepEqual([log.picked, log.alts], [[1], [1]]);

  view.menu.find('row')[0].dispatch(click({ shiftKey: true }));
  assert.deepEqual([log.picked, log.alts], [[1, 0], [1]], 'a click always chooses');
  view.reset();
  assert.equal(view.key(keydown('Enter', { shiftKey: true })), false, 'reset() starts the wait again');
  assert.deepEqual(log.alts, [1]);
});

test('enterLabel replaces the Enter hint', () => {
  assert.deepEqual(hints(open().view.menu), ['灯', '', '↑↓選択', '⏎入力', '×']);
  assert.deepEqual(hints(open({ enterLabel: 'コピー' }).view.menu), ['灯', '', '↑↓選択', '⏎コピー', '×']);
  const { view, rowsOf } = open({ enterLabel: 'Copy', t: (s) => `[${s}]` });
  assert.deepEqual(hints(view.menu), ['灯', '', '↑↓[選択]', '⏎Copy', '×'], 'the label is shown as given');
  view.setRows([]);
  assert.deepEqual(hints(view.menu), ['灯', '', '×']);
  view.setRows(rowsOf(ROWS));
  assert.deepEqual(hints(view.menu), ['灯', '', '↑↓[選択]', '⏎Copy', '×']);
});

test('altLabel adds the Shift+Enter hint only while a row has alt', () => {
  const some = [ROWS[0], { ...ROWS[1], alt: true }];
  const { view, rowsOf } = open({ altLabel: 'パスワードをコピー', rows: some });
  assert.deepEqual(hints(view.menu), ['灯', '', '↑↓選択', '⏎入力', '⇧⏎パスワードをコピー', '×']);
  const hint = view.menu.find('foot')[0].children[4];
  assert.deepEqual(outline(hint), ['span', '  span.k "⇧⏎"', '  "パスワードをコピー"']);
  view.setRows(rowsOf(ROWS));
  assert.deepEqual(hints(view.menu), ['灯', '', '↑↓選択', '⏎入力', '×'], 'no row has alt');
  view.setRows(rowsOf(some));
  assert.equal(hints(view.menu)[4], '⇧⏎パスワードをコピー');
  view.setRows([]);
  assert.deepEqual(hints(view.menu), ['灯', '', '×']);

  assert.deepEqual(hints(open({ rows: some }).view.menu), ['灯', '', '↑↓選択', '⏎入力', '×'], 'no altLabel');
});

test('alt that is not a function is ignored', () => {
  const env = browser();
  const { host, root } = env.ui.makeHost();
  const picked = [];
  const view = env.menuView.render({
    root, getHost: () => host, onClose() {}, altLabel: 'Copy',
    rows: [{ ...ROWS[0], choose: () => picked.push(0), alt: 'copy' }],
  });
  env.see(view.menu);
  env.tick(VISIBLE_MS);
  assert.deepEqual(hints(view.menu), ['灯', '', '↑↓選択', '⏎入力', '×']);
  view.key(keydown('ArrowDown'));
  assert.equal(view.key(keydown('Enter', { shiftKey: true })), true);
  assert.deepEqual(picked, [], 'a row without a usable alt: Shift+Enter does nothing');
  view.key(keydown('Enter'));
  assert.deepEqual(picked, [0]);
});

test('link adds a checkbox between the rows and the foot', () => {
  const { view, rowsOf } = open({ link: { label: 'このアプリに紐づける' }, search: { placeholder: 'Search' }, note: 'note' });
  assert.deepEqual(classes(view.menu), ['find', 'note', 'row', 'row', 'link', 'foot']);
  assert.deepEqual(outline(view.menu.find('link')[0]), [
    'label.link',
    '  input.box type=checkbox checked=false',
    '  span.link-t "このアプリに紐づける"',
  ]);
  assert.equal(view.link, view.menu.find('box')[0]);

  const focusable = view.menu.all().filter((n) => ['INPUT', 'BUTTON'].includes(n.tagName));
  assert.deepEqual(focusable.map((n) => n.className), ['find', 'box', 'x x-sm'], 'Tab order is the order in the menu');
  assert.ok(focusable.every((n) => n.tabIndex === undefined && n.getAttribute('tabindex') === null));

  view.setRows(rowsOf(ROWS.slice(0, 1)));
  assert.deepEqual(classes(view.menu), ['find', 'row', 'link', 'foot']);
  view.setRows([], 'none');
  assert.deepEqual(classes(view.menu), ['find', 'note', 'link', 'foot']);
  assert.equal(view.link, view.menu.find('box')[0], 'the same checkbox stays');

  assert.equal(open({ link: { label: 'Link', checked: true } }).view.link.checked, true);
  assert.equal(open().view.link, null);
});

test('the checkbox counts a click only after 500 ms of being visible, like a row', () => {
  const { env, view, log, host } = open({ link: { label: 'Link this app' } }, { visibleFor: null });
  const box = view.link;
  const text = view.menu.find('link-t')[0];
  assert.equal(box.dispatch(click()).defaultPrevented, true, 'not seen yet: the click is undone');
  assert.equal(box.dispatch(click({ detail: 0 })).defaultPrevented, true, 'Space too');
  text.dispatch(click());
  env.see(view.menu);
  env.tick(VISIBLE_MS - 1);
  assert.equal(box.dispatch(click()).defaultPrevented, true, '499 ms');
  text.dispatch(click());
  assert.equal(box.checked, false);
  assert.deepEqual(log.links, []);

  env.tick(1);
  assert.equal(box.dispatch(click()).defaultPrevented, false, '500 ms');
  assert.equal(box.dispatch(click({ detail: 0 })).defaultPrevented, false, 'Space, 500 ms');
  env.hit = env.document.body;
  assert.equal(box.dispatch(click()).defaultPrevented, true, 'something else is at the pointer');
  text.dispatch(click());
  assert.equal(box.checked, false);
  env.hit = host;
  text.dispatch(click());
  assert.equal(box.checked, true);
  assert.deepEqual(log.links, [true]);
});

test('the checkbox reports its changes and is not a row', () => {
  const { view, log } = open({ link: { label: 'Link this app' }, search: { placeholder: 'Search' } });
  const box = view.link;
  const label = view.menu.find('link')[0];
  view.key(keydown('ArrowDown'));

  assert.equal(box.dispatch(click()).defaultPrevented, false, 'a real click, once visible, is let through');
  box.checked = true;
  box.dispatch(event('change'));
  box.checked = false;
  box.dispatch(event('change'));
  assert.deepEqual(log.links, [true, false]);
  assert.deepEqual(log.picked, []);

  assert.equal(box.dispatch(click({ isTrusted: false })).defaultPrevented, true, 'a scripted click is cancelled');
  assert.equal(view.menu.find('link-t')[0].dispatch(click({ isTrusted: false })).defaultPrevented, true);
  assert.deepEqual(log.links, [true, false], 'a scripted click changes nothing');

  // A real click on the text is handled by hand, so the label does not move the focus to the checkbox.
  assert.equal(label.dispatch(click()).defaultPrevented, true);
  assert.equal(box.checked, true);
  assert.equal(view.menu.find('link-t')[0].dispatch(click()).defaultPrevented, true);
  assert.equal(box.checked, false);
  assert.deepEqual(log.links, [true, false, true, false]);

  assert.equal(box.dispatch(event('mousedown')).defaultPrevented, true, 'pressing it does not take the focus from the search box');
  assert.equal(view.input.dispatch(event('mousedown')).defaultPrevented, false);
  assert.equal(view.key(keydown(' ')), false, 'Space is left to the checkbox');
});

test('link works without onChange', () => {
  const env = browser();
  const { host, root } = env.ui.makeHost();
  const view = env.menuView.render({ root, rows: [], getHost: () => host, onClose() {}, link: { label: 'Link' } });
  view.link.checked = true;
  view.link.dispatch(event('change'));
  assert.equal(view.link.checked, true);
});

test('setBusy removes the rows and shows the text until setRows', () => {
  const { view, log, rowsOf } = open({ link: { label: 'Link' }, altLabel: 'Copy', rows: ROWS.map((r) => ({ ...r, alt: true })) });
  const [first] = view.menu.find('row');
  view.key(keydown('ArrowDown'));
  view.setBusy('コピーしています…');
  assert.deepEqual(outline(view.menu), [
    'div.menu role=listbox',
    '  div.note "コピーしています…"',
    '  label.link',
    '    input.box type=checkbox checked=false',
    '    span.link-t "Link"',
    '  div.foot',
    '    span.mark "灯"',
    '    span.grow',
    '    button.x.x-sm aria-label=閉じる type=button title=閉じる (esc) "×"',
  ]);
  assert.equal(first.parentNode, null);
  assert.equal(view.key(keydown('Enter')), false);
  assert.equal(view.key(keydown('Enter', { shiftKey: true })), false);
  view.key(keydown('ArrowDown'));
  assert.equal(view.key(keydown('Enter')), false, 'there is nothing to highlight');
  assert.deepEqual([log.picked, log.alts], [[], []]);

  view.setBusy('まだコピーしています…');
  assert.deepEqual(view.menu.find('note').map((n) => n.textContent), ['まだコピーしています…']);

  // The checkbox cannot change while busy: disabled, and a click on its text is undone too.
  assert.equal(view.link.disabled, true);
  assert.equal(view.menu.find('link-t')[0].dispatch(click()).defaultPrevented, true);
  assert.equal(view.link.dispatch(click()).defaultPrevented, true);
  assert.equal(view.link.checked, false);
  assert.deepEqual(log.links, []);

  view.setRows(rowsOf(ROWS));
  assert.equal(view.link.disabled, false, 'setRows ends the busy state');
  view.menu.find('link-t')[0].dispatch(click());
  assert.deepEqual(log.links, [true]);
  assert.deepEqual(classes(view.menu), ['row', 'row', 'link', 'foot']);
  assert.equal(view.key(keydown('Enter')), false, 'the highlight starts over');
  view.key(keydown('ArrowDown'));
  assert.equal(view.key(keydown('Enter')), true, 'the visible time is kept');
  assert.deepEqual(log.picked, [0]);
  assert.equal(view.key(keydown('Escape')), true);
});

test('the returned object lists the menu parts', () => {
  const { view } = open();
  assert.deepEqual(Object.keys(view), ['menu', 'input', 'link', 'key', 'setRows', 'setBusy', 'reset', 'destroy']);
  assert.ok(Object.isFrozen(view));
});
