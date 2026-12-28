import { MSG, ERR, ATTACHMENT_LIMITS } from '../../shared/messages.js';
import { platform } from '../../shared/platform.js';
import { S, emit, call, errText, liveToken, live } from '../state.js';
import { h, clear, svgEl } from './dom.js';
import { shake, rise, reducedMotion } from './fx.js';
import { vaultColor } from './format.js';
import { toast } from './toast.js';
import { skippedFileDetails } from './import-skipped.js';
import { cmdLine, logLine, setTrail, arrowNav, setRoving, setBusy, goButton, sentenceWith } from './io.js';
import { t } from '../../shared/i18n.js';
import { MAX_BACKUP_VERSION, MAX_BACKUP_CHARS } from '../../lib/vault/backup.js';

const $ = (id) => document.getElementById(id);
const MB = 1024 * 1024;
const MAX_BYTES = 64 * MB;
const MAX_MESSAGE_BYTES = 64 * MB;
const BACKUP_MAX = MAX_BACKUP_CHARS;
const AKARI = Object.freeze({ id: 'akari', name: 'Akari バックアップ', exts: ['json'], own: true });
const STEPS = () => [t('読み込み元'), t('ファイル'), t('確認'), t('完了')];
const STEPS_BACKUP = () => [t('読み込み元'), t('ファイル'), t('完了')];

let lib = null;
let st = fresh();
let run = 0;
let hooks = { close: () => {} };
let lastId = null;

function fresh() {
  return { step: 'source', source: null, file: null, needs: null, parsed: null, vault: null, busy: false, els: {} };
}

const isImportPage = () => {
  const sheet = $('setSheet');
  return sheet.classList.contains('open') && sheet.dataset.page === 'import';
};

async function loadLib() {
  if (lib) return lib;
  const [index, model] = await Promise.all([import('../../lib/import/index.js'), import('../../lib/import/model.js')]);
  lib = { SOURCES: index.SOURCES, parseImport: index.parseImport, isPgp: model.isPgp, isZip: model.isZip };
  return lib;
}

const quote = (s) => (/[\s'"]/.test(s) ? `'${String(s).replace(/'/g, '')}'` : s);
const isImportError = (e) => e?.name === 'ImportError' && typeof e.code === 'string';
const sourceById = (id) => id === 'akari' ? AKARI : lib.SOURCES.find((s) => s.id === id);
const steps = () => (st.source?.own ? STEPS_BACKUP : STEPS)();

function wipeFile() {
  st.file?.bytes?.fill(0);
  st.file = null;
}

export function resetImport() {
  run++;
  wipeFile();
  if (st.parsed) st.parsed.items = null;
  st = fresh();
  clear($('importPage'));
  $('setSheet').classList.remove('dragging');
}

function go(step) {
  run++;
  st.step = step;
  st.busy = false;
}

function mount(stepIdx, kids) {
  const page = $('importPage');
  clear(page);
  page.append(...kids.filter(Boolean));
  page.scrollTop = 0;
  setTrail(steps(), stepIdx);
  rise(page, '[data-f]');
}

function foot(...kids) {
  return h('div', { class: 'io-foot', 'data-f': '' }, ...kids);
}

const backBtn = () => h('button', { class: 'btn-text', type: 'button', onclick: () => importBack() }, t('戻る'));

export const importDone = () => st.step === 'done';

export function importBack() {
  switch (st.step) {
    case 'file': renderSource(); return true;
    case 'review':
      if (st.parsed.needsOriginalZip) chooseSource(sourceById(st.parsed.source));
      else renderFile();
      return true;
    case 'done': renderSource(); return true;
    default: return false;
  }
}

export async function openImport({ focus = true } = {}) {
  resetImport();
  const my = run;
  if (!lib) {
    const line = logLine('run', t('読み込み元を準備中'));
    mount(0, [cmdLine('akari import'), line]);
    try {
      await loadLib();
    } catch {
      if (my === run) line.set('err', t('読み込み機能をひらけませんでした'));
      return;
    }
    if (my !== run || !isImportPage()) return;
  }
  renderSource({ focus });
}

function zipPicker() {
  const label = t('ZIPを選ぶ');
  const input = h('input', { id: 'impZip', type: 'file', accept: '.zip', hidden: true, 'aria-label': label });
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = '';
    if (file && input.isConnected) detectFile(file, { zipOnly: true });
  });
  return h('div', { class: 'io-zip', 'data-f': '' },
    h('p', { class: 'io-lead' }, t('ZIP を展開せずに選ぶと、読み込み元を自動で判定します。')),
    input, h('button', { class: 'btn-line btn-sm', type: 'button', onclick: () => input.click() }, label));
}

function renderSource({ focus = true } = {}) {
  go('source');
  wipeFile();
  st.source = null;
  st.parsed = null;
  st.needs = null;
  const all = [AKARI, ...lib.SOURCES];
  const grid = h('div', { class: 'src-grid', role: 'group', 'aria-label': t('読み込み元') });
  for (const s of all) {
    grid.append(h('button', {
      class: 'src' + (s.own ? ' own' : ''), type: 'button', tabindex: '-1', dataset: { id: s.id },
      'aria-label': t('{name}（{exts}）', { name: t(s.name), exts: s.exts.join(', ') }),
      onclick: () => chooseSource(s),
    }, h('span', { class: 'src-name' }, t(s.name)), h('span', { class: 'src-ext' }, s.exts.join(', '))));
  }
  arrowNav(grid, '.src', { grid: true });
  const buttons = [...grid.children];
  const cur = Math.max(0, all.findIndex((s) => s.id === lastId));
  setRoving(buttons, cur);
  const err = h('div', { class: 'field-err', role: 'alert' });
  st.els = { err };
  mount(0, [
    cmdLine('akari import --from'),
    zipPicker(),
    h('div', { class: 'src-wrap', 'data-f': '' }, grid,
      h('div', { class: 'drop-veil', 'aria-hidden': 'true' },
        h('span', null, h('span', { class: 'ps' }, '$ '), t('ドロップすると形式を判定して読み込みます'), h('span', { class: 'cursor' })))),
    err,
  ]);
  if (focus) buttons[cur].focus({ preventScroll: true });
}

function chooseSource(s) {
  st.source = s;
  lastId = s.id;
  renderFile();
}

function fileHint(source) {
  if (source.own) return t('読み込んだアイテムは、いまの保管庫に追加されます。');
  if (source.id === 'protonpass') return t('添付も移行するには「添付ファイルを含める」をオンにして書き出した ZIP を選んでください。');
  return t('取り込み結果を確認してから、書き出したファイルを削除してください。');
}

const upIcon = () => {
  const svg = svgEl('svg', { width: 18, height: 18, viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  svg.append(svgEl('path', { d: 'M12 16V4M7 9l5-5 5 5' }), svgEl('path', { d: 'M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3' }));
  return svg;
};

function renderFile({ focus = true } = {}) {
  go('file');
  wipeFile();
  st.parsed = null;
  st.needs = null;
  const s = st.source;
  const backup = !!s.own;
  const exts = s.exts.map((x) => '.' + x);
  const what = backup ? t('Akari で書き出したバックアップ')
    : s.id === 'pgp' ? t('PGP で暗号化したエクスポート')
      : s.id === 'generic' ? t('ほかのアプリから書き出した CSV')
        : t('{name} から書き出したファイル', { name: s.name });
  const els = {};
  els.input = h('input', { id: 'impFile', type: 'file', accept: exts.join(','), 'aria-describedby': 'impDropSub' });
  els.input.addEventListener('change', () => {
    const f = els.input.files?.[0];
    els.input.value = '';
    if (f) takeFile(f);
  });
  els.name = h('span', { class: 'drop-name' }, t('ファイルを選ぶ…'));
  els.drop = h('label', { class: 'drop', 'data-f': '' },
    els.input,
    h('span', { class: 'drop-ico', 'aria-hidden': 'true' }, upIcon()),
    h('span', { class: 'drop-text' },
      h('span', { class: 'drop-main' }, h('span', { class: 'ps', 'aria-hidden': 'true' }, '$ '), els.name),
      h('span', { id: 'impDropSub', class: 'drop-sub' }, `${exts.join(' ')} · ${what} · ${t('ここにドロップしても読み込めます')}`)));
  els.log = h('div', { class: 'io-log', 'aria-live': 'polite' });

  els.pwLabel = h('label', { class: 'io-k', for: 'impPw' }, backup ? t('マスターパスワード') : t('パスワード'));
  els.pw = h('input', { id: 'impPw', type: 'password', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'impPwHint' });
  els.pwField = h('div', { class: 'field io-field' }, els.pw);
  els.pwGo = goButton(backup ? t('読み込む') : t('開く'), { type: 'submit', class: 'btn-primary btn-sm' });
  els.pwHint = h('div', { id: 'impPwHint', class: 'io-hint' },
    backup ? t('バックアップを書き出したときの Akari のマスターパスワード') : '');
  els.form = h('form', { class: 'io-pass', novalidate: true, hidden: !backup, 'data-f': '' },
    els.pwLabel, els.pwField, els.pwGo, els.pwHint);
  els.form.addEventListener('submit', (e) => { e.preventDefault(); submitPassword(); });
  els.pw.addEventListener('input', () => {
    els.pwField.classList.remove('err');
    if (!st.busy) els.err.textContent = '';
  });
  els.err = h('div', { class: 'field-err', role: 'alert' });
  els.cmd = cmdLine(backup ? 'akari import --backup' : `akari import --from ${s.id}`);
  const notes = h('ul', { class: 'io-notes', 'data-f': '' },
    h('li', null, t('ファイルはこの端末の中だけで読み取ります。どこにも送信しません。')),
    h('li', null, fileHint(s)));
  st.els = els;
  mount(1, [els.cmd, els.drop, els.log, els.form, notes, foot(backBtn(), els.err)]);
  if (focus) els.input.focus({ preventScroll: true });
}

function setCmd(text) {
  st.els.cmd?.querySelector('.io-cmd-text')?.replaceChildren(text);
}

function fail(msg, el) {
  if (!st.els.err) return;
  st.els.err.textContent = msg;
  if (el) shake(el);
}

async function takeFile(f) {
  if (st.step !== 'file' || st.busy) return;
  const limit = st.source.own ? BACKUP_MAX : MAX_BYTES;
  if (f.size > limit) return fail(t('ファイルが大きすぎます（{n} MB まで）', { n: limit / MB }), st.els.drop);
  if (!f.size) return fail(t('空のファイルです'), st.els.drop);
  const my = ++run;
  const token = liveToken();
  let bytes;
  try {
    bytes = new Uint8Array(await f.arrayBuffer());
  } catch {
    if (my === run) fail(t('ファイルを読めませんでした'), st.els.drop);
    return;
  }
  if (my !== run || !live(token)) { bytes.fill(0); return; }
  acceptBytes(f.name, bytes);
}

function acceptBytes(name, bytes) {
  const { els } = st;
  wipeFile();
  st.file = { name, bytes };
  st.needs = null;
  els.err.textContent = '';
  els.name.textContent = name;
  els.drop.classList.add('has-file');
  setCmd(st.source.own ? `akari import --backup ${quote(name)}` : `akari import --from ${st.source.id} ${quote(name)}`);
  if (st.source.own) {
    els.log.replaceChildren(logLine('ok', t('ファイルを選択'), `${name} · ${kb(bytes.length)}`));
    els.pw.focus();
    return;
  }
  els.form.hidden = true;
  parse();
}

const kb = (n) => (n < 1024 ? `${n} B` : n < MB ? `${(n / 1024).toFixed(1)} KB` : `${(n / MB).toFixed(1)} MB`);

async function parse(password) {
  const my = run;
  const token = liveToken();
  const { els } = st;
  st.busy = true;
  els.err.textContent = '';
  els.pwField.classList.remove('err');
  if (password) setBusy(els.pwGo, true);
  els.log.replaceChildren(logLine('run', password ? t('復号・解析中') : t('解析中'), st.file.name));
  const t0 = performance.now();
  try {
    const out = await lib.parseImport({
      source: st.source.id,
      file: { name: st.file.name, bytes: st.file.bytes },
      ...(password ? { password } : {}),
    });
    if (my !== run || !live(token)) return;
    out.ms = performance.now() - t0;
    out.fileName = st.file.name;
    wipeFile();
    st.parsed = out;
    renderReview();
  } catch (e) {
    if (my !== run || !live(token)) return;
    handleParseError(e);
  }
}

function handleParseError(e) {
  const { els } = st;
  st.busy = false;
  setBusy(els.pwGo, false);
  const code = isImportError(e) ? e.code : '';
  if (code === 'NEEDS_PASSWORD') return askPassword(e.message);
  if (code === 'BAD_PASSWORD') return askPassword(null, { wrong: true });
  if (code === 'EMPTY' && e.zipSource) {
    chooseSource(sourceById(e.zipSource));
    return fail(e.message, st.els.drop);
  }
  els.log.replaceChildren(logLine('err', t('読み込めませんでした'), st.file.name));
  fail(code && e.message ? e.message : t('このファイルを読み込めませんでした。読み込み元と形式を確認してください'), els.drop);
}

function askPassword(hint, { wrong = false } = {}) {
  const { els } = st;
  const pgp = st.source.id === 'protonpass' || lib.isPgp(st.file.bytes);
  st.needs = pgp ? 'passphrase' : 'password';
  els.pwLabel.textContent = pgp ? t('パスフレーズ') : t('パスワード');
  els.pw.placeholder = pgp ? t('PGP のパスフレーズ') : t('書き出すときに設定したパスワード');
  if (hint) els.pwHint.textContent = hint;
  else if (!els.pwHint.textContent) els.pwHint.textContent = pgp ? t('PGP で暗号化されたファイルです。') : t('パスワードで保護されたファイルです。');
  const wasHidden = els.form.hidden;
  els.form.hidden = false;
  els.log.replaceChildren(logLine('ask', pgp ? t('パスフレーズが必要です') : t('パスワードが必要です'), st.file.name));
  if (wasHidden && !reducedMotion()) {
    els.form.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }],
      { duration: 280, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
  if (wrong) {
    els.pwField.classList.add('err');
    fail(pgp ? t('パスフレーズが違います') : t('パスワードが違います'), els.pwField);
    els.pw.select();
  }
  els.pw.focus();
}

function submitPassword() {
  if (st.busy) return;
  const { els } = st;
  if (!st.file) {
    fail(t('ファイルを選んでください'), els.drop);
    els.input.focus();
    return;
  }
  const v = els.pw.value;
  if (!v) {
    els.pwField.classList.add('err');
    fail(st.source.own ? t('バックアップのマスターパスワードを入力してください')
      : st.needs === 'passphrase' ? t('パスフレーズを入力してください') : t('パスワードを入力してください'), els.pwField);
    els.pw.focus();
    return;
  }
  if (st.source.own) importBackup(v);
  else parse(v);
}

const BACKUP_HEAD = /^\s*\{\s*"format"\s*:\s*"akari-backup"/;
const looksLikeBackup = (bytes) => BACKUP_HEAD.test(new TextDecoder().decode(bytes.subarray(0, 256)));

async function importBackup(pw) {
  const { els } = st;
  let json;
  let version;
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(st.file.bytes);
    const head = JSON.parse(json);
    if (head?.format !== 'akari-backup') throw new Error('format');
    version = head.version;
  } catch {
    fail(t('Akari のバックアップファイルではありません'), els.drop);
    return;
  }
  if (Number.isInteger(version) && version > MAX_BACKUP_VERSION) {
    fail(t('新しい版の Akari で書き出されたバックアップです。Akari を更新してください'), els.drop);
    return;
  }
  const my = run;
  const token = liveToken();
  const name = st.file.name;
  st.busy = true;
  setBusy(els.pwGo, true);
  els.err.textContent = '';
  els.log.replaceChildren(logLine('run', t('復号・読み込み中'), name));
  try {
    const res = await call(MSG.VAULT_IMPORT, { json, masterPassword: pw });
    if (!live(token)) return;
    emit('reload');
    const count = res?.count ?? 0;
    const skipped = Number(res?.skippedAttachments) || 0;
    const skippedItems = Number(res?.skippedItems) || 0;
    if (my !== run) {
      toast(t('{n} 件を読み込みました', { n: count }), skippedSummary(skippedItems, skipped) || name);
      return;
    }
    renderDone({ backup: true, count, skipped, skippedItems, name });
  } catch (e) {
    if (!live(token) || my !== run) return;
    st.busy = false;
    setBusy(els.pwGo, false);
    els.log.replaceChildren(logLine('ok', t('ファイルを選択'), `${name} · ${kb(st.file?.bytes.length || 0)}`));
    if (e?.code === ERR.BAD_PASSWORD) {
      els.pwField.classList.add('err');
      fail(t('バックアップのパスワードが違います'), els.pwField);
      els.pw.select();
      els.pw.focus();
    } else if (e?.code === ERR.INVALID) fail(t('バックアップファイルを読み込めませんでした'));
    else fail(t('読み込めませんでした（{why}）', { why: errText(e) }));
  }
}

async function identifySource(bytes) {
  if (looksLikeBackup(bytes)) return 'akari';
  if (lib.isPgp(bytes)) return 'pgp';
  const { detectSource } = await import('../../lib/import/detect.js');
  return detectSource({ bytes });
}

async function detectFile(f, { zipOnly = false } = {}) {
  // A new selection supersedes pending reads, even if the new file is invalid.
  const my = ++run;
  st.els.err.textContent = '';
  if (f.size > MAX_BYTES) return fail(t('ファイルが大きすぎます（{n} MB まで）', { n: MAX_BYTES / MB }));
  const token = liveToken();
  const current = () => my === run && live(token);
  let bytes;
  let id = null;
  let reason = '';
  try {
    bytes = new Uint8Array(await f.arrayBuffer());
    if (!current()) { bytes.fill(0); return; }
    if (zipOnly && !lib.isZip(bytes)) reason = t('ZIP ファイルを読み取れません。書き出した ZIP を選んでください。');
    else id = await identifySource(bytes);
  } catch (e) {
    if (isImportError(e)) reason = e.message;
  }
  if (!current()) { bytes?.fill(0); return; }
  const s = sourceById(id);
  if (!s || !bytes) {
    bytes?.fill(0);
    fail(reason || t('ファイルの形式が分かりませんでした。読み込み元を選んでください'));
    return;
  }
  if (f.size > (s.own ? BACKUP_MAX : MAX_BYTES)) { bytes.fill(0); return fail(t('ファイルが大きすぎます')); }
  st.source = s;
  lastId = s.id;
  renderFile({ focus: false });
  acceptBytes(f.name, bytes);
}

function countOf(items, skipped) {
  const n = { login: 0, note: 0, totp: 0, passkey: 0, files: 0, skipped: Number(skipped) || 0 };
  for (const it of items) {
    if (it.type === 'note') n.note++;
    else n.login++;
    if (it.totp) n.totp++;
    n.passkey += Array.isArray(it.passkeys) ? it.passkeys.length : 0;
    n.files += it.importFiles?.length || 0;
  }
  return n;
}

function defaultVault() {
  if (st.vault && S.vaults.some((v) => v.id === st.vault)) return st.vault;
  if (S.vault !== 'all' && S.vaults.some((v) => v.id === S.vault)) return S.vault;
  return S.vaults[0]?.id || 'personal';
}

// Count the UTF-8 JSON payload one item at a time, without a second copy of the entire vault.
function importItemsBytes(items) {
  if (platform.kind !== 'extension') return 0;
  const encoder = new TextEncoder();
  let bytes = Math.max(0, items.length - 1); // commas between items
  for (const item of items) {
    bytes += encoder.encode(JSON.stringify(item)).byteLength;
    if (bytes > MAX_MESSAGE_BYTES) break;
  }
  return bytes;
}

function checkMessageSize(itemBytes) {
  if (!itemBytes || st.busy) return;
  const envelope = JSON.stringify({ items: [], vault: st.vault, type: MSG.VAULT_IMPORT_ITEMS });
  const tooLarge = itemBytes + new TextEncoder().encode(envelope).byteLength > MAX_MESSAGE_BYTES;
  if (tooLarge || st.els.go.disabled) {
    st.els.go.disabled = tooLarge;
    st.els.err.textContent = tooLarge
      ? t('Chrome の送信上限（64 MiB）を超えます。移行元でデータを分けて書き出し、1 つずつ選んでください。') : '';
  }
}

function vaultPicker(itemBytes) {
  st.vault = defaultVault();
  const group = h('div', { class: 'vault-pick', role: 'radiogroup', 'aria-labelledby': 'impVaultK' });
  const sync = () => {
    const chips = [...group.children];
    chips.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.vault === st.vault)));
    setRoving(chips, Math.max(0, chips.findIndex((b) => b.dataset.vault === st.vault)));
    setCmd(reviewCmd());
    checkMessageSize(itemBytes);
  };
  for (const v of S.vaults) {
    group.append(h('button', {
      class: 'vault-chip', type: 'button', role: 'radio', dataset: { vault: v.id },
      onclick: () => { if (!st.busy) { st.vault = v.id; sync(); } },
    }, h('span', { class: 'swatch', vars: { '--sw': vaultColor(v.hue) } }), v.name));
  }
  arrowNav(group, '.vault-chip', { onMove: (b) => b.click() });
  sync();
  return group;
}

const vaultArg = (id) => quote(S.vaults.find((v) => v.id === id)?.name || id);
function attachmentHint(p) {
  if (p.needsOriginalZip) return t('添付ファイルも取り込むには、元の ZIP を展開せずに選んでください。');
  return t('import.attachmentLimits', {
    size: ATTACHMENT_LIMITS.fileBytes / MB, count: ATTACHMENT_LIMITS.perItem, total: ATTACHMENT_LIMITS.totalBytes / MB,
  }, '添付は 1 ファイル {size} MiB、1 アイテム {count} 個、全体で {total} MiB までです。既存のアイテムにも未登録のファイルを追加します。');
}

const reviewCmd = () => `akari import --from ${st.parsed.source} ${quote(st.parsed.fileName)} --vault ${vaultArg(st.vault)} --dry-run`;

function renderReview({ focus = true } = {}) {
  go('review');
  const p = st.parsed;
  const items = p.items;
  const n = countOf(items, p.skipped);
  const hasFiles = n.files || p.skippedAttachments;
  const stat = (k, v, cls = '') => h('div', { class: `stat ${cls}${v ? '' : ' zero'}` },
    h('div', { class: 'stat-k' }, k), h('div', { class: 'stat-v' }, String(v)));
  const stats = h('div', { class: 'stats io-stats', role: 'group', 'aria-label': t('読み込む内容'), 'data-f': '' },
    stat(t('ログイン'), n.login), stat(t('ノート'), n.note), stat(t('認証コード'), n.totp), stat(t('パスキー'), n.passkey),
    hasFiles ? stat(t('attach.title', null, '添付ファイル'), n.files) : null,
    stat(hasFiles ? t('除外アイテム') : t('スキップ'), n.skipped, 'skip'));

  const warnings = (Array.isArray(p.warnings) ? p.warnings : []).filter(Boolean).slice(0, 100);
  const warnBox = warnings.length
    ? h('ul', { class: 'io-warns', 'aria-label': t('注意'), tabindex: '0', 'data-f': '' }, warnings.map((w) => h('li', null, String(w))))
    : null;

  const titles = items.slice(0, 4).map((it) => h('span', { class: 'io-title', title: it.title || '' }, it.title || t('（無題）')));
  const more = items.length - titles.length;
  const sample = h('div', { class: 'io-row', 'data-f': '' },
    h('span', { class: 'io-k' }, t('例')),
    h('div', { class: 'io-sample' }, h('div', { class: 'io-titles' }, titles), more > 0 ? h('span', { class: 'io-more' }, t('ほか {n} 件', { n: more })) : null));

  const err = h('div', { class: 'field-err', role: 'alert' });
  const goBtn = goButton(t('{n} 件を取り込む', { n: items.length }), { onclick: doImport });
  const cmd = cmdLine('');
  st.els = { err, go: goBtn, cmd };
  const picker = vaultPicker(importItemsBytes(items));
  const back = backBtn();
  mount(2, [
    cmd,
    h('div', { class: 'io-log', 'data-f': '' },
      logLine('ok', t('{n} 件を解析', { n: items.length }), `${p.fileName} · ${(p.ms / 1000).toFixed(2)}s`)),
    stats,
    hasFiles ? h('p', { class: 'io-note', 'data-f': '' }, attachmentHint(p)) : null,
    warnBox,
    skippedFileDetails(p.skippedFiles),
    h('div', { class: 'io-row', 'data-f': '' }, h('span', { id: 'impVaultK', class: 'io-k' }, t('vaults.label', null, '保管庫')), picker),
    sample,
    foot(back, err, goBtn),
  ]);
  if (focus) (goBtn.disabled ? back : goBtn).focus({ preventScroll: true });
}

function importResult(res, parsed) {
  return {
    added: Number(res?.added) || 0, duplicates: Number(res?.duplicates) || 0,
    invalid: Number(res?.invalid) || 0, passkeys: Number(res?.passkeys) || 0,
    attachments: Number(res?.attachments) || 0, duplicateAttachments: Number(res?.duplicateAttachments) || 0,
    skippedAttachments: (Number(res?.skippedAttachments) || 0) + (parsed.skippedAttachments || 0),
    skippedItems: parsed.skipped || 0,
  };
}

async function doImport() {
  if (st.busy || !st.parsed?.items || st.els.go.disabled) return;
  const my = run;
  const token = liveToken();
  const { els } = st;
  const parsed = st.parsed;
  const { items, fileName: name, source } = parsed;
  const vault = st.vault;
  st.busy = true;
  els.err.textContent = '';
  setBusy(els.go, true);
  try {
    const res = await call(MSG.VAULT_IMPORT_ITEMS, { items, vault });
    if (!live(token)) return;
    if (st.parsed && my === run) st.parsed.items = null;
    emit('reload');
    const r = importResult(res, parsed);
    if (my !== run) {
      toast(resultText(r), skippedSummary(r.skippedItems, r.skippedAttachments) ||
        (r.invalid ? fileNotice(r) : t('取り込み結果を確認してから、書き出したファイルを削除してください。')));
      return;
    }
    renderDone({ ...r, vault, name, source });
  } catch (e) {
    if (!live(token) || my !== run) return;
    st.busy = false;
    setBusy(els.go, false);
    els.err.textContent = t('取り込めませんでした（{why}）', { why: errText(e) });
  }
}

const skippedText = (n) => t('import.skippedAttachments', { n }, '添付ファイル {n} 件は読み込みませんでした');
const skippedItemsText = (n) => t('import.skippedItems', { n }, 'アイテム {n} 件は読み込めませんでした');

function skippedSummary(items, attachments) {
  return [items && skippedItemsText(items), attachments && skippedText(attachments)].filter(Boolean).join(' · ');
}

export const resultText = (r) => t('{n} 件を追加 · 重複 {dup} · 無効 {bad}', { n: r.added, dup: r.duplicates, bad: r.invalid })
  + (r.passkeys ? ' · ' + t('パスキー {n}', { n: r.passkeys }) : '');

function fileNotice(r) {
  if (r.skippedAttachments || r.skippedItems || r.invalid) return t('取り込めなかったデータを確認するまで、元のファイルを安全な場所に保管してください。');
  if (r.attachments || r.duplicateAttachments) return t('元のファイルには暗号化されていない添付ファイルが含まれる場合があります。');
  return t('元のファイルに暗号化されていないパスワードが残る場合があります。ごみ箱も空にしてください。');
}

function importReport(r, vaultName) {
  const partial = r.skippedAttachments || r.skippedItems || r.invalid;
  const title = partial ? t('「{name}」の一部を取り込めませんでした。') : t('取り込み結果を確認してから「{name}」を削除してください。');
  return [
    cmdLine(`akari import --from ${r.source} ${quote(r.name)} --vault ${vaultArg(r.vault)}`),
    h('div', { class: 'io-log io-result', role: 'status', 'data-f': '' },
      logLine('ok', resultText(r), t('保管庫: {name}', { name: vaultName })),
      r.skippedItems ? logLine('skip', skippedItemsText(r.skippedItems)) : null,
      r.attachments ? logLine('ok', t('添付ファイル {n} 件を追加', { n: r.attachments })) : null,
      r.duplicateAttachments ? logLine('ok', t('添付ファイル {n} 件は追加済み', { n: r.duplicateAttachments })) : null,
      r.skippedAttachments ? logLine('skip', skippedText(r.skippedAttachments)) : null),
    h('div', { class: 'io-alert', role: 'note', 'data-f': '' },
      h('span', { class: 'bang', 'aria-hidden': 'true' }, '!'),
      h('div', null,
        h('div', { class: 'io-alert-title' }, ...sentenceWith(title, 'name', h('b', null, r.name))),
        h('div', null, fileNotice(r)))),
  ];
}

function renderDone(r) {
  go('done');
  st.parsed = null;
  wipeFile();
  const vaultName = S.vaults.find((v) => v.id === r.vault)?.name || r.vault || '';
  const close = goButton(t('閉じる'), { onclick: () => hooks.close() });
  const again = h('button', { class: 'btn-line', type: 'button', onclick: () => renderSource() }, t('続けて読み込む'));
  let body;
  if (r.backup) {
    body = [
      cmdLine(`akari import --backup ${quote(r.name)}`),
      h('div', { class: 'io-log', 'data-f': '' }, logLine('ok', t('{n} 件を読み込みました', { n: r.count }), r.name),
        r.skippedItems > 0 ? logLine('skip', skippedItemsText(r.skippedItems), t('import.skippedItemsWhy', null, 'このバージョンの Akari では読めない形式です')) : null,
        r.skipped > 0 ? logLine('skip', skippedText(r.skipped), t('import.skippedWhy', null, 'データがないか、容量の上限を超えます')) : null),
      h('p', { class: 'io-note', 'data-f': '' }, t('バックアップのアイテムを、いまの保管庫に追加しました。バックアップのファイルは暗号化されたままです。')),
    ];
  } else {
    body = importReport(r, vaultName);
  }
  st.els = {};
  mount(steps().length - 1, [...body, foot(again, h('span', { class: 'grow' }), close)]);
  close.focus({ preventScroll: true });
}

export function initImport({ close }) {
  hooks = { close };
  const sheet = $('setSheet');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const accepting = () => isImportPage() && !!lib && !st.busy && (st.step === 'source' || st.step === 'file');
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || e.defaultPrevented) return;
    e.preventDefault();
    if (!accepting() || !sheet.contains(e.target)) e.dataTransfer.dropEffect = 'none';
  });
  window.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });
  sheet.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || !accepting()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    sheet.classList.add('dragging');
  });
  sheet.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget || !sheet.contains(e.relatedTarget)) sheet.classList.remove('dragging');
  });
  sheet.addEventListener('drop', (e) => {
    sheet.classList.remove('dragging');
    if (!hasFiles(e) || !accepting()) return;
    e.preventDefault();
    const f = e.dataTransfer.files?.[0];
    if (!f) return;
    if (st.step === 'source') detectFile(f);
    else takeFile(f);
  });
}
