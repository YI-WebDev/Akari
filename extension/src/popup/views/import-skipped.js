import { t } from '../../shared/i18n.js';
import { h } from './dom.js';

const PAGE_SIZE = 10;

/** @type {Record<import('../../lib/import/attachments.js').SkipReason, () => string>} */
const reasons = {
  invalidName: () => t('ファイル名またはパスが無効です'),
  missing: () => t('書き出したデータにファイルが見つかりません'),
  noArchive: () => t('選んだファイルに添付の本体が含まれていません'),
  duplicate: () => t('ZIP 内に同じパスのファイルが複数あります'),
  conflict: () => t('同じファイルへの参照が競合しています'),
  unmatched: () => t('添付先のアイテムを特定できません'),
  trashed: () => t('ゴミ箱または削除済みのアイテムは取り込み対象外です'),
  excludedItem: () => t('元のアイテムが取り込み対象外です'),
  empty: () => t('ファイルが空です'),
  fileLimit: () => t('ファイルの容量が上限を超えています'),
  itemLimit: () => t('このアイテムの添付数が上限に達しました'),
  totalLimit: () => t('添付ファイルの合計容量が上限を超えます'),
  sizeMismatch: () => t('記録されたサイズとファイルのサイズが一致しません'),
  protected: () => t('保護された添付ファイルは読み込めません'),
  unreadable: () => t('ファイルを読み取れないか、展開できません'),
};

/** @param {import('../../lib/import/attachments.js').SkippedFile} file */
function fileRow(file) {
  return h('li', { tabindex: '-1' },
    h('div', null, h('bdi', { class: 'io-skipped-name' }, file.name || t('ファイル名不明')),
      file.title ? h('div', { class: 'io-skipped-item' }, t('アイテム名'), ' ', h('bdi', null, file.title)) : null),
    h('span', null, reasons[file.reason]()));
}

/** @param {import('../../lib/import/attachments.js').SkippedFile[] | undefined} files */
export function skippedFileDetails(files) {
  if (!files?.length) return null;
  const list = h('ul');
  const more = h('button', { class: 'btn-line btn-sm', type: 'button', hidden: true }, t('もっと見る'));
  const details = h('details', { class: 'io-skipped', 'data-f': '' },
    h('summary', null, t('対象外の添付ファイルを確認')), list, more);
  function appendPage() {
    const start = list.childElementCount;
    list.append(...files.slice(start, start + PAGE_SIZE).map(fileRow));
    more.hidden = list.childElementCount >= files.length;
    if (start) list.children[start].focus();
  }
  more.addEventListener('click', appendPage);
  details.addEventListener('toggle', () => {
    list.replaceChildren();
    if (details.open && details.isConnected) appendPage();
  });
  return details;
}
