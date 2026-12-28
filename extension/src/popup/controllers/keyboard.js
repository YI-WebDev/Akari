import { typeOf, hasTemplate, fieldLabel } from '../../shared/item-types.js';
import { S, visibleItems, itemById, looseResults } from '../state.js';
import { editorOpen, requestClose } from '../views/editor.js';
import { closeGenerator, isGenOpen } from '../views/generator.js';
import { escapeSettings, isSettingsOpen } from '../views/settings.js';
import { escapeHealth, isHealthOpen } from '../views/health.js';
import { escapeTrash, isTrashOpen } from '../views/trash.js';
import { runToastAction, toastHasAction } from '../views/toast.js';
import { gateOpen } from '../views/lock.js';
import { askDelete, pickerConfirming, resetPicker, renderPicker } from '../views/picker.js';
import { MENUS, closeMenus, menuOpen, openMenuKey } from './menus.js';
import { setPicking, pick, pickAll } from './picking.js';
import { select, setQuery, flushTyping } from './view.js';
import { isComposing } from '../views/dom.js';
import { copyText } from './clipboard.js';

const $ = (id) => document.getElementById(id);


export function onKey(e) {
  if (isComposing(e)) return;
  if (S.phase !== 'main' || gateOpen()) return;
  const ae = document.activeElement;
  const typing = ae instanceof HTMLElement && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);
  const search = $('search');
  const withCommandKey = (key) => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === key;

  // Focus can move to a button or an editor input that implicitly submits
  // the form. Keep repeated newlines in multiline fields.
  if (e.key === 'Enter' && e.repeat) {
    if (!typing || ae?.matches('#editor input')) e.preventDefault();
    return;
  }
  if (e.key === 'Escape') {
    if (isGenOpen()) { closeGenerator(); e.preventDefault(); return; }
    if (isSettingsOpen()) { escapeSettings(); e.preventDefault(); return; }
    if (isHealthOpen()) { escapeHealth(); e.preventDefault(); return; }
    if (isTrashOpen()) { escapeTrash(); e.preventDefault(); return; }
    if (menuOpen()) {
      const which = openMenuKey();
      closeMenus();
      $(MENUS[which][0]).focus();
      e.preventDefault();
      return;
    }
    if (editorOpen()) {
      if (!e.defaultPrevented) requestClose();
      e.preventDefault();
      return;
    }
    if (S.picking && pickerConfirming()) { resetPicker(); renderPicker(); e.preventDefault(); return; }
    if (S.picking && !(ae === search && S.query)) { setPicking(false); e.preventDefault(); return; }
    if (S.query) { setQuery(''); e.preventDefault(); return; }
    if (typing) ae.blur();
    return;
  }
  if (withCommandKey('z') && !typing && toastHasAction()) {
    e.preventDefault();
    runToastAction();
    return;
  }
  if (isGenOpen() || isSettingsOpen() || isHealthOpen() || isTrashOpen() || menuOpen()) return;
  if (e.key === '/' && !typing) {
    e.preventDefault();
    search.focus();
    if (search instanceof HTMLInputElement) search.select();
    return;
  }
  if (editorOpen()) return;
  if (withCommandKey('a') && !typing) {
    e.preventDefault();
    pickAll(true);
    return;
  }
  if (S.picking && !typing) {
    if (e.key === ' ' && !(ae && ae.tagName === 'BUTTON')) {
      e.preventDefault();
      if (S.sel) pick(S.sel);
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      askDelete();
      return;
    }
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (typing && ae !== search) return;
    flushTyping();
    const v = visibleItems();
    if (!v.length) return;
    e.preventDefault();
    let i = v.findIndex((x) => x.id === S.sel);
    i = e.key === 'ArrowDown' ? Math.min(v.length - 1, i + 1) : Math.max(0, i - 1);
    select(v[i].id, { scroll: true });
    return;
  }
  if (e.key === 'Enter' && !e.defaultPrevented) copySelected(e, ae, typing, search);
}

/**
 * @param {KeyboardEvent} e
 * @param {Element | null} ae
 * @param {boolean} typing
 * @param {HTMLElement} search
 */
function copySelected(e, ae, typing, search) {
  if (typing && ae !== search) return;
  if (ae && (ae.tagName === 'BUTTON' || ae.tagName === 'A')) return;
  if (S.picking) return;
  flushTyping();
  if (!S.sel || !visibleItems().some((i) => i.id === S.sel)) return;
  if (looseResults() && ae === search) return;
  const target = primarySecret(itemById(S.sel));
  if (!target) return;
  e.preventDefault();
  if (typing) search.blur();
  copyText(target.field, target.value, target.opts);
}

function primarySecret(it) {
  if (!it) return null;
  if (it.type === 'login') return it.password ? { field: 'pass', value: it.password } : null;
  if (!hasTemplate(it.type)) return null;
  for (const fd of typeOf(it.type).fields) {
    const v = it.fields?.[fd.key];
    if (fd.kind !== 'secret' || !v) continue;
    const value = fd.format === 'card' ? String(v).replace(/\D/g, '') : String(v);
    return { field: fd.key, value, opts: { label: fieldLabel(it.type, fd.key), secret: true } };
  }
  return null;
}
