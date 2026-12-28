import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// A small stand-in for the browser, enough to run content/shadow-ui.js and content/menu-view.js under node --test.
// It does not lay anything out and does not move focus: Tab, Space on a checkbox and real clicks are in tests/e2e/menu-view.test.js.

const CONTENT = new URL('../../extension/src/content/', import.meta.url);

class Style {
  #props = new Map();
  setProperty(name, value) { this.#props.set(name, String(value)); }
  getPropertyValue(name) { return this.#props.get(name) ?? ''; }
}

class El {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.className = '';
    this.childNodes = [];
    this.parentNode = null;
    this.attrs = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.style = new Style();
    this.opacity = '1';
  }
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      toggle: (c, on) => {
        const next = list().filter((x) => x !== c);
        if (on) next.push(c);
        this.className = next.join(' ');
        return !!on;
      },
    };
  }
  get children() { return this.childNodes.filter((n) => n instanceof El); }
  get childElementCount() { return this.children.length; }
  get parentElement() { return this.parentNode instanceof El && !this.parentNode.host ? this.parentNode : null; }
  get isConnected() {
    for (let n = this; n; n = n.parentNode || n.host) if (n === this.ownerDocument.documentElement) return true;
    return false;
  }
  get textContent() { return this.childNodes.map((n) => (typeof n === 'string' ? n : n.textContent)).join(''); }
  set textContent(text) { this.replaceChildren(...(text === '' ? [] : [String(text)])); }
  #take(node) {
    if (node instanceof El) {
      node.remove();
      node.parentNode = this;
    }
    return node instanceof El ? node : String(node);
  }
  append(...nodes) { for (const n of nodes) this.childNodes.push(this.#take(n)); }
  appendChild(node) { this.append(node); return node; }
  insertBefore(node, ref) {
    const taken = this.#take(node);
    const at = this.childNodes.indexOf(ref);
    if (at < 0) throw new Error('insertBefore: the reference node is not a child');
    this.childNodes.splice(at, 0, taken);
    return node;
  }
  remove() {
    const p = this.parentNode;
    if (p) p.childNodes.splice(p.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceChildren(...nodes) {
    for (const n of this.children) n.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    if (list.includes(fn)) list.splice(list.indexOf(fn), 1);
  }
  attachShadow() {
    const root = new El('#shadow-root', this.ownerDocument);
    root.host = this;
    return root;
  }
  dispatch(e) {
    e.target = this;
    for (let n = this; n; n = n.parentNode) for (const fn of n.listeners.get(e.type) || []) fn(e);
    return e;
  }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
  find(cls) { return this.all().filter((n) => n.classList.contains(cls)); }
}

export function event(type, init = {}) {
  return {
    type, key: '', isTrusted: true, isComposing: false, shiftKey: false, detail: 0, clientX: 0, clientY: 0, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    ...init,
  };
}

export const keydown = (key, init = {}) => event('keydown', { key, ...init });

export function createDocument() {
  const document = new El('#document', null);
  document.visibilityState = 'visible';
  document.createElement = (tag) => new El(tag, document);
  document.createElementNS = (_, tag) => document.createElement(tag);
  document.createTextNode = String;
  document.documentElement = new El('html', document);
  document.body = document.documentElement.appendChild(new El('body', document));
  return document;
}

export function browser({ menuView = new URL('menu-view.js', CONTENT) } = {}) {
  const env = { now: 1000, hit: null, observers: [] };
  const document = createDocument();
  document.elementFromPoint = () => env.hit;

  class IntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      this.targets = [];
      env.observers.push(this);
    }
    observe(target) { this.targets.push(target); }
    disconnect() { this.targets = []; }
  }
  class CSSStyleSheet {
    replaceSync(css) { this.css = css; }
  }

  const context = vm.createContext({
    document, IntersectionObserver, CSSStyleSheet, setTimeout,
    performance: { now: () => env.now },
    getComputedStyle: (n) => ({ opacity: n.opacity }),
  });
  for (const file of [new URL('shadow-ui.js', CONTENT), menuView]) {
    vm.runInContext(readFileSync(file, 'utf8'), context, { filename: String(file) });
  }

  env.document = document;
  env.ui = context.__akariShadowUi;
  env.menuView = context.__akariMenuView;
  env.tick = (ms) => { env.now += ms; };
  env.see = (target, visible = true) => {
    for (const io of env.observers) {
      if (io.targets.includes(target)) io.callback([{ isIntersecting: visible, isVisible: visible, intersectionRatio: visible ? 1 : 0 }]);
    }
  };
  return env;
}
