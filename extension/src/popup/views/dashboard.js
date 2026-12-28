import { ACTION_ISSUES, OLD_AFTER_DAYS, passwordScore } from '../../lib/health.js';
import { t } from '../../shared/i18n.js';
import { typeOf, typeLabel } from '../../shared/item-types.js';
import { MSG, BACKUP_REMIND_DAYS } from '../../shared/messages.js';
import { call, issuesOf, live, liveToken, reuseOf, vaultById } from '../state.js';
import { h, icon, svgEl } from './dom.js';
import { daysUntil, EXPIRY_WARNING_DAYS, formatDate, formatIsoDate } from './format.js';
import { tileEl } from './list.js';

// Prioritize weak + shared, then weak, shared and age alone. Break ties by
// how many other logins use the same password. Never reorder the vault.
export function priorityLogins(items) {
  const rank = (it) => {
    const issues = issuesOf(it);
    return (issues.includes('weak') ? 2 : 0) + (issues.includes('reused') ? 1 : 0);
  };
  return items.filter((it) => issuesOf(it).some((k) => ACTION_ISSUES.includes(k)))
    .sort((a, b) => rank(b) - rank(a) || reuseOf(b) - reuseOf(a) || String(a.title).localeCompare(String(b.title), 'ja'));
}

export function expiryEntries(items, now = Date.now()) {
  const entries = [];
  for (const it of items) {
    const value = it.fields?.expiry;
    if (!value || !typeOf(it.type)?.fields.some((f) => f.key === 'expiry')) continue;
    const days = daysUntil(value, now);
    if (days != null && days <= EXPIRY_WARNING_DAYS) entries.push({ id: it.id, days });
  }
  return entries.sort((a, b) => a.days - b.days);
}

export function backupLabel(status) {
  if (status?.lastAt === null) return t('dash.never', null, '記録なし');
  const time = status?.lastAt;
  if (!Number.isFinite(time) || time <= 0 || !Number.isFinite(new Date(time).getTime())) {
    return t('dash.unavailable', null, '取得できません');
  }
  return formatDate(time);
}

async function showBackup(label) {
  const token = liveToken();
  let status;
  try {
    status = await call(MSG.BACKUP_STATUS);
  } catch {
    // Show an unavailable date rather than claiming no backup was made.
    status = null;
  }
  // An earlier read can finish after a lock, navigation or a second visit.
  if (!label.isConnected || !live(token)) return;
  label.textContent = backupLabel(status);
  if (status?.days >= BACKUP_REMIND_DAYS) label.classList.add('sd-warn');
}

function scoreBlock(counts) {
  const score = passwordScore(counts);
  const dial = svgEl('svg', { viewBox: '0 0 84 84', 'aria-hidden': 'true' });
  const circle = { cx: 42, cy: 42, r: 38, pathLength: 100 };
  dial.append(svgEl('circle', circle));
  if (score) dial.append(svgEl('circle', {
    ...circle, class: 'sd-arc', 'stroke-dasharray': score + ' 100', transform: 'rotate(-90 42 42)',
  }));
  return h('div', { class: 'sd-score' },
    h('div', { class: 'sd-dial' + (score === 100 ? ' complete' : '') }, dial,
      h('strong', { id: 'sdScore' }, score ?? '—'),
      score == null ? null : h('span', {}, '/ 100')),
    h('div', { class: 'sd-explain' },
      h('h2', {}, t('dash.score', null, 'パスワードスコア')),
      h('div', { class: 'sd-ratio' }, score == null ? t('dash.noScore', null, '診断対象なし')
        : t('dash.ratio', { all: counts.logins, good: counts.logins - counts.action }, '{all} 件中 {good} 件は対応不要')),
      h('div', { class: 'sd-note' }, score == null ? t('dash.passwordOnly', null, 'パスワード付きのログインを採点')
        : t('dash.basis', null, '下の3項目に該当しない割合です。複数該当でも1件です。'))));
}

function issueButton(k, label, counts, visit) {
  const n = counts[k];
  const advice = k === 'no2fa';
  return h('button', {
    id: 'sd-' + k, type: 'button', class: 'sd-issue', dataset: { issue: k }, disabled: !n,
    onclick: () => visit('sd-' + k, k),
  }, h('span', { class: 'hs-dot' }), h('span', { class: 'sd-name' }, label),
  advice ? h('span', { class: 'sd-advice' }, t('dash.advice', null, '採点外'))
    : h('span', { class: 'sd-track', 'aria-hidden': 'true' },
      h('span', { style: { width: (counts.logins ? 100 * n / counts.logins : 0) + '%' } })),
  h('strong', {}, n), icon('chevRight', 13));
}

function breakdown(counts, visit) {
  return h('section', { class: 'sd-breakdown', vars: { '--count-width': String(counts.logins).length + 'ch' } }, scoreBlock(counts),
    issueButton('weak', t('dash.weak', null, '弱いパスワード'), counts, visit),
    issueButton('reused', t('dash.reused', null, '使い回し'), counts, visit),
    issueButton('old', t('dash.old', { n: OLD_AFTER_DAYS }, '{n} 日以上未変更'), counts, visit),
    issueButton('no2fa', t('dash.no2fa', null, '認証コード・パスキー未登録'), counts, visit));
}

function priorityName(it, top) {
  const title = it.title || t('(無題)');
  const matches = top.filter((entry) => (entry.title || t('(無題)')) === title);
  const name = h('span', { class: 'sd-title', title }, title);
  if (matches.length < 2) return name;
  const unique = (key) => it[key] && matches.filter((entry) => entry[key] === it[key]).length === 1;
  const detail = (unique('vault') && vaultById(it.vault)?.name) || (unique('username') && it.username)
    || '#' + (matches.indexOf(it) + 1);
  return h('span', { class: 'sd-identity' }, name, h('span', { class: 'sd-account', title: detail }, detail));
}

function recommended(items, counts, visit, issueLabel) {
  const container = h('section', { class: 'sd-priorities' });
  const entry = counts.action ? 'sdReview' : 'sdCheck';
  const issue = !counts.action && counts.no2fa ? 'no2fa' : 'action';
  container.append(h('div', { class: 'sd-heading' },
    h('h2', {}, counts.logins ? t('dash.actionCount', { n: counts.action }, '要対応 {n} 件') : t('dash.results', null, '診断結果')),
    h('button', {
      id: entry, class: counts.action ? 'btn-mini primary' : 'btn-mini', type: 'button', onclick: () => visit(entry, issue),
    }, t('dash.openHealth', null, 'パスワード診断を開く'), icon('arrowRight', 12))));
  if (!counts.action) {
    container.append(h('div', { class: 'sd-clear' + (counts.logins ? ' complete' : '') }, icon(counts.logins ? 'check' : 'key', 22),
      counts.logins ? t('health.emptyAction', null, '対応が必要なパスワードはありません')
        : t('health.emptyNoLogins', null, 'パスワードのあるログインがまだありません')));
    return container;
  }
  const top = priorityLogins(items).slice(0, 3);
  for (const [i, it] of top.entries()) {
    const id = 'sd-priority-' + i;
    const reasons = issuesOf(it).filter((k) => ACTION_ISSUES.includes(k)).map((k) => k === 'reused'
      ? t('dash.shared', { n: reuseOf(it) }, 'ほか {n} 件と使い回し') : issueLabel(k));
    container.append(h('button', { class: 'sd-login', type: 'button', id, dataset: { id: it.id }, onclick: () => visit(id, 'action', it.id) },
      tileEl(it), h('span', { class: 'grow' },
        priorityName(it, top),
        h('span', { class: 'sd-reasons' }, reasons.join(t('・')))), icon('chevRight', 14)));
  }
  container.append(h('p', { class: 'sd-note' },
    counts.action > top.length ? t('dash.top', { n: top.length }, '優先度の高い {n} 件を表示。') + ' ' : '',
    t('dash.across', null, '使い回しはすべての保管庫で照合します。')));
  return container;
}

function shortcuts(entries, visit, backup) {
  const expired = entries.filter((e) => e.days < 0).length;
  const label = h('strong', { 'aria-live': 'polite' }, t('dash.reading', null, '確認中…'));
  const footer = h('div', { class: 'sd-shortcuts' },
    h('button', { type: 'button', id: 'sdExpiry', disabled: !entries.length, onclick: () => visit('sdExpiry', 'expiry') },
      icon('calendar', 17), h('span', { class: 'grow' },
        h('span', {}, t('dash.expiry', { n: EXPIRY_WARNING_DAYS }, '有効期限（{n} 日以内）')),
        h('strong', { class: expired ? 'sd-warn' : '' },
          t('dash.dates', { expired, soon: entries.length - expired }, '期限切れ {expired} 件・期限間近 {soon} 件'))),
      icon('chevRight', 14)),
    h('button', { type: 'button', id: 'sdBackup', onclick: backup },
      icon('download', 17), h('span', { class: 'grow' },
        h('span', {}, t('dash.backup', null, '暗号化書き出し（全保管庫）')), label),
      h('span', { class: 'sd-link' }, t('dash.export', null, '書き出す')), icon('chevRight', 14)));
  showBackup(label);
  return footer;
}

export function renderDashboard(host, items, counts, { visit, backup, issueLabel }) {
  host.append(h('div', { class: 'sd-summary' }, breakdown(counts, visit), recommended(items, counts, visit, issueLabel)),
    shortcuts(expiryEntries(items), visit, backup));
}

export function renderExpiries(host, items, show) {
  const byId = new Map(items.map((it) => [it.id, it]));
  for (const [index, { id, days }] of expiryEntries(items).entries()) {
    const it = byId.get(id);
    const date = formatIsoDate(it.fields.expiry, it.type === 'card' ? 'month' : 'date', { fullYear: true });
    const when = days < 0 ? t('detail.expired', null, '期限切れ')
      : days === 0 ? t('dash.today', null, '本日まで') : t('detail.expiresIn', { days }, 'あと {days} 日');
    host.append(h('button', { class: 'sd-expiry-row', type: 'button', dataset: { id }, onclick: () => show(id, index) },
      tileEl(it), h('span', { class: 'grow sd-title' }, it.title || t('(無題)')), typeLabel(it.type),
      h('span', { class: 'sd-date' }, date), h('strong', { class: days < 0 ? 'sd-warn' : '' }, when), icon('chevRight', 14)));
  }
  if (!host.childElementCount) host.append(h('p', { class: 'sd-note' }, t('dash.none', null, '期限切れ・期限間近のアイテムはありません')));
}
