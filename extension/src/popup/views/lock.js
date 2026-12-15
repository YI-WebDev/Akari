import { MSG, ERR, NEVER_LOCK } from '../../shared/messages.js';
import { send } from '../../shared/api.js';
import { t } from '../../shared/i18n.js';
import { platform } from '../../shared/platform.js';
import { estimateStrength } from '../../lib/strength.js';
import { S, openingWarning, clearSecrets, endEpoch, setPhase, setPasswordless, isNewerData, newerDataText } from '../state.js';
import { h, clear, syncInert, icon } from './dom.js';
import { shake, wait, reducedMotion } from './fx.js';
import { setMeter } from './meter.js';

const $ = (id) => document.getElementById(id);
const KDF = 'PBKDF2-SHA256 600k';
const LINE_GAP = 220;
const GATE_FADE_MS = 220;
const FOCUS_DELAY_INSTANT_MS = 30;
const FOCUS_DELAY_AFTER_FADE_IN_MS = 200;
const LAST_LINE_PAUSE_MS = 300;
let hooks = { load: async () => 0, enter: () => {} };
let busy = false;
let bootGen = 0;

function idleHint() {
  const m = Number(S.settings.autoLockMinutes);
  if (m === NEVER_LOCK) return t('ひらいたあとは自動ではロックしません（鍵のボタンでロック）');
  if (m > 0) return t('{n} 分操作しないと自動でロックします', { n: m });
  return platform.kind === 'desktop' ? t('アプリを終了するとロックします') : t('ブラウザを閉じるとロックします');
}

// A desktop host can ask for a reason to unlock (filling another app); it replaces the idle hint.
const lockHint = () => platform.lockNote() ?? idleHint();

function status(el, text, { err = false, detail = '' } = {}) {
  clear(el);
  el.classList.toggle('err', err);
  el.append(text);
  if (detail) el.append(' ', h('span', { class: 'mono' }, detail));
}

export function gateOpen() {
  return $('gate').classList.contains('on');
}

export function setGateStatus(text, opts = {}) {
  status($($('gate').dataset.mode === 'setup' ? 'setupStatus' : 'lockStatus'), text, opts);
}

function bootClear() {
  bootGen++;
  clear($('bootLog'));
}

function bootLine(k, v, { running = false } = {}) {
  const tag = h('span', { class: 'boot-tag' }, running ? '[ .. ]' : '[ ok ]');
  const val = h('span', { class: 'boot-v' }, v);
  const line = h('div', { class: 'boot-line', dataset: { state: running ? 'run' : 'ok' } },
    tag, h('span', { class: 'boot-k' }, k), h('span', { class: 'boot-dots', 'aria-hidden': 'true' }), val);
  $('bootLog').append(line);
  return {
    done(value) {
      line.dataset.state = 'ok';
      tag.textContent = '[ ok ]';
      if (value != null) val.textContent = value;
    },
    remove: () => line.remove(),
  };
}

function bootQueue() {
  const gen = bootGen;
  let chain = Promise.resolve();
  let lastAt = performance.now();
  return (k, v) => {
    chain = chain.then(async () => {
      const left = LINE_GAP - (performance.now() - lastAt);
      if (left > 0) await wait(left);
      if (gen !== bootGen) return;
      bootLine(k, v);
      lastAt = performance.now();
    });
    return chain;
  };
}

const secs = (t0) => `${((performance.now() - t0) / 1000).toFixed(2)}s`;

function setRevealed(on) {
  const input = $('lockInput');
  const btn = $('lockReveal');
  input.type = on ? 'text' : 'password';
  input.classList.toggle('shown', on);
  btn.setAttribute('aria-pressed', String(on));
  const label = on ? t('パスワードを隠す') : t('パスワードを表示');
  btn.title = label;
  btn.setAttribute('aria-label', label);
  clear(btn);
  btn.append(icon(on ? 'eyeOff' : 'eye', 15));
}

function watchCaps(input, out) {
  const show = (on) => {
    if (on === !!out.firstChild) return;
    clear(out);
    if (on) out.append(h('span', { class: 'bang', 'aria-hidden': 'true' }, '!'), t('Caps Lock がオンです'));
  };
  const check = (e) => { if (typeof e.getModifierState === 'function') show(e.getModifierState('CapsLock')); };
  input.addEventListener('keydown', check);
  input.addEventListener('keyup', check);
  input.addEventListener('pointerdown', check);
  input.addEventListener('blur', () => show(false));
}

export function showGate(mode, { instant = false } = {}) {
  const gate = $('gate');
  gate.dataset.mode = mode;
  if (instant) gate.classList.add('instant');
  gate.classList.add('on');
  gate.setAttribute('aria-hidden', 'false');
  syncInert();
  if (instant) requestAnimationFrame(() => requestAnimationFrame(() => gate.classList.remove('instant')));
  busy = false;
  bootClear();
  for (const id of ['lockSubmit', 'setupSubmit', 'noPwCreate']) $(id)?.classList.remove('busy');
  for (const id of ['lockCaps', 'setupCaps']) clear($(id));
  showNoPassword(false);
  if (mode === 'lock' && S.passwordless) {
    $('lockInput').value = '';
    openWithoutPassword();
  } else if (mode === 'lock') {
    setRevealed(false);
    $('lockInput').value = '';
    $('lockInput').disabled = false;
    $('lockField').classList.remove('err');
    status($('lockStatus'), lockHint());
    const focusDelay = instant ? FOCUS_DELAY_INSTANT_MS : FOCUS_DELAY_AFTER_FADE_IN_MS;
    setTimeout(() => $('lockInput').focus(), focusDelay);
  } else {
    clearSetupPasswords();
    updateSetup();
    status($('setupStatus'), '');
    const focusDelay = instant ? FOCUS_DELAY_INSTANT_MS : FOCUS_DELAY_AFTER_FADE_IN_MS;
    setTimeout(() => $('setupPw').focus(), focusDelay);
  }
}

async function leave() {
  const gate = $('gate');
  hooks.enter();
  gate.classList.remove('on');
  gate.setAttribute('aria-hidden', 'true');
  syncInert();
  await wait(reducedMotion() ? 0 : GATE_FADE_MS);
  if (!gate.classList.contains('on')) bootClear();
}

async function unlock(e) {
  e.preventDefault();
  if (busy) return;
  const input = $('lockInput');
  const field = $('lockField');
  const st = $('lockStatus');
  const pw = input.value;
  if (!pw) {
    field.classList.add('err');
    status(st, t('パスワードを入力してください'), { err: true });
    shake(field);
    return;
  }
  busy = true;
  field.classList.remove('err');
  $('lockSubmit').classList.add('busy');
  setRevealed(false);
  input.blur();
  bootClear();
  status(st, t('認証しています…'));
  const derive = bootLine(t('鍵を導出'), KDF, { running: true });
  const t0 = performance.now();
  try {
    await send(MSG.VAULT_UNLOCK, { masterPassword: pw });
  } catch (err) {
    derive.remove();
    busy = false;
    $('lockSubmit').classList.remove('busy');
    field.classList.add('err');
    const why = err?.code === ERR.BAD_PASSWORD ? t('パスワードが違います')
      : isNewerData(err) ? newerDataText() : t('解除できませんでした。もう一度入力してください');
    status(st, why, { err: true });
    shake(field);
    input.select();
    input.focus();
    return;
  }
  input.value = '';
  derive.done(`${KDF} · ${secs(t0)}`);
  await finish(st, { created: false });
}

// The vault has no master password, so whatever locked it, it simply opens again.
async function openWithoutPassword() {
  if (busy) return;
  busy = true;
  const st = $('lockStatus');
  $('lockInput').disabled = true;
  $('lockSubmit').classList.add('busy');
  status(st, t('gate.opening', null, '保管庫をひらいています…'));
  try {
    await send(MSG.VAULT_UNLOCK, { masterPassword: '' });
  } catch (err) {
    busy = false;
    $('lockSubmit').classList.remove('busy');
    status(st, isNewerData(err) ? newerDataText() : t('保管庫を読み込めませんでした'), { err: true });
    return;
  }
  bootLine(t('gate.openKey', null, '鍵を読込'), t('gate.noPassword', null, 'パスワードなし'));
  await finish(st, { created: false });
}

async function finish(st, { created }) {
  const push = bootQueue();
  const token = S.epoch;
  let warning;
  let count = 0;
  try {
    count = await hooks.load({
      onDecrypted: (vaults) => push(created ? t('保管庫を作成') : t('保管庫を復号'),
        (created ? ['AES-256-GCM'] : []).concat(vaults.map((v) => v.name)).join(' · ')),
    });
    await push(t('アイテムを読込'), t('{n} 件', { n: count }));
    await wait(LAST_LINE_PAUSE_MS);
    warning = await openingWarning(token);
  } catch {
    warning = t('保管庫を読み込めませんでした');
    if ($('gate').dataset.mode === 'setup' && S.epoch === token) {
      try {
        await send(MSG.VAULT_LOCK);
        warning = t('保管庫を読み込めませんでした。マスターパスワードで解除してください');
      } catch {
        warning = t('ロックできませんでした。保管庫はまだひらいています');
      }
    }
  }
  if (warning) {
    endEpoch();
    clearSecrets();
    bootClear();
    busy = false;
    $('lockSubmit').classList.remove('busy');
    $('setupSubmit').classList.remove('busy');
    $('noPwCreate')?.classList.remove('busy');
    if ($('gate').dataset.mode === 'setup') {
      setPhase('locked');
      document.getElementById('app').dataset.phase = 'locked';
      showGate('lock');
      status($('lockStatus'), warning, { err: true });
      return;
    }
    status(st, warning, { err: true });
    return;
  }
  await leave();
  busy = false;
  $('lockSubmit').classList.remove('busy');
  $('setupSubmit').classList.remove('busy');
  $('noPwCreate')?.classList.remove('busy');
}

function clearSetupPasswords() {
  for (const id of ['setupPw', 'setupPw2']) {
    const input = $(id);
    if (input instanceof HTMLInputElement) input.value = '';
  }
}

function setupState() {
  const a = $('setupPw').value;
  const b = $('setupPw2').value;
  const st = estimateStrength(a);
  return { a, b, st, len: a.length >= 10, lv: st.level >= 2, match: !!a && a === b };
}

function updateSetup() {
  const { a, st, len, lv, match } = setupState();
  setMeter($('setupMeter'), a ? st : {});
  $('chkLen').classList.toggle('ok', len);
  $('chkLv').classList.toggle('ok', lv);
  $('chkMatch').classList.toggle('ok', match);
  $('setupSubmit').disabled = !(len && lv && match) || busy;
}

// The vault record can be committed before a later session or settings write fails.
async function recoverSetup() {
  let current;
  try {
    current = await send(MSG.VAULT_STATUS);
  } catch {
    // The setup form still shows the original failure if storage cannot be read either.
    return false;
  }
  if (!current.initialized) return false;
  clearSetupPasswords();
  setPasswordless(current.passwordless);
  setPhase('locked');
  document.getElementById('app').dataset.phase = 'locked';
  showGate('lock');
  if (!current.passwordless) status($('lockStatus'), t('保管庫は作成済みです。マスターパスワードを入力してください'));
  return true;
}

async function setup(e) {
  e.preventDefault();
  if (busy) return;
  const { a, len, lv, match } = setupState();
  const st = $('setupStatus');
  if (!(len && lv && match)) {
    status(st, !len ? t('10 文字以上にしてください') : !lv ? t('推測されやすいパスワードです。単語を足すか、記号や数字を混ぜてください') : t('2 回の入力が一致しません'), { err: true });
    shake($('setupForm'));
    return;
  }
  busy = true;
  $('setupSubmit').classList.add('busy');
  $('setupSubmit').disabled = true;
  // The other ways to start step aside while the vault is made: nothing to pick, and the
  // progress lines stay next to the form (and inside a 480px window).
  showAlt(false);
  bootClear();
  status(st, t('保管庫を作成しています…'));
  const derive = bootLine(t('鍵を導出'), KDF, { running: true });
  const t0 = performance.now();
  try {
    await send(MSG.VAULT_SETUP, { masterPassword: a });
  } catch (err) {
    derive.remove();
    if (await recoverSetup()) return;
    busy = false;
    $('setupSubmit').classList.remove('busy');
    showAlt(true);
    updateSetup();
    status(st, err?.code === ERR.ALREADY_INITIALIZED ? t('すでに作成されています。開き直してください') : t('作成できませんでした'), { err: true });
    return;
  }
  clearSetupPasswords();
  derive.done(`${KDF} · ${secs(t0)}`);
  await finish(st, { created: true });
}

function showNoPassword(open) {
  const box = $('noPwConfirm');
  if (!box) return;
  box.hidden = !open;
  for (const el of document.querySelectorAll('#gate .gate-setup:not(#noPwConfirm)')) el.hidden = open;
  clear($('noPwStatus'));
}

async function setupWithoutPassword() {
  if (busy) return;
  const st = $('noPwStatus');
  busy = true;
  $('noPwCreate').classList.add('busy');
  bootClear();
  status(st, t('保管庫を作成しています…'));
  const keyLine = bootLine(t('gate.makeKey', null, '鍵を生成'), t('gate.noPassword', null, 'パスワードなし'), { running: true });
  try {
    await send(MSG.VAULT_SETUP, { passwordless: true });
  } catch (err) {
    keyLine.remove();
    if (await recoverSetup()) return;
    busy = false;
    $('noPwCreate').classList.remove('busy');
    status(st, err?.code === ERR.ALREADY_INITIALIZED ? t('すでに作成されています。開き直してください') : t('作成できませんでした'), { err: true });
    return;
  }
  clearSetupPasswords();
  keyLine.done();
  await finish(st, { created: true });
}

function addNoPassword() {
  const warn = platform.kind === 'desktop'
    ? t('gate.noPwWarnDesktop', null,
      'パスワードなしで使うと、Akari はロックしません。この PC であなたの Windows アカウントを使える人なら誰でも、保管庫を見たり、パスワードを使ったりできます。保管庫のファイルも、手に入れた人なら読めます。あとから設定でマスターパスワードを付けられます。')
    : t('gate.noPwWarn', null,
      'パスワードなしで使うと、Akari はロックしません。この PC でブラウザを開ける人なら誰でも、保管庫を見たり、パスワードやパスキーを使ったりできます。保管庫のデータも、手に入れた人なら読めます。あとから設定でマスターパスワードを付けられます。');
  const open = altButton('noPwOpen', 'unlock', t('gate.noPwOpen', null, 'パスワードなしで使う'), t('gate.noPwHint', null, 'ロックしません'));
  const back = h('button', { id: 'noPwBack', class: 'btn-text', type: 'button' }, t('戻る'));
  const create = h('button', { id: 'noPwCreate', class: 'gate-go danger', type: 'button' }, t('gate.noPwCreate', null, 'パスワードなしで作成'));
  const box = h('div', { id: 'noPwConfirm', class: 'gate-form gate-setup gate-nopw', role: 'group', 'aria-labelledby': 'noPwTitle', hidden: true },
    h('div', { id: 'noPwTitle', class: 'gate-label' }, t('gate.noPwTitle', null, 'マスターパスワードなしで使う')),
    h('p', { id: 'noPwWarn', class: 'gate-note' }, h('span', { class: 'bang', 'aria-hidden': 'true' }, '!'), ' ', warn),
    h('div', { class: 'gate-row gate-nopw-row' }, back, create),
    h('div', { id: 'noPwStatus', class: 'gate-status', 'aria-live': 'polite' }));
  create.setAttribute('aria-describedby', 'noPwWarn');
  open.addEventListener('click', () => {
    if (busy) return;
    showNoPassword(true);
    back.focus();
  });
  back.addEventListener('click', () => {
    if (busy) return;
    showNoPassword(false);
    open.focus();
  });
  create.addEventListener('click', setupWithoutPassword);
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || busy) return;
    e.preventDefault();
    showNoPassword(false);
    open.focus();
  });
  altList().append(open);
  $('gateAltBox').after(box);
}

// The other ways to start sit together in one quiet list under the form, so they read as
// alternatives and never compete with "作成". Built on first use: the extension has one row,
// the desktop app two.
function altList() {
  const list = $('gateAlt');
  if (list) return list;
  const made = h('div', { id: 'gateAlt', class: 'gate-alt-list', role: 'group', 'aria-labelledby': 'gateAltHead' });
  $('setupForm').after(h('div', { id: 'gateAltBox', class: 'gate-alt gate-setup' },
    h('div', { id: 'gateAltHead', class: 'gate-alt-head' }, t('gate.altHead', null, 'ほかの始め方')), made));
  return made;
}

function showAlt(on) {
  const box = $('gateAltBox');
  if (box) box.hidden = !on;
}

function altButton(id, iconName, label, hint) {
  return h('button', { id, class: 'gate-alt-btn', type: 'button' },
    icon(iconName, 15),
    h('span', { class: 'gate-alt-label' }, label),
    hint ? h('span', { class: 'gate-alt-hint' }, hint) : null,
    icon('chevRight', 13));
}

export function initGate({ load, enter }) {
  hooks = { load, enter };
  const note = platform.kind === 'desktop' ? t('暗号化して、この PC の中だけに保存します') : t('暗号化して、このブラウザの中だけに保存します');
  $('gateVersion').textContent = note;
  try {
    $('gateVersion').textContent = `v${chrome.runtime.getManifest().version} · ${note}`;
  } catch { /* version label is cosmetic */ }
  $('lockForm').addEventListener('submit', unlock);
  $('lockReveal').addEventListener('pointerdown', (e) => e.preventDefault());
  $('lockReveal').addEventListener('click', () => {
    if (busy) return;
    setRevealed($('lockInput').type === 'password');
    $('lockInput').focus({ preventScroll: true });
  });
  watchCaps($('lockInput'), $('lockCaps'));
  watchCaps($('setupPw'), $('setupCaps'));
  watchCaps($('setupPw2'), $('setupCaps'));
  $('lockInput').addEventListener('input', () => {
    if ($('lockField').classList.contains('err')) {
      $('lockField').classList.remove('err');
      status($('lockStatus'), lockHint());
    }
  });
  $('setupForm').addEventListener('submit', setup);
  if (platform.can.startFromBackup) {
    // In the list of other ways to start, which is hidden on the lock screen like the rest of the setup UI (popup.css).
    const btn = altButton('gateBackup', 'import', t('Akari のバックアップから始める'));
    btn.addEventListener('click', async () => {
      if (busy) return;
      try {
        await platform.startFromBackup();
      } catch (err) {
        status($('setupStatus'), t('バックアップから始められませんでした'), { err: true, detail: err?.message || '' });
      }
    });
    altList().append(btn);
  }
  $('setupPw').addEventListener('input', updateSetup);
  $('setupPw2').addEventListener('input', updateSetup);
  addNoPassword();
}
