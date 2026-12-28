// Types only: the contracts at Akari's boundaries, for the type check (tsconfig.json).
// The browser never loads this file. Modules refer to it from JSDoc:
//   /** @param {import('../shared/types').Settings} s */
// Runtime checks of stored and incoming data stay in the code (lib/vault/*, cleanSettings, checkRecord...):
// these types describe what those checks let through, they do not replace them.

import type { ERR, MSG } from './messages.js';

/** Every error code a handler may answer with (shared/messages.js ERR). */
export type ErrorCode = (typeof ERR)[keyof typeof ERR];

/** Every message type (shared/messages.js MSG). */
export type MessageType = (typeof MSG)[keyof typeof MSG];

/** The answer of every message handler, as router.js sends it. */
export type MessageResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ErrorCode; message: string; details?: import('./errors').ErrorDetails } };

/** Who may send a message (router.js register's `from`). */
export type SenderKind = 'extension' | 'content';

/** AES-GCM output, both parts base64. */
export interface Box {
  iv: string;
  ct: string;
}

/** The stored vault (storage key `akari.vault`). Only `version: 1` exists. */
export interface VaultRecord {
  version: 1;
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string };
  /** The data key, wrapped by the key derived from the master password (or the public NO_PASSWORD value). */
  wrappedKey: Box;
  /** VaultData, encrypted with the data key. */
  data: Box;
  /** Set only on a vault without a master password: open it with NO_PASSWORD. */
  passwordless?: true;
}

export interface VaultInfo {
  id: string;
  name: string;
  hue: number;
}

/** A file in vault/importItems. Only plaintext bytes (base64) and display data cross this boundary. */
export interface ImportFile {
  name: string;
  mime: string;
  data: string;
}

export interface ImportedItem {
  importFiles?: ImportFile[];
  [field: string]: unknown;
}

export interface FileImportCounts {
  attachments: number;
  duplicateAttachments: number;
  skippedAttachments: number;
}

/** One item, as lib/vault/items.js normalises it. Type-specific fields are left open on purpose. */
export interface Item {
  id: string;
  type: string;
  vault: string;
  title?: string;
  createdAt: number;
  updatedAt: number;
  [field: string]: unknown;
}

/** The decrypted contents of VaultRecord.data. */
export interface VaultData {
  schema: number;
  vaults: VaultInfo[];
  items: Item[];
  trash: Array<Item & { deletedAt: number }>;
  updatedAt: number;
  defaultEmail?: string;
}

/** Settings, as cleanSettings returns them. -1 is NEVER_LOCK. */
export interface Settings {
  autoLockMinutes: number;
  clipboardClearSeconds: number;
  language: 'auto' | 'ja' | 'en';
  theme: 'dark' | 'light' | 'auto';
}

/** The unlocked session the vault service keeps in memory. */
export interface UnlockedSession {
  dek: CryptoKey;
  data: VaultData;
  passwordless: boolean;
  generation: string;
  revision: string;
}

/** An Akari backup file (lib/vault/backup.js). */
export interface BackupFile {
  format: 'akari-backup';
  version: 1 | 2;
  exportedAt: string;
  vault: VaultRecord;
  attachments?: Record<string, Box>;
  settings?: Partial<Settings>;
}

/** chrome.storage.local / session as the vault service uses them (the desktop shim implements the same). */
export interface StorageArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

/** Desktop implements getKeys for local only. Older Chrome uses get(null) as its fallback. */
export type LocalStorageArea = StorageArea & (
  | { getKeys(): Promise<string[]> }
  | { getKeys?: undefined; get(keys: null): Promise<Record<string, unknown>> }
);

/**
 * What a host gives the UI (shared/platform.js). The extension has its own; Akari Desktop injects one as
 * globalThis.__akariPlatform before any module runs. Public contract: docs/architecture/API-CONTRACTS.md.
 */
export interface PlatformCaps {
  autofill: boolean;
  passkeyPage: boolean;
  appFill: boolean;
  captureQr: boolean;
  startFromBackup: boolean;
}
export interface PlatformSettingsPage {
  readonly name: string;
  readonly desc: string;
  open(container: HTMLElement): unknown;
}
export interface Platform {
  kind: 'extension' | 'desktop';
  can: Readonly<PlatformCaps>;
  saveFile(name: string, blob: Blob): Promise<boolean>;
  copy(value: string, opts?: { secret?: boolean }): Promise<void>;
  captureQr?: () => Promise<string>;
  startFromBackup?: (...args: any[]) => unknown;
  settingsPage: PlatformSettingsPage | null;
  lockNote(): string | null;
}

declare global {
  // IntersectionObserver v2 (Chromium): visibility tracking, used against clickjacking in content/shadow-ui.js.
  interface IntersectionObserverEntry { readonly isVisible?: boolean }
  interface IntersectionObserverInit { trackVisibility?: boolean; delay?: number }
}
