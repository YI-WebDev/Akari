import { S, call } from '../state.js';
import { MSG } from '../../shared/messages.js';
import { t } from '../../shared/i18n.js';
import { platform } from '../../shared/platform.js';
import { toast, toastError } from '../views/toast.js';

// Copying a value and telling the user about it. Kept out of state.js, which holds state and does not show UI
// (ARCHITECTURE-RULES.md, state-no-ui).

const COPY_LABEL = { user: 'ユーザー名', pass: 'パスワード', totp: '認証コード', gen: '生成したパスワード' };

export async function copyText(field, value, { label = null, secret = null, success = null } = {}) {
  const sensitive = secret ?? field !== 'user';
  try {
    await platform.copy(value, { secret: sensitive });
  } catch {
    toastError(t('コピーできませんでした'));
    return false;
  }
  const secs = Number(S.settings.clipboardClearSeconds) || 0;
  const done = t('copy.done', { label: label != null ? label : t(COPY_LABEL[field]) }, '{label}をコピーしました');
  let sub = null;
  if (sensitive && secs > 0) {
    try {
      await call(MSG.CLIPBOARD_SCHEDULE_CLEAR, { seconds: secs });
      sub = t('{n}秒後にクリップボードから自動で消去します', { n: secs });
    } catch {
      toastError(done, t('自動消去を設定できませんでした'));
      return true;
    }
  }
  toast(success?.title ?? done, success?.sub ?? sub);
  return true;
}
