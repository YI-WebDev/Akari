import { t } from '../../shared/i18n.js';
import { ISSUES, ACTION_ISSUES, isPasswordLogin, passwordAgeDays, passwordSetAt } from '../../lib/health.js';
import { S, emit, on, healthCounts, issuesOf, reuseOf, inVault, vaultById, strengthOf } from '../state.js';
import { h, clear, icon, syncInert, keepFocus, isComposing } from './dom.js';
import { tileEl } from './list.js';
import { priorityLogins, renderDashboard, renderExpiries } from './dashboard.js';

const $ = (id) => document.getElementById(id);
const TABS = ['action', ...ISSUES];
const LABELS = {
  action: ['health.action', '要対応'],
  weak: ['health.weak', '弱い'],
  reused: ['health.reused', '使い回し'],
  old: ['health.old', '古い'],
  no2fa: ['health.no2fa', '2FA 未登録'],
};
const issueLabel = (k) => t(LABELS[k][0], null, LABELS[k][1]);
const isAction = (k) => ACTION_ISSUES.includes(k);

let tab = 'action';
let sel = null;
let rows = [];
let restoreFocus = null;
let screen = 'classic';
let returnTo = null;
let openBackup;
let revision = 0;

/** @typedef {{screen: string, tab: string, returnTo: {source: string, id: string | null} | null, id: string, index: number, scrollTop: number}} HealthOrigin */

export const isHealthOpen = () => $('healthSheet').classList.contains('open');

const logins = () => S.items.filter((it) => inVault(it) && isPasswordLogin(it));

function inTab(it, k) {
  const list = issuesOf(it);
  return k === 'action' ? list.some(isAction) : list.includes(k);
}

function rowsOf(k) {
  if (screen === 'drill' && k === 'action') return priorityLogins(logins());
  const list = logins().filter((it) => inTab(it, k));
  const title = (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'ja');
  const age = (a, b) => (passwordSetAt(a) ?? Infinity) - (passwordSetAt(b) ?? Infinity);
  switch (k) {
    case 'weak': return list.sort((a, b) => strengthOf(a.password).bits - strengthOf(b.password).bits || title(a, b));
    case 'old': return list.sort((a, b) => age(a, b) || title(a, b));
    case 'no2fa': return list.sort(title);
    case 'reused': {
      list.sort(title);
      const size = new Map();
      const order = new Map();
      for (const it of list) {
        size.set(it.password, (size.get(it.password) || 0) + 1);
        if (!order.has(it.password)) order.set(it.password, order.size);
      }
      return list.sort((a, b) => size.get(b.password) - size.get(a.password) || order.get(a.password) - order.get(b.password) || title(a, b));
    }
    default: {
      const rank = (it) => ACTION_ISSUES.findIndex((x) => issuesOf(it).includes(x));
      return list.sort((a, b) => rank(a) - rank(b) || age(a, b) || title(a, b));
    }
  }
}

function samePassword(it) {
  return S.items.filter((x) => x.id !== it.id && isPasswordLogin(x) && x.password === it.password
    && (screen === 'classic' || inVault(x)));
}

function line(k, it) {
  switch (k) {
    case 'weak': return t('health.lineWeak', { bits: Math.round(strengthOf(it.password).bits) }, '短いか、よく使われる形のパスワードです（{bits} bit）。');
    case 'reused': return t('health.lineReused', { n: reuseOf(it) }, 'ほかの {n} 件のログインでも同じパスワードです。');
    case 'old': {
      const days = passwordAgeDays(it);
      const years = Math.floor(days / 365);
      return years >= 1
        ? t('health.lineOldYears', { n: years }, '最後の変更から {n} 年以上たっています。')
        : t('health.lineOldDays', { n: days }, '最後の変更から {n} 日たっています。');
    }
    case 'no2fa': return t('health.lineNo2fa', null, 'Akari に認証コードもパスキーも未登録です（採点外）。');
    default: return '';
  }
}

function renderTabs(c) {
  const box = $('hsTabs');
  clear(box);
  for (const k of TABS) {
    const on = k === tab;
    box.append(h('button', {
      class: 'hs-tab' + (c[k] ? '' : ' zero'), type: 'button', role: 'tab', id: 'hs-tab-' + k, dataset: { issue: k },
      'aria-selected': String(on), 'aria-controls': 'hsList', tabindex: on ? '0' : '-1',
      'aria-label': t('health.tab', { issue: issueLabel(k), count: c[k] }, '{issue} {count} 件'),
      onclick: () => setTab(k),
    }, h('span', { class: 'hs-dot', 'aria-hidden': 'true' }), h('span', { class: 'hs-name' }, issueLabel(k)),
    h('span', { class: 'hs-n' }, k === 'action' ? `${c.action}/${c.logins}` : String(c[k]))));
  }
}

function rowEl(it) {
  const list = issuesOf(it);
  const label = list.map(issueLabel).join(t('・'));
  return h('div', {
    class: 'row hs-row', role: 'option', id: 'hs-row-' + it.id, 'aria-selected': String(it.id === sel), dataset: { id: it.id },
    onclick: () => select(it.id, { focusList: true }),
  },
  h('span', { class: 'row-sel' }),
  h('span', { class: 'row-caret', 'aria-hidden': 'true' }, '›'),
  tileEl(it),
  h('span', { class: 'row-text' },
    h('span', { class: 'row-title' }, it.title || t('(無題)')),
    h('span', { class: 'row-user' }, it.username || '')),
  h('span', { class: 'row-flags hz-dots', role: 'img', 'aria-label': label, title: label },
    ...list.map((k) => h('span', { class: 'hz-dot', dataset: { issue: k } }))));
}

function emptyText(c) {
  if (!c.logins) return t('health.emptyNoLogins', null, 'パスワードのあるログインがまだありません');
  if (tab === 'action') return t('health.emptyAction', null, '対応が必要なパスワードはありません');
  return t('health.emptyIssue', { issue: issueLabel(tab) }, '「{issue}」のログインはありません');
}

function renderList(c) {
  const L = $('hsList');
  clear(L);
  if (!rows.length) {
    L.append(h('div', { class: 'hs-empty', id: 'hsEmpty' },
      h('span', { class: 'hs-empty-ico', 'aria-hidden': 'true' }, icon(c.logins ? 'check' : 'key', 18)), emptyText(c)));
    L.setAttribute('aria-describedby', 'hsEmpty');
    L.removeAttribute('aria-activedescendant');
  } else {
    for (const it of rows) L.append(rowEl(it));
    L.removeAttribute('aria-describedby');
    L.setAttribute('aria-activedescendant', 'hs-row-' + sel);
  }
  L.setAttribute('aria-labelledby', 'hs-tab-' + tab);
}

function renderPane() {
  const P = $('hsPane');
  clear(P);
  const it = rows.find((x) => x.id === sel);
  if (!it) return;
  const list = issuesOf(it);
  const vault = vaultById(it.vault);
  const action = list.some(isAction);
  P.append(h('div', { class: 'hs-head' }, tileEl(it),
    h('div', { class: 'hs-who' },
      h('div', { class: 'hs-title' }, it.title || t('(無題)')),
      h('div', { class: 'hs-user' }, [it.username, vault?.name && `[${vault.name}]`].filter(Boolean).join('  ')))));
  P.append(h('ul', { class: 'hs-issues' + (action ? '' : ' advice'), 'aria-label': t('health.issues', null, '見つかった問題') },
    ...list.map((k) => h('li', { dataset: { issue: k } },
      h('span', { class: 'tag hz', dataset: { issue: k } }, issueLabel(k)),
      h('span', { class: 'hs-text' }, line(k, it))))));
  if (list.includes('reused')) {
    const same = samePassword(it);
    const shown = same.slice(0, 5).map((x) => x.title || t('(無題)'));
    if (same.length > shown.length) shown.push(t('health.more', { n: same.length - shown.length }, 'ほか {n} 件'));
    if (shown.length) P.append(h('p', { class: 'hs-same' }, h('span', { class: 'hs-same-k' }, t('health.same', null, '同じパスワード')), shown.join(t('、'))));
  }
  P.append(actions(it, list, action));
}

function actions(it, list, action) {
  const pending = !!it.pendingPassword?.password;
  return h('div', { class: 'hs-acts' },
    h('button', { class: pending ? 'btn-mini primary' : 'btn-mini', type: 'button', onclick: () => act('show', it.id) },
      pending ? t('dash.pending', null, '保留中の変更を確認') : t('health.show', null, '詳細を開く')),
    list.includes('no2fa')
      ? h('button', { class: 'btn-mini add-2fa', type: 'button', onclick: () => act('edit', it.id) }, icon('pencil', 11), t('health.add2fa', null, '2FA を追加'))
      : null,
    action && !pending ? h('button', { class: 'btn-fix', type: 'button', onclick: () => act('fix', it.id) }, t('health.fix', null, '強化する'), icon('arrowRight', 11, 2.6)) : null);
}

// Only data changes and a new visit invalidate a pending read. Navigation
// within this sheet must let it finish in the currently selected view.
function invalidateRefresh() {
  revision++;
  $('hsRefresh').removeAttribute('aria-busy');
}

function renderHeader(c) {
  const v = vaultById(S.vault);
  const scope = t('保管庫: {name}', { name: S.vault === 'all' || !v ? t('すべて') : v.name });
  $('hsSub').textContent = c ? scope + ' · ' + t('health.logins', { n: c.logins }, 'ログイン {n} 件') : scope;
  const back = $('hsBack');
  back.hidden = screen === 'overview';
  back.title = screen === 'classic' ? t('ダッシュボードを開く') : t('ダッシュボードに戻る');
  back.setAttribute('aria-label', back.title);
  const closeTitle = screen === 'drill' || screen === 'expiry' ? t('閉じる') : t('閉じる (esc)');
  $('healthSheet').querySelector('[data-close]').setAttribute('title', closeTitle);
}

function render(fallbackIndex = 0) {
  const dashboard = $('hsDashboard');
  const overview = screen === 'overview';
  const expiry = screen === 'expiry';
  const c = expiry ? null : healthCounts();
  renderHeader(c);
  $('hsTabs').hidden = $('hsBody').hidden = overview || expiry;
  dashboard.hidden = !(overview || expiry);
  clear(dashboard);
  if (overview || expiry) {
    clearResults();
    $('hsTitle').textContent = overview ? t('セキュリティダッシュボード') : t('dash.due', null, '期限切れ・期限間近');
    const items = S.items.filter(inVault);
    if (expiry) renderExpiries(dashboard, items, (id, index) => act('show', id, index));
    else renderDashboard(dashboard, items, c, { visit, backup: startBackup, issueLabel });
    dashboard.scrollTop = 0;
    return;
  }
  $('hsTitle').textContent = t('パスワード診断');
  rows = rowsOf(tab);
  if (!rows.some((x) => x.id === sel)) sel = rows[Math.min(fallbackIndex, rows.length - 1)]?.id ?? null;
  renderTabs(c);
  renderList(c);
  renderPane();
}

function clearResults() {
  rows = [];
  for (const id of ['hsTabs', 'hsList', 'hsPane']) clear($(id));
  $('hsList').removeAttribute('aria-activedescendant');
  $('hsList').removeAttribute('aria-describedby');
  $('hsList').removeAttribute('aria-labelledby');
}

function startBackup() {
  closeHealth();
  openBackup();
}

function visit(source, issue, id = null) {
  returnTo = { source, id };
  screen = issue === 'expiry' ? 'expiry' : 'drill';
  if (screen === 'drill') tab = issue;
  sel = id;
  render();
  focusResults();
}

// The order of priorities and expirations can change while editing.
function dashboardItem(id) {
  return Array.from($('hsDashboard').querySelectorAll('button')).find((button) => button.dataset.id === id);
}

function focusResults(scrollTop = 0, index = 0) {
  if (screen === 'expiry') {
    const box = $('hsDashboard');
    box.scrollTop = scrollTop;
    const buttons = box.querySelectorAll('button');
    const target = dashboardItem(sel) || buttons[Math.min(index, buttons.length - 1)] || $('hsTitle');
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'nearest' });
  } else {
    $('hsList').focus({ preventScroll: true });
    $('hsPane').scrollTop = 0;
    $('hsList').scrollTop = scrollTop;
    if (sel) $('hs-row-' + sel)?.scrollIntoView({ block: 'nearest' });
  }
}

function backToDashboard() {
  screen = 'overview';
  render();
  const source = returnTo?.id ? dashboardItem(returnTo.id) : $(returnTo?.source || 'sdReview');
  const fallback = $('sdReview') || $('sdCheck') || $('hsTitle');
  (source && !source.matches(':disabled') ? source : fallback).focus({ preventScroll: true });
  returnTo = null;
}

function setTab(k) {
  if (!TABS.includes(k)) return;
  tab = k;
  sel = null;
  render();
  $('hsList').scrollTop = 0;
  $('hsPane').scrollTop = 0;
  $('hs-tab-' + k).focus({ preventScroll: true });
}

function select(id, { focusList = false } = {}) {
  if (!id) return;
  sel = id;
  for (const r of $('hsList').querySelectorAll('.hs-row')) r.setAttribute('aria-selected', String(r.getAttribute('data-id') === id));
  $('hsList').setAttribute('aria-activedescendant', 'hs-row-' + id);
  $('hs-row-' + id)?.scrollIntoView({ block: 'nearest' });
  renderPane();
  if (focusList) $('hsList').focus({ preventScroll: true });
}

function act(kind, id, index = rows.findIndex((row) => row.id === id)) {
  // Remember the route only, never a report, a credential or a DOM subtree.
  const origin = {
    screen, tab, returnTo, id, index: Math.max(0, index),
    scrollTop: $(screen === 'expiry' ? 'hsDashboard' : 'hsList').scrollTop,
  };
  closeHealth({ restore: false });
  emit('healthAct', id, kind, origin);
}

/** @param {HealthOrigin} origin */
export function healthReturnButton(origin) {
  const expiry = origin.screen === 'expiry';
  return h('button', {
    type: 'button', id: 'hsReturn', class: 'btn-mini hs-back', 'aria-haspopup': 'dialog', 'aria-controls': 'healthSheet',
    onclick: () => openHealth({ origin }),
  }, icon('chevLeft', 13), expiry ? t('有効期限の一覧に戻る') : t('パスワード診断に戻る'),
  expiry ? null : h('span', {}, issueLabel(origin.tab)));
}

export function escapeHealth() {
  if (screen === 'drill' || screen === 'expiry') backToDashboard();
  else closeHealth();
}

function wrapTab(e) {
  const stops = e.currentTarget.querySelectorAll(':is(button:enabled, [tabindex="0"]):not([tabindex="-1"], [hidden], [hidden] *)');
  const first = stops[0];
  const last = stops[stops.length - 1];
  const beforeFirst = e.target === $('hsTitle') && $('hsBack').hidden;
  if (e.shiftKey ? e.target !== first && !beforeFirst : e.target !== last) return;
  e.preventDefault();
  (e.shiftKey ? last : first).focus();
}

function onKeys(e) {
  if (isComposing(e)) return;
  if (e.key === 'Tab') return wrapTab(e);
  if (e.target.closest('#hsTabs')) {
    const i = TABS.indexOf(tab);
    const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: TABS.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    setTab(TABS[(to + TABS.length) % TABS.length]);
    return;
  }
  if (e.target !== $('hsList') || !rows.length) return;
  const i = rows.findIndex((x) => x.id === sel);
  const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: rows.length - 1 }[e.key];
  if (to !== undefined) {
    e.preventDefault();
    select(rows[Math.max(0, Math.min(rows.length - 1, to))].id);
  } else if (e.key === 'Enter' && sel) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) act('show', sel);
  }
}

/** @param {{dashboard?: boolean, origin?: HealthOrigin | null}} [options] */
export function openHealth({ dashboard = false, origin = null } = {}) {
  invalidateRefresh();
  // A refresh can replace the original detail button or remove its item.
  restoreFocus = origin ? () => ($('hsReturn') || $('list')).focus({ preventScroll: true }) : keepFocus();
  screen = origin?.screen ?? (dashboard ? 'overview' : 'classic');
  returnTo = origin?.returnTo ?? null;
  if (origin) {
    tab = origin.tab;
    sel = origin.id;
  }
  render(origin?.index);
  const sheet = $('healthSheet');
  $('scrim').classList.add('on');
  sheet.classList.add('open');
  sheet.setAttribute('aria-hidden', 'false');
  syncInert();
  if (dashboard) ($('sdReview') || $('hsTitle')).focus({ preventScroll: true });
  else focusResults(origin?.scrollTop, origin?.index);
}

export function closeHealth({ restore = true } = {}) {
  const sheet = $('healthSheet');
  if (S.phase !== 'main') { sel = null; tab = 'action'; }
  if (!sheet.classList.contains('open')) return;
  invalidateRefresh();
  sheet.classList.remove('open');
  sheet.setAttribute('aria-hidden', 'true');
  if (!$('genSheet').classList.contains('open') && !$('setSheet').classList.contains('open')) $('scrim').classList.remove('on');
  clearResults();
  clear($('hsDashboard'));
  $('hsSub').textContent = '';
  returnTo = null;
  syncInert();
  if (restore) restoreFocus?.();
  restoreFocus = null;
}

function dataChanged() {
  if (!isHealthOpen() || S.phase !== 'main') return;
  // Replacing an item can also change the active vault in the same event.
  // Block pending reads now and render once the filter has settled.
  invalidateRefresh();
  const change = revision;
  queueMicrotask(() => {
    if (change === revision) redraw();
  });
}

function redraw() {
  const prev = document.activeElement;
  const index = rows.findIndex((row) => row.id === sel);
  const top = $('hsDashboard').scrollTop;
  render(Math.max(0, index));
  if (screen === 'expiry') $('hsDashboard').scrollTop = top;
  if (index >= 0 && sel) $('hs-row-' + sel)?.scrollIntoView({ block: 'nearest' });
  if (prev && !prev.isConnected) {
    const id = prev.getAttribute('data-id');
    const next = id ? dashboardItem(id) : $(prev.id);
    (next && !next.matches(':disabled') ? next : $('hsTitle')).focus();
  }
}

export function initHealth({ backup, reload }) {
  openBackup = backup;
  const refresh = $('hsRefresh');
  refresh.append(icon('regen', 14));
  refresh.addEventListener('click', async () => {
    if (refresh.hasAttribute('aria-busy')) return;
    const request = revision;
    refresh.setAttribute('aria-busy', 'true');
    try {
      await reload(() => request === revision);
    } finally {
      if (request === revision) refresh.removeAttribute('aria-busy');
    }
  });
  $('hsBack').addEventListener('click', backToDashboard);
  $('healthSheet').querySelector('[data-close]').addEventListener('click', () => closeHealth());
  $('healthSheet').addEventListener('keydown', onKeys);
  for (const event of ['reloaded', 'itemReplaced', 'trashed', 'restored']) on(event, dataChanged);
}
