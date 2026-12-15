export const MSG = Object.freeze({
  VAULT_STATUS: 'vault/status',
  VAULT_SETUP: 'vault/setup',
  VAULT_UNLOCK: 'vault/unlock',
  VAULT_LOCK: 'vault/lock',
  VAULT_GET_ALL: 'vault/getAll',
  VAULT_SAVE_ITEM: 'vault/saveItem',
  VAULT_DELETE_ITEM: 'vault/deleteItem',
  VAULT_DELETE_ITEMS: 'vault/deleteItems',
  VAULT_RESTORE_ITEMS: 'vault/restoreItems',
  VAULT_PURGE_ITEMS: 'vault/purgeItems',
  VAULT_DELETE_PASSKEY: 'vault/deletePasskey',
  VAULT_LINK_APP: 'vault/linkApp',
  VAULT_UNLINK_APP: 'vault/unlinkApp',
  VAULT_PENDING_PASSWORD: 'vault/pendingPassword',
  VAULT_CHANGE_PASSWORD: 'vault/changePassword',
  VAULT_REMOVE_PASSWORD: 'vault/removePassword',
  VAULT_EXPORT: 'vault/export',
  VAULT_IMPORT: 'vault/import',
  VAULT_IMPORT_ITEMS: 'vault/importItems',
  VAULT_EXPORT_PLAIN: 'vault/exportPlain',
  VAULT_CREATE_VAULT: 'vault/createVault',
  VAULT_UPDATE_VAULT: 'vault/updateVault',
  VAULT_DELETE_VAULT: 'vault/deleteVault',
  VAULT_ADD_ATTACHMENT: 'vault/addAttachment',
  VAULT_GET_ATTACHMENT: 'vault/getAttachment',
  VAULT_SET_DEFAULT_EMAIL: 'vault/setDefaultEmail',

  BACKUP_STATUS: 'backup/status',
  BACKUP_SNOOZE: 'backup/snooze',
  BACKUP_RECORD: 'backup/record',

  SETTINGS_GET: 'settings/get',
  SETTINGS_SET: 'settings/set',
  SETTINGS_LANGUAGE: 'settings/language',

  CLIPBOARD_SCHEDULE_CLEAR: 'clipboard/scheduleClear',
  ACTIVITY_PING: 'activity/ping',

  AUTOFILL_MATCHES: 'autofill/matches',
  AUTOFILL_FILL: 'autofill/fill',
  AUTOFILL_PAGE_MATCHES: 'autofill/pageMatches',
  AUTOFILL_REQUEST_FILL: 'autofill/requestFill',
  AUTOFILL_OFFER_SAVE: 'autofill/offerSave',
  AUTOFILL_CONFIRM_SAVE: 'autofill/confirmSave',
  AUTOFILL_NOTE_USERNAME: 'autofill/noteUsername',
  AUTOFILL_SUGGEST_PASSWORD: 'autofill/suggestPassword',
  AUTOFILL_IDENTITIES: 'autofill/identities',
  AUTOFILL_REQUEST_IDENTITY: 'autofill/requestIdentity',
  AUTOFILL_PAGE_TOTP: 'autofill/pageTotp',
  AUTOFILL_REQUEST_TOTP: 'autofill/requestTotp',
  AUTOFILL_EMAILS: 'autofill/emails',
  AUTOFILL_REQUEST_EMAIL: 'autofill/requestEmail',
  AUTOFILL_DO_FILL: 'autofill/doFill',

  PASSKEY_CREATE: 'passkey/create',
  PASSKEY_GET: 'passkey/get',
  PASSKEY_REQUEST: 'passkey/request',
  PASSKEY_RESPOND: 'passkey/respond',
  PASSKEY_ASSERT: 'passkey/assert',
  PASSKEY_SAVE: 'passkey/save',
  PASSKEY_CANCEL: 'passkey/cancel',
  PASSKEY_VERIFY: 'passkey/verify',

  OFFSCREEN_CLEAR_CLIPBOARD: 'offscreen/clearClipboard',
});

export const ERR = Object.freeze({
  NOT_INITIALIZED: 'NOT_INITIALIZED',
  ALREADY_INITIALIZED: 'ALREADY_INITIALIZED',
  LOCKED: 'LOCKED',
  BAD_PASSWORD: 'BAD_PASSWORD',
  PASSWORD_CHANGED: 'PASSWORD_CHANGED',
  ALARM_UNAVAILABLE: 'ALARM_UNAVAILABLE',
  NOT_FOUND: 'NOT_FOUND',
  INVALID: 'INVALID',
  DOMAIN_MISMATCH: 'DOMAIN_MISMATCH',
  FORBIDDEN: 'FORBIDDEN',
  NOT_ALLOWED: 'NOT_ALLOWED',
  FALLBACK: 'FALLBACK',
  NOT_EMPTY: 'NOT_EMPTY',
  INTERNAL: 'INTERNAL',
  INVALID_STATE: 'INVALID_STATE',
  SECURITY: 'SECURITY',
  UV_REQUIRED: 'UV_REQUIRED',
  QUOTA: 'QUOTA',
  // The item changed since the caller read it (saveItem with expectedUpdatedAt). Added in 1.1; older callers never see it.
  CONFLICT: 'CONFLICT',
});

export const ATTACHMENT_LIMITS = Object.freeze({
  fileBytes: 5 * 1024 * 1024,
  perItem: 10,
  totalBytes: 32 * 1024 * 1024,
  name: 255,
});

/**
 * Messages that change the stored vault data. The popup shows "saving" while one is in flight (popup/state.js).
 * The one list of them: a new message that writes goes here.
 */
export const VAULT_WRITES = Object.freeze([
  MSG.VAULT_SAVE_ITEM, MSG.VAULT_DELETE_ITEM, MSG.VAULT_DELETE_ITEMS, MSG.VAULT_RESTORE_ITEMS, MSG.VAULT_PURGE_ITEMS,
  MSG.VAULT_DELETE_PASSKEY, MSG.VAULT_LINK_APP, MSG.VAULT_UNLINK_APP, MSG.VAULT_PENDING_PASSWORD, MSG.VAULT_ADD_ATTACHMENT,
  MSG.VAULT_IMPORT, MSG.VAULT_IMPORT_ITEMS, MSG.VAULT_CHANGE_PASSWORD, MSG.VAULT_REMOVE_PASSWORD,
  MSG.VAULT_CREATE_VAULT, MSG.VAULT_UPDATE_VAULT, MSG.VAULT_DELETE_VAULT, MSG.VAULT_SET_DEFAULT_EMAIL,
]);

/**
 * Messages that count as the user using Akari: they push the auto-lock back (background/vault-service.js).
 * Every write, plus the reads and settings a person does by hand. Status reads that pages poll are not here.
 */
export const USER_ACTIVITY = Object.freeze([
  ...VAULT_WRITES,
  MSG.VAULT_GET_ALL, MSG.VAULT_EXPORT, MSG.VAULT_EXPORT_PLAIN, MSG.SETTINGS_SET, MSG.ACTIVITY_PING,
  MSG.BACKUP_SNOOZE, MSG.BACKUP_RECORD,
]);

export const NEVER_LOCK = -1;

export const BACKUP_REMIND_DAYS = 30;
export const BACKUP_SNOOZE_DAYS = 7;

export const DEFAULT_SETTINGS = Object.freeze({
  autoLockMinutes: 15,
  clipboardClearSeconds: 30,
  language: 'auto',
  theme: 'dark',
});

export const VAULT_LIMITS = Object.freeze({ name: 40, count: 20 });

export const DEFAULT_VAULTS = Object.freeze([
  { id: 'personal', name: '個人', hue: 55 },
  { id: 'work', name: '仕事', hue: 255 },
  { id: 'family', name: '家族', hue: 150 },
]);
