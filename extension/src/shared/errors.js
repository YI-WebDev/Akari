/**
 * Facts about an error that a caller may act on, beyond its code. Only these keys exist;
 * router.js forwards them to the sender as `error.details`, so they are part of the message contract
 * (docs/architecture/API-CONTRACTS.md). Never put secrets or user data here.
 * @typedef {{ newer?: true }} ErrorDetails
 *   newer — the data was written by a newer version of Akari (code INVALID).
 */

export class AkariError extends Error {
  /**
   * @param {import('./types').ErrorCode} code
   * @param {string} [message]
   * @param {ErrorDetails} [details]
   */
  constructor(code, message, details) {
    super(message || code);
    this.name = 'AkariError';
    this.code = code;
    /** @type {ErrorDetails | undefined} */
    this.details = details?.newer === true ? { newer: true } : undefined;
    // Kept for callers that read the flag directly (Akari Desktop's restore-core.js).
    if (this.details?.newer) this.newer = true;
  }
}
