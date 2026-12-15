import { AkariError } from './errors.js';
import { ERR, MSG } from './messages.js';

export async function send(type, payload = {}) {
  let res;
  try {
    res = await chrome.runtime.sendMessage({ ...payload, type });
  } catch (e) {
    throw new AkariError('INTERNAL', e && e.message);
  }
  if (!res) throw new AkariError('INTERNAL', 'No response for ' + type);
  if (res.error?.code === ERR.ALARM_UNAVAILABLE && (type === MSG.VAULT_UNLOCK || type === MSG.VAULT_SETUP)) {
    // The password was verified. Status waits for the worker's single retry of the auto-lock alarm.
    const status = await send(MSG.VAULT_STATUS);
    if (status.initialized && !status.locked) return {};
  }
  if (!res.ok) throw new AkariError(res.error?.code || 'INTERNAL', res.error?.message, res.error?.details);
  return res.data;
}
