// Per-host differences the UI cannot hide behind chrome.* shims.
// The desktop shell sets globalThis.__akariPlatform before any module runs; it is read once, here.
// Not for background/: it touches document and navigator.clipboard.

const DOWNLOAD_URL_LIFETIME_MS = 4000;
const revokeTimers = new Map();

function revoke(url) {
  clearTimeout(revokeTimers.get(url));
  revokeTimers.delete(url);
  URL.revokeObjectURL(url);
}

export function revokeDownloads() {
  for (const url of [...revokeTimers.keys()]) revoke(url);
}

/** @type {import('./types').Platform} */
const extension = {
  kind: 'extension',
  can: Object.freeze({ autofill: true, passkeyPage: true, appFill: false, captureQr: true, startFromBackup: false }),
  async saveFile(name, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    revokeTimers.set(url, setTimeout(() => revoke(url), DOWNLOAD_URL_LIFETIME_MS));
    return true;
  },
  async copy(value) {
    await navigator.clipboard.writeText(value);
  },
  captureQr: () => chrome.tabs.captureVisibleTab(undefined, { format: 'png' }),
  startFromBackup: undefined,
  settingsPage: null,
  lockNote: () => null,
};

// name and desc are read each time they are shown, so the host can follow the UI language.
function settingsPageOf(page) {
  if (!page || typeof page !== 'object' || typeof page.open !== 'function') return null;
  const text = (key) => {
    try {
      const v = page[key];
      return typeof v === 'string' ? v : '';
    } catch {
      return '';
    }
  };
  return Object.freeze({
    get name() { return text('name'); },
    get desc() { return text('desc'); },
    open: (container) => page.open(container),
  });
}

function lockNoteOf(injected) {
  const fn = injected.lockNote;
  if (typeof fn !== 'function') return extension.lockNote;
  return () => {
    try {
      const v = fn.call(injected);
      return typeof v === 'string' && v.trim() ? v : null;
    } catch {
      return null;
    }
  };
}

/** @returns {import('./types').Platform} */
function build(injected) {
  if (!injected || typeof injected !== 'object' || injected.kind !== 'desktop') return extension;
  const given = injected.can && typeof injected.can === 'object' ? injected.can : {};
  const can = { ...extension.can };
  for (const k of Object.keys(extension.can)) if (typeof given[k] === 'boolean') can[k] = given[k];
  // Each method is read once, here, and called with the host object as `this`.
  const method = (k) => {
    const fn = injected[k];
    return typeof fn === 'function' ? (...args) => fn.apply(injected, args) : extension[k];
  };
  return {
    kind: 'desktop',
    can: Object.freeze(can),
    saveFile: method('saveFile'),
    copy: method('copy'),
    captureQr: method('captureQr'),
    startFromBackup: method('startFromBackup'),
    settingsPage: settingsPageOf(injected.settingsPage),
    lockNote: lockNoteOf(injected),
  };
}

export const platform = Object.freeze(build(globalThis.__akariPlatform));
