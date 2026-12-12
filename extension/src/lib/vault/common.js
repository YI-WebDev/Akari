import { fromB64url } from '../../shared/bytes.js';
import { AkariError } from '../../shared/errors.js';
import { ERR } from '../../shared/messages.js';

/** @param {string} message @param {import('../../shared/errors.js').ErrorDetails} [details] */
export const invalid = (message, details) => new AkariError(ERR.INVALID, message, details);
/**
 * A plain object (not null, not an array). Values from messages and storage are checked with this before use.
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
export function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// Number.isInteger and friends as type guards, so the checks below them type-check on unknown input.
/**
 * Whether v is one of the strings in list.
 * @param {readonly string[]} list
 * @param {unknown} v
 * @returns {v is string}
 */
export function oneOf(list, v) { return typeof v === 'string' && list.includes(v); }

/** @param {unknown} v @returns {v is number} */
export function isInt(v) { return Number.isInteger(v); }
/** @param {unknown} v @returns {v is number} */
export function isSafeInt(v) { return Number.isSafeInteger(v); }
/** @param {unknown} v @returns {v is number} */
export function isFiniteNumber(v) { return Number.isFinite(v); }
export const isHue = (v) => Number.isInteger(v) && v >= 0 && v <= 359;
export const isBox = (b) => isObject(b) && typeof b.iv === 'string' && typeof b.ct === 'string';

export const clampTs = (v, fallback, nowMs) => (Number.isFinite(v) ? Math.min(Math.max(v, 0), nowMs) : fallback);

const B64URL = /^[A-Za-z0-9_-]+$/;
function b64urlLength(v) {
  if (typeof v !== 'string' || !B64URL.test(v)) return -1;
  try {
    return fromB64url(v).length;
  } catch {
    return -1;
  }
}
export const lengthIn = (v, min, max) => {
  const n = b64urlLength(v);
  return n >= min && n <= max;
};
export const MAX_VAULT_ID_LENGTH = 64;
