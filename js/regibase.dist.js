/* RegiBase — Nextcloud native SPA (buildless Vue 3, ported from the standalone app).
 * Auth is handled by Nextcloud (per-user data); there is no master password. */
(function () {
  'use strict';
  // vue-private.js moved the runtime off window.Vue (see the note there).
  // Shadow the global for this whole IIFE — the precompiled render function
  // destructures `Vue` too, and window.Vue is intentionally not set.
  const Vue = window.__RegiBaseVue || window.Vue;
  const { createApp } = Vue;

  const BASE = ((window.OC && OC.generateUrl) ? OC.generateUrl('/apps/regibase') : '/apps/regibase') + '/';
  // AI-Hub's own pages for a remembered conversation: read back, saved, summed up (the owner, 2026-10-06).
  const HUB = ((window.OC && OC.generateUrl) ? OC.generateUrl('/apps/ai_hub') : '/apps/ai_hub') + '/conversation';
  /** Where this tab keeps the token of its conversation with the AI (sessionStorage). */
  const AI_CONV_KEY = 'regibase.ai.conversation';
  // the assistant's tools that change something: after one of them the page reloads what it shows
  const AI_WRITE_TOOLS = ['create_records', 'update_records', 'delete_records', 'create_collection', 'update_collection', 'set_fields', 'delete_collection'];
  /** A request to AI-Hub's conversation pages: GET without a body, POST with one. */
  async function hub(path, body) {
    const res = await fetch(HUB + path, {
      method: body ? 'POST' : 'GET', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', requesttoken: (window.OC && OC.requestToken) || TOKEN },
      body: body ? JSON.stringify(body) : undefined,
    });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : null;
    if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
    return data;
  }
  const TOKEN = (window.OC && OC.requestToken) ? OC.requestToken : '';
  let rootProxy = null;
  // the contextmenu event a row or a collection has already answered (the root listener then stays out)
  let ctxSeen = null;

  // i18n: Japanese strings are the source/keys. Nextcloud loads l10n/<ncLang>.js server-side.
  // When the RegiBase 'language' setting is not 'auto', we install a client-side override
  // map (fetched from /api/i18n/<lang>) so the user can pick a language independent of NC.
  // escape:false because Vue's {{ }} / attribute binding already escapes output.
  let i18nOverride = null;
  // Fold to lower case and hiragana → katakana, so emoji search matches however the
  // user types it (CLDR Japanese names use katakana: "ねこ" must find "ネコの顔").
  function kana(s) {
    return String(s).toLowerCase().replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
  }
  function subst(s, vars) {
    return vars ? String(s).replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : m)) : s;
  }
  function T(text, vars) {
    if (i18nOverride) {
      return subst(i18nOverride[text] != null ? i18nOverride[text] : text, vars);
    }
    try {
      if (typeof window.t === 'function') { return window.t('regibase', text, vars, undefined, { escape: false }); }
    } catch (e) { /* fall through to raw key */ }
    return subst(text, vars);
  }
  // A count: '1 items' / '1 Einträge' read wrong (review J17). The UI language's plural rule
  // (Intl.PluralRules: one, two, few, many, zero) picks a form; a language keeps each form as
  // "<key>|<category>" beside the key, and the key's own translation is the general ("other")
  // form. Untranslated (the English UI), the English singular or plural given here is used.
  let pluralLang = null;   // the RegiBase language setting, when it is not 'auto'
  function pluralCategory(n) {
    const lang = pluralLang || ((typeof OC !== 'undefined' && OC.getLanguage && OC.getLanguage()) || 'en');
    try { return new Intl.PluralRules(String(lang).replace('_', '-')).select(Number(n)); } catch (e) { return Number(n) === 1 ? 'one' : 'other'; }
  }
  function TN(key, n, one, many, vars) {
    const v = Object.assign({}, vars || {}, { n });
    const cat = pluralCategory(n);
    if (cat !== 'other') {
      const k = key + '|' + cat;
      const f = T(k, v);
      if (f !== subst(k, v)) return f;
    }
    const r = T(key, v);
    if (r !== subst(key, v)) return r;
    return subst(cat === 'one' ? (one || key) : (many || key), v);
  }
  let encKey = null; // AES key held in memory only (never reactive, never persisted)
  // Per-shared-collection decryption keys (owner's key, unwrapped with the share
  // password). Held in memory only, keyed by collection id. Never reactive/persisted.
  let sharedKeys = {};
  let sharedKeyIds = {};   // and the name of each, as the server gave it with the share
  // The owner's side: a collection's own key, opened from its key_wrap with the master key.
  let collKeys = {};
  // Collection ids whose share password has been unlocked this session.
  let sharedUnlocked = {};
  // 6-digit keys entered this session to reveal secret collections. Held in
  // memory only (never persisted); cleared on reload or when hiding again.
  let secretPins = new Set();

  // Which browser session this is: a cookie with no expiry lives until the browser is
  // closed. The server adds the Nextcloud sign-in to it, so a version of a collection
  // runs until the browser is closed or the user signs out (owner, 2026-09-29).
  function browserSession() {
    const m = document.cookie.match(/(?:^|; )rb_session=([A-Za-z0-9-]{8,64})/);
    if (m) return m[1];
    const v = Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b.toString(16).padStart(2, '0')).join('');
    document.cookie = 'rb_session=' + v + '; path=/; SameSite=Strict' + (location.protocol === 'https:' ? '; Secure' : '');
    return v;
  }

  async function api(path, opts = {}) {
    const res = await fetch(BASE + 'api/' + path, {
      headers: { 'Content-Type': 'application/json', 'requesttoken': TOKEN, 'X-RegiBase-Session': browserSession() },
      credentials: 'same-origin',
      ...opts,
    });
    if (res.status === 401) { try { sessionStorage.removeItem('rb-session'); } catch (e) { /* ignore */ } if (rootProxy) rootProxy.authenticated = false; throw new Error('unauthorized'); }
    const ct = res.headers.get('content-type') || '';
    const body = ct.includes('json') ? await res.json() : await res.text();
    if (!res.ok) { const err = new Error((body && body.error) || res.statusText); err.status = res.status; err.code = body && body.code; err.values = body && body.values; throw err; }
    return body;
  }

  /**
   * A file of the user's own Files, read through WebDAV (the browse API gives the path).
   * Read here, so a KeePass file never goes through RegiBase's server code.
   * @returns {Promise<{buf: ArrayBuffer, etag: string}>}
   */
  async function davRead(path) {
    const uid = (window.OC && OC.getCurrentUser && OC.getCurrentUser()) ? OC.getCurrentUser().uid : '';
    if (!uid) throw new Error('unauthorized');
    const base = (window.OC && OC.linkToRemote) ? OC.linkToRemote('dav') : ((window.OC && OC.webroot) || '') + '/remote.php/dav';
    const url = base + '/files/' + encodeURIComponent(uid) + '/' + String(path).split('/').filter(Boolean).map(encodeURIComponent).join('/');
    const res = await fetch(url, { credentials: 'same-origin', headers: { requesttoken: TOKEN }, cache: 'no-store' });
    if (!res.ok) { const e = new Error(res.status === 404 ? 'notfound' : res.statusText); e.status = res.status; throw e; }
    return { buf: await res.arrayBuffer(), etag: res.headers.get('ETag') || '' };
  }
  /**
   * Write a file of the user's own Files through WebDAV — only if it is still the version that
   * was read (If-Match: its ETag), so a change another device or KeePass made since is never
   * overwritten. Nextcloud keeps the version it replaces (Versions).
   * @returns {Promise<string>} the new ETag
   */
  async function davWrite(path, buf, etag) {
    const uid = (window.OC && OC.getCurrentUser && OC.getCurrentUser()) ? OC.getCurrentUser().uid : '';
    if (!uid) throw new Error('unauthorized');
    const base = (window.OC && OC.linkToRemote) ? OC.linkToRemote('dav') : ((window.OC && OC.webroot) || '') + '/remote.php/dav';
    const url = base + '/files/' + encodeURIComponent(uid) + '/' + String(path).split('/').filter(Boolean).map(encodeURIComponent).join('/');
    const headers = { requesttoken: TOKEN, 'Content-Type': 'application/octet-stream' };
    if (etag) headers['If-Match'] = etag;
    const res = await fetch(url, { method: 'PUT', credentials: 'same-origin', headers, body: buf });
    if (!res.ok) { const e = new Error(res.status === 412 ? 'changed' : res.statusText); e.status = res.status; throw e; }
    return res.headers.get('ETag') || res.headers.get('OC-ETag') || '';
  }
  let pwrRaw = null;   // the sync plan with the opened KeePass database in it: kept out of Vue's reactivity

  let _slugSeq = 0;
  let totpTimer = null;   // ticks the one-time password codes of the open record
  function slug(s) {
    // A monotonic counter keeps the fallback unique even when several fields are
    // slugged in the same synchronous pass (non-ASCII labels all fall through here,
    // and Math.floor(performance.now()) would otherwise collide within one frame).
    return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
      || 'f_' + Math.floor(performance.now()).toString(36) + '_' + (_slugSeq++).toString(36);
  }

  // input rules (per-field character/length restrictions)
  // a phone, upright or on its side: the same condition as in regibase.css (its part "Phones")
  const PHONE = '(max-width: 780px), (max-height: 480px) and (pointer: coarse)';
  const onPhone = () => !!(window.matchMedia && window.matchMedia(PHONE).matches);
  const RULE_TYPES = ['text', 'textarea', 'password', 'tel', 'email', 'url', 'number'];
  // choice types share the same "one option per line" config; radio/select store a
  // single value, checkbox stores several joined by ", ".
  const CHOICE_TYPES = ['select', 'radio', 'checkbox'];
  // A custom format rule (regex): null when it can be used, otherwise why not. It is
  // checked on its own and wrapped for a whole-value match, so a stray ")|(" that
  // would break the wrapping is caught too. Long patterns are refused: a nested
  // repetition like (a+)+ froze the page for seconds on the Save button (review J2).
  function checkPattern(p) {
    if (!p) return null;
    if (p.length > 200) return T('The pattern is too long (200 characters at most).');
    try { new RegExp(p); new RegExp('^(?:' + p + ')$'); return null; } catch (e) { return e.message || String(e); }
  }
  // Examples for the pattern help, each tried with the values shown (PS, review J2).
  const PATTERN_EXAMPLES = [
    { use: 'Digits only', p: '[0-9]+', ok: '0123', ng: '12a' },
    { use: 'Postal code', p: '\\d{3}-?\\d{4}', ok: '123-4567 / 1234567', ng: '12-34567' },
    { use: 'Phone number (# * - allowed)', p: '[0-9+#*() -]+', ok: '*67 / #31# / 03-1234-5678', ng: '03_1234' },
    { use: 'Looks like an e-mail address', p: '[^@\\s]+@[^@\\s]+\\.[^@\\s]+', ok: 'taro@example.jp', ng: 'taro@example' },
    { use: '3 capital letters and 4 digits', p: '[A-Z]{3}\\d{4}', ok: 'ABC1234', ng: 'abc1234' },
    { use: '8 to 16 letters or digits', p: '[A-Za-z0-9]{8,16}', ok: 'abcd1234', ng: 'abc' },
    { use: 'Either case', p: '[Aa][Bb][Cc]\\d+', ok: 'aBc12', ng: 'xyz12' },
  ];
  const CHARSET_RE = { digits: /^[0-9]*$/, alnum: /^[0-9A-Za-z]*$/, alpha: /^[A-Za-z]*$/, hex: /^[0-9A-Fa-f]*$/, ascii: /^[\x20-\x7E]*$/, phone: /^[0-9+\-() #*.,;]*$/ };   // # * for services, , ; for pauses (review J1)
  const CHARSET_LABEL = { digits: 'Digits', alnum: 'Alphanumeric', alpha: 'Letters', hex: 'Hexadecimal', ascii: 'ASCII characters', phone: 'Phone number (digits, +-() )', custom: 'Specified format' };

  // ---- password generator (for secret fields; never leaves the browser) ----
  // Symbols deliberately exclude space, quote, backtick and backslash: they are the
  // characters that break shell/CSV round-trips and get mangled when pasted.
  const PWGEN_SETS = {
    upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    lower: 'abcdefghijklmnopqrstuvwxyz',
    digits: '0123456789',
    symbols: '!#$%&()*+,-./:;<=>?@[]^_{|}~',
  };
  const PWGEN_CLASSES = ['upper', 'lower', 'digits', 'symbols'];
  const PWGEN_LOOKALIKE = '0O1lI|';
  const PWGEN_HEX = '0123456789ABCDEF';
  // Uniform in [0,n). `getRandomValues() % n` alone would bias the low values.
  function randBelow(n) {
    const buf = new Uint32Array(1);
    const limit = Math.floor(0x100000000 / n) * n;
    let v;
    do { crypto.getRandomValues(buf); v = buf[0]; } while (v >= limit);
    return v % n;
  }
  function randPick(s) { return s.charAt(randBelow(s.length)); }
  // classes: [{ set, min, cap }] where cap is the max occurrences (Infinity = no cap).
  // Places each class's `min` first, then fills the rest by picking characters
  // uniformly across the classes that still have capacity, and shuffles the lot.
  // The caller guarantees a feasible request (sum(min) <= len <= sum(cap)); if a
  // pathological config slips through, generation stops early rather than looping.
  function makePassword(classes, len) {
    if (!classes.length || len <= 0) return '';
    const cap = classes.map((c) => (c.cap == null ? Infinity : c.cap));
    const used = classes.map(() => 0);
    const out = [];
    for (let i = 0; i < classes.length; i++) {
      for (let j = 0; j < classes[i].min && out.length < len; j++) { out.push(randPick(classes[i].set)); used[i]++; }
    }
    while (out.length < len) {
      // characters still available = union of classes below their cap
      const avail = [];
      let total = 0;
      for (let i = 0; i < classes.length; i++) {
        if (used[i] < cap[i] && classes[i].set.length) { avail.push(i); total += classes[i].set.length; }
      }
      if (!total) break; // every class capped out — cannot reach len
      let r = randBelow(total), ci = avail[0];
      for (const i of avail) { if (r < classes[i].set.length) { ci = i; break; } r -= classes[i].set.length; }
      out.push(randPick(classes[ci].set)); used[ci]++;
    }
    for (let i = out.length - 1; i > 0; i--) { const j = randBelow(i + 1); const t = out[i]; out[i] = out[j]; out[j] = t; }
    return out.join('');
  }

  // ---- client-side encryption of secret fields (E2EE; server never sees the key) ----
  const ENC_PREFIX = 'rbenc1:';
  const rbcrypto = {
    te: new TextEncoder(), td: new TextDecoder(),
    b64(buf) { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); },
    unb64(str) { const s = atob(str); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; },
    randSaltB64() { return this.b64(crypto.getRandomValues(new Uint8Array(16))); },
    // PBKDF2 rounds (review K17): a master key set before 2026-09 and every share password use
    // 250000; a master key set or changed from now on uses 600000. The count of the master key
    // is kept per user (enc_kdf_iter), so an older key goes on opening as it is.
    KDF_LEGACY: 250000,
    KDF_CURRENT: 600000,
    async deriveKey(masterKey, saltB64, iterations = 250000) {
      const base = await crypto.subtle.importKey('raw', this.te.encode(masterKey), 'PBKDF2', false, ['deriveKey']);
      // not extractable: nothing needs the raw key out, and a script injected into the page
      // could have exported it while unlocked (review, second look)
      return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: this.unb64(saltB64), iterations, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    },
    async exportKeyB64(key) { return this.b64(await crypto.subtle.exportKey('raw', key)); },
    async importKeyB64(b64, extractable = true) { return crypto.subtle.importKey('raw', this.unb64(b64), { name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt']); },
    async encrypt(key, plaintext) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, this.te.encode(String(plaintext)));
      return ENC_PREFIX + this.b64(iv) + ':' + this.b64(ct);
    },
    async decrypt(key, value) {
      if (!value || String(value).indexOf(ENC_PREFIX) !== 0) return value; // plaintext passthrough
      const parts = String(value).slice(ENC_PREFIX.length).split(':');
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: this.unb64(parts[0]) }, key, this.unb64(parts[1]));
      return this.td.decode(pt);
    },
    isEnc(v) { return typeof v === 'string' && v.indexOf(ENC_PREFIX) === 0; },
    // Whether key opens the verifier. Only for this check: decrypt() hands back a value
    // without the rbenc1: prefix as it is, so a plain "regibase-ok" verifier (from a
    // tampered backup) let any key in (review K14).
    async checkVerifier(key, verifier) {
      if (!this.isEnc(verifier)) return false;
      try { return (await this.decrypt(key, verifier)) === 'regibase-ok'; } catch (e) { return false; }
    },
    // The name the server knows a master key by (KeyStore::nameOf): sent with what is encrypted
    // with it, so a value under a key that was changed meanwhile is refused, not stored.
    async keyName(salt, verifier) {
      const h = new Uint8Array(await crypto.subtle.digest('SHA-256', this.te.encode(salt + '|' + verifier)));
      return 'm' + Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 24);
    },
    /**
     * The same value of the same record gets the same ciphertext wherever it is kept (record,
     * versions, undo history), in one change of the key: undo tells by it what was changed since.
     * tf(value) -> new value; may throw.
     */
    sameForSame(tf, seen) {
      return async (it, k, v) => {
        const id = JSON.stringify([it.collection, it.rec || it.ref || it.id, k, v]);
        if (!seen.has(id)) seen.set(id, await tf(v));
        return seen.get(id);
      };
    },
    // A key of a collection's own, made when it is first shared with its secrets.
    async newKey() { return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']); },
    // What the server is given instead of a share password: derived from it with a salt
    // of its own, so it opens nothing (the key is wrapped with deriveKey, another salt).
    async authOf(password, saltB64) {
      const base = await crypto.subtle.importKey('raw', this.te.encode(password), 'PBKDF2', false, ['deriveBits']);
      const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: this.unb64(saltB64), iterations: 200000, hash: 'SHA-256' }, base, 256);
      return this.b64(bits);
    },
    // A temporary share password: put in the box for the owner, who may change it.
    tempPassword(len = 16) {
      const A = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
      let out = ''; for (let i = 0; i < len; i++) out += randPick(A);   // unbiased (randBelow)
      return out;
    },
  };

  // Nextcloud URL helper + Notes app API (same session).
  const NC = (p) => (window.OC && OC.generateUrl) ? OC.generateUrl(p) : p;
  async function notesApi(path, opts = {}) {
    const res = await fetch(NC('/apps/notes') + path, {
      headers: { 'Content-Type': 'application/json', 'requesttoken': TOKEN },
      credentials: 'same-origin',
      ...opts,
    });
    const ct = res.headers.get('content-type') || '';
    const body = ct.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error((body && (body.message || body.error)) || res.statusText);
    return body;
  }

  // Width of the AI assistant's column (the owner, 2026-10-04): pixels 240-1200, or a
  // percentage 15-60 of the window, kept as the user setting ai_width ("500px", "30%").
  function parseAiWidth(w) {
    const m = /^(\d+(?:\.\d+)?)(px|%)$/.exec(String(w || '').trim());
    return m ? { w: Number(m[1]), u: m[2] } : { w: 500, u: 'px' };
  }
  function clampAiWidth(w, u) {
    u = u === '%' ? '%' : 'px';
    let n = Number(w);
    if (!(n > 0)) n = u === '%' ? 30 : 500;
    n = u === '%' ? Math.min(60, Math.max(15, n)) : Math.min(1200, Math.max(240, n));
    return (Math.round(n * 100) / 100) + u;
  }

  // BUILD-ONLY SOURCE (review J19). The page loads js/regibase.dist.js, where build.mjs has
  // compiled this template from its raw text. Do not load this file directly or compile
  // TEMPLATE at run time: inside this template literal \' becomes ', so the thousands of
  // t('…\'…') calls below would no longer parse, and the runtime compiler needs eval,
  // which the page's CSP forbids. Keep the declaration line below as it is: build.mjs finds the
  // template by it, so its exact text must not appear anywhere above.
  // Precompiled render function (eval-free). Source template lives in regibase.js;
  // regenerate with regibase-build/build.mjs after editing the template.
  const render = (function () {
const { createElementVNode: _createElementVNode, openBlock: _openBlock, createElementBlock: _createElementBlock, toDisplayString: _toDisplayString, createCommentVNode: _createCommentVNode, vModelText: _vModelText, withDirectives: _withDirectives, vModelCheckbox: _vModelCheckbox, createTextVNode: _createTextVNode, withModifiers: _withModifiers, normalizeClass: _normalizeClass, renderList: _renderList, Fragment: _Fragment, normalizeStyle: _normalizeStyle, vShow: _vShow, vModelSelect: _vModelSelect, vModelRadio: _vModelRadio, vModelDynamic: _vModelDynamic, withKeys: _withKeys, createStaticVNode: _createStaticVNode } = Vue

const _hoisted_1 = {
  key: 0,
  class: "login-wrap"
}
const _hoisted_2 = { class: "login-card" }
const _hoisted_3 = /*#__PURE__*/_createStaticVNode("<div class=\"logo\"><svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"337 403 1329 1010\"><path fill=\"#400099\" d=\"M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z\"></path><path fill=\"none\" stroke=\"#fff\" stroke-width=\"100\" d=\"M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z\"></path><path fill=\"#2e3192\" d=\"M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z\"></path><path fill=\"#e56b00\" d=\"M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z\"></path><path fill=\"none\" stroke=\"#fff\" stroke-width=\"100\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z\"></path><path fill=\"#f15a24\" d=\"M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z\"></path></svg></div>", 1)
const _hoisted_4 = {
  key: 1,
  class: "login-wrap"
}
const _hoisted_5 = /*#__PURE__*/_createElementVNode("div", { class: "logo" }, "🔒", -1 /* HOISTED */)
const _hoisted_6 = { style: {"margin":"6px 0 2px"} }
const _hoisted_7 = { style: {"color":"var(--muted)","font-size":"13px","margin":"0 0 14px"} }
const _hoisted_8 = ["placeholder"]
const _hoisted_9 = { style: {"display":"flex","align-items":"center","gap":"6px","font-size":"13px","color":"var(--muted)","margin-bottom":"8px","justify-content":"center"} }
const _hoisted_10 = {
  key: 0,
  style: {"color":"var(--danger)","font-size":"13px","margin-bottom":"8px"}
}
const _hoisted_11 = ["disabled"]
const _hoisted_12 = { class: "brand" }
const _hoisted_13 = /*#__PURE__*/_createStaticVNode("<span class=\"logo\"><svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"337 403 1329 1010\"><path fill=\"#400099\" d=\"M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z\"></path><path fill=\"none\" stroke=\"#fff\" stroke-width=\"100\" d=\"M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z\"></path><path fill=\"#2e3192\" d=\"M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z\"></path><path fill=\"#e56b00\" d=\"M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z\"></path><path fill=\"none\" stroke=\"#fff\" stroke-width=\"100\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z\"></path><path fill=\"#f15a24\" d=\"M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z\"></path></svg></span><span>RegiBase</span>", 2)
const _hoisted_15 = {
  key: 0,
  class: "tag"
}
const _hoisted_16 = ["title"]
const _hoisted_17 = { class: "ch-count" }
const _hoisted_18 = /*#__PURE__*/_createElementVNode("span", { class: "ch-sep" }, "·", -1 /* HOISTED */)
const _hoisted_19 = { class: "ch-count" }
const _hoisted_20 = { id: "rb-cat-names" }
const _hoisted_21 = ["value"]
const _hoisted_22 = { class: "coll-list" }
const _hoisted_23 = ["draggable", "title", "onClick", "onContextmenu", "onDragstart", "onDragover", "onDragleave", "onDrop"]
const _hoisted_24 = { class: "cat-caret" }
const _hoisted_25 = { class: "cat-ic" }
const _hoisted_26 = { class: "cat-name" }
const _hoisted_27 = ["title"]
const _hoisted_28 = { class: "ct" }
const _hoisted_29 = ["aria-label", "onClick"]
const _hoisted_30 = ["onContextmenu", "onClick", "onDragstart", "onDragover", "onDragleave", "onDrop", "onMouseenter", "onFocus"]
const _hoisted_31 = ["title"]
const _hoisted_32 = { class: "ic" }
const _hoisted_33 = { class: "nm" }
const _hoisted_34 = ["title"]
const _hoisted_35 = ["title"]
const _hoisted_36 = { class: "ct" }
const _hoisted_37 = ["aria-label", "onClick"]
const _hoisted_38 = {
  key: 0,
  class: "empty",
  style: {"padding":"24px 8px"}
}
const _hoisted_39 = { class: "coll-tip-name" }
const _hoisted_40 = { class: "coll-tip-desc" }
const _hoisted_41 = { class: "sidebar-foot" }
const _hoisted_42 = ["title"]
const _hoisted_43 = ["title"]
const _hoisted_44 = ["title"]
const _hoisted_45 = { class: "main" }
const _hoisted_46 = { class: "topbar" }
const _hoisted_47 = {
  key: 0,
  class: "title"
}
const _hoisted_48 = ["title"]
const _hoisted_49 = { class: "ic" }
const _hoisted_50 = { class: "nm" }
const _hoisted_51 = {
  key: 1,
  class: "title"
}
const _hoisted_52 = { class: "nm" }
const _hoisted_53 = /*#__PURE__*/_createElementVNode("div", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_54 = ["title"]
const _hoisted_55 = { class: "wl" }
const _hoisted_56 = ["aria-label"]
const _hoisted_57 = {
  key: 4,
  class: "topbar-actions"
}
const _hoisted_58 = { class: "viewswitch" }
const _hoisted_59 = ["title", "onClick", "innerHTML"]
const _hoisted_60 = ["title"]
const _hoisted_61 = ["title"]
const _hoisted_62 = /*#__PURE__*/_createElementVNode("div", {
  class: "ta-break",
  "aria-hidden": "true"
}, null, -1 /* HOISTED */)
const _hoisted_63 = {
  key: 0,
  class: "home"
}
const _hoisted_64 = {
  key: 0,
  class: "home-cat"
}
const _hoisted_65 = ["title"]
const _hoisted_66 = { class: "ct" }
const _hoisted_67 = {
  key: 1,
  class: "home-cat-note"
}
const _hoisted_68 = {
  key: 2,
  class: "home-grid"
}
const _hoisted_69 = ["onClick"]
const _hoisted_70 = ["title"]
const _hoisted_71 = { class: "hc-body" }
const _hoisted_72 = { class: "hc-name" }
const _hoisted_73 = { class: "hc-desc" }
const _hoisted_74 = { class: "hc-count" }
const _hoisted_75 = {
  key: 1,
  class: "empty"
}
const _hoisted_76 = /*#__PURE__*/_createElementVNode("div", { class: "big" }, "🗂️", -1 /* HOISTED */)
const _hoisted_77 = /*#__PURE__*/_createElementVNode("br", null, null, -1 /* HOISTED */)
const _hoisted_78 = { class: "listtoolbar" }
const _hoisted_79 = { class: "lt-top" }
const _hoisted_80 = ["title"]
const _hoisted_81 = { class: "lt-lbl" }
const _hoisted_82 = { class: "lt-collname" }
const _hoisted_83 = ["title"]
const _hoisted_84 = { class: "ic" }
const _hoisted_85 = {
  key: 0,
  class: "lt-count"
}
const _hoisted_86 = { class: "lt-tools" }
const _hoisted_87 = { class: "sr-box" }
const _hoisted_88 = { class: "sr-row" }
const _hoisted_89 = ["placeholder"]
const _hoisted_90 = ["title"]
const _hoisted_91 = ["title", "aria-expanded"]
const _hoisted_92 = {
  key: 1,
  class: "rx-bad",
  role: "alert",
  style: {"color":"var(--danger)","font-size":"12px","white-space":"nowrap"}
}
const _hoisted_93 = ["title"]
const _hoisted_94 = ["placeholder"]
const _hoisted_95 = {
  key: 0,
  class: "replace-info"
}
const _hoisted_96 = ["disabled"]
const _hoisted_97 = {
  key: 0,
  class: "rx-help"
}
const _hoisted_98 = { class: "rx-help-hd" }
const _hoisted_99 = { class: "rx-pager" }
const _hoisted_100 = ["disabled", "title"]
const _hoisted_101 = { class: "rx-pg" }
const _hoisted_102 = ["disabled", "title"]
const _hoisted_103 = { class: "rx-tbl" }
const _hoisted_104 = { class: "rx-p" }
const _hoisted_105 = { class: "rx-d" }
const _hoisted_106 = { class: "rx-e" }
const _hoisted_107 = {
  key: 0,
  class: "rx-notes"
}
const _hoisted_108 = {
  key: 1,
  class: "rx-notes"
}
const _hoisted_109 = { class: "selcount" }
const _hoisted_110 = ["disabled"]
const _hoisted_111 = ["disabled"]
const _hoisted_112 = /*#__PURE__*/_createElementVNode("span", { class: "selspacer" }, null, -1 /* HOISTED */)
const _hoisted_113 = ["title"]
const _hoisted_114 = { class: "sortgroup-lbl" }
const _hoisted_115 = ["value", "title"]
const _hoisted_116 = { value: "created_asc" }
const _hoisted_117 = { value: "created_desc" }
const _hoisted_118 = { value: "title_asc" }
const _hoisted_119 = { value: "title_desc" }
const _hoisted_120 = ["title"]
const _hoisted_121 = ["disabled", "title"]
const _hoisted_122 = ["disabled"]
const _hoisted_123 = ["disabled"]
const _hoisted_124 = ["disabled"]
const _hoisted_125 = {
  key: 0,
  class: "empty"
}
const _hoisted_126 = { class: "big" }
const _hoisted_127 = { key: 0 }
const _hoisted_128 = {
  key: 0,
  class: "rec-grid"
}
const _hoisted_129 = ["onContextmenu"]
const _hoisted_130 = ["checked", "onChange"]
const _hoisted_131 = ["onClick", "title"]
const _hoisted_132 = ["onClick"]
const _hoisted_133 = { class: "rt" }
const _hoisted_134 = { class: "rl" }
const _hoisted_135 = { class: "rec-list" }
const _hoisted_136 = ["onContextmenu"]
const _hoisted_137 = ["checked", "onChange"]
const _hoisted_138 = ["onClick"]
const _hoisted_139 = { class: "rr-title" }
const _hoisted_140 = { class: "rr-sub" }
const _hoisted_141 = /*#__PURE__*/_createElementVNode("span", { class: "rr-chev" }, "›", -1 /* HOISTED */)
const _hoisted_142 = ["onClick", "title"]
const _hoisted_143 = { class: "rec-table" }
const _hoisted_144 = { class: "rt-fhead" }
const _hoisted_145 = ["checked"]
const _hoisted_146 = { key: 0 }
const _hoisted_147 = /*#__PURE__*/_createElementVNode("th", { class: "rt-actions" }, null, -1 /* HOISTED */)
const _hoisted_148 = ["onContextmenu"]
const _hoisted_149 = ["onContextmenu"]
const _hoisted_150 = ["checked", "onChange"]
const _hoisted_151 = ["onClick", "title"]
const _hoisted_152 = ["src"]
const _hoisted_153 = ["onContextmenu"]
const _hoisted_154 = ["src"]
const _hoisted_155 = { key: 1 }
const _hoisted_156 = ["onClick", "title"]
const _hoisted_157 = { class: "note-pane note-titles" }
const _hoisted_158 = { class: "note-list" }
const _hoisted_159 = ["onClick", "onContextmenu"]
const _hoisted_160 = { class: "nt-title" }
const _hoisted_161 = {
  key: 0,
  class: "nt-sub"
}
const _hoisted_162 = { class: "note-chead" }
const _hoisted_163 = { class: "nc-title" }
const _hoisted_164 = { class: "nc-acts" }
const _hoisted_165 = ["title"]
const _hoisted_166 = ["title"]
const _hoisted_167 = ["title"]
const _hoisted_168 = { class: "note-cbody" }
const _hoisted_169 = { class: "dk" }
const _hoisted_170 = {
  key: 0,
  class: "dv"
}
const _hoisted_171 = ["src"]
const _hoisted_172 = {
  key: 1,
  class: "dv"
}
const _hoisted_173 = { class: "fa-ic" }
const _hoisted_174 = { class: "val" }
const _hoisted_175 = ["onClick"]
const _hoisted_176 = ["onClick", "title"]
const _hoisted_177 = {
  key: 2,
  class: "dv"
}
const _hoisted_178 = ["href"]
const _hoisted_179 = ["onClick"]
const _hoisted_180 = ["disabled", "title", "onClick"]
const _hoisted_181 = ["title", "onClick"]
const _hoisted_182 = ["onClick", "title"]
const _hoisted_183 = ["title"]
const _hoisted_184 = { class: "mono" }
const _hoisted_185 = ["onClick", "title"]
const _hoisted_186 = {
  key: 1,
  class: "note-placeholder"
}
const _hoisted_187 = /*#__PURE__*/_createElementVNode("div", { class: "big" }, "📄", -1 /* HOISTED */)
const _hoisted_188 = {
  key: 0,
  class: "scrollnav"
}
const _hoisted_189 = ["title"]
const _hoisted_190 = ["title"]
const _hoisted_191 = {
  key: 0,
  class: "rb-aibar"
}
const _hoisted_192 = ["title"]
const _hoisted_193 = /*#__PURE__*/_createElementVNode("span", { class: "aw" }, "◀", -1 /* HOISTED */)
const _hoisted_194 = /*#__PURE__*/_createElementVNode("span", { class: "an" }, "▲", -1 /* HOISTED */)
const _hoisted_195 = [
  _hoisted_193,
  _hoisted_194
]
const _hoisted_196 = { class: "lb" }
const _hoisted_197 = ["aria-valuenow", "aria-valuemin", "aria-valuemax", "aria-valuetext", "title", "aria-label"]
const _hoisted_198 = { class: "rb-ai-head" }
const _hoisted_199 = { class: "ttl" }
const _hoisted_200 = /*#__PURE__*/_createElementVNode("span", { class: "grow" }, null, -1 /* HOISTED */)
const _hoisted_201 = ["title"]
const _hoisted_202 = ["disabled", "title", "aria-label"]
const _hoisted_203 = /*#__PURE__*/_createElementVNode("svg", {
  viewBox: "0 0 16 16",
  width: "16",
  height: "16",
  "aria-hidden": "true",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.5",
  "stroke-linecap": "round",
  "stroke-linejoin": "round"
}, [
  /*#__PURE__*/_createElementVNode("path", { d: "M3 2.5h8l2 2v8.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-10a.5.5 0 0 1 .5-.5z" }),
  /*#__PURE__*/_createElementVNode("path", { d: "M5.5 2.5v3h5v-3M5 13.5v-4h6v4" })
], -1 /* HOISTED */)
const _hoisted_204 = [
  _hoisted_203
]
const _hoisted_205 = ["disabled", "title", "aria-label"]
const _hoisted_206 = /*#__PURE__*/_createElementVNode("svg", {
  viewBox: "0 0 16 16",
  width: "16",
  height: "16",
  "aria-hidden": "true",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.5",
  "stroke-linecap": "round",
  "stroke-linejoin": "round"
}, [
  /*#__PURE__*/_createElementVNode("path", { d: "M3 3.5h10M3 6.5h10M3 9.5h6M3 12.5h4" }),
  /*#__PURE__*/_createElementVNode("path", { d: "M11.5 10v4M9.5 12l2 2 2-2" })
], -1 /* HOISTED */)
const _hoisted_207 = [
  _hoisted_206
]
const _hoisted_208 = ["disabled", "title", "aria-label"]
const _hoisted_209 = { class: "lb" }
const _hoisted_210 = ["title"]
const _hoisted_211 = /*#__PURE__*/_createElementVNode("span", { class: "aw" }, "▶", -1 /* HOISTED */)
const _hoisted_212 = /*#__PURE__*/_createElementVNode("span", { class: "an" }, "▼", -1 /* HOISTED */)
const _hoisted_213 = [
  _hoisted_211,
  _hoisted_212
]
const _hoisted_214 = {
  class: "rb-ai-msgs",
  ref: "aiMsgs"
}
const _hoisted_215 = {
  key: 0,
  class: "rb-ai-hint"
}
const _hoisted_216 = {
  key: 1,
  class: "rb-ai-hint ai-by-key"
}
const _hoisted_217 = { class: "rb-ai-bubble" }
const _hoisted_218 = {
  key: 0,
  class: "rb-ai-imgs"
}
const _hoisted_219 = ["src", "alt", "title"]
const _hoisted_220 = {
  key: 1,
  class: "rb-ai-acts"
}
const _hoisted_221 = { class: "rb-ai-acts-h" }
const _hoisted_222 = { class: "mk" }
const _hoisted_223 = {
  key: 0,
  class: "ng-t"
}
const _hoisted_224 = ["title", "aria-label", "onClick"]
const _hoisted_225 = {
  key: 0,
  class: "rb-ai-copied",
  role: "status"
}
const _hoisted_226 = {
  key: 2,
  class: "rb-ai-msg is-bot"
}
const _hoisted_227 = { class: "rb-ai-bubble is-busy" }
const _hoisted_228 = {
  key: 3,
  class: "rb-ai-err"
}
const _hoisted_229 = {
  key: 4,
  class: "rb-ai-note",
  role: "status"
}
const _hoisted_230 = {
  key: 5,
  class: "rb-ai-note",
  role: "status"
}
const _hoisted_231 = {
  key: 6,
  class: "rb-ai-saved",
  role: "status"
}
const _hoisted_232 = ["href"]
const _hoisted_233 = { class: "rb-ai-foot" }
const _hoisted_234 = {
  key: 0,
  class: "rb-ai-att"
}
const _hoisted_235 = ["src", "alt", "title"]
const _hoisted_236 = ["title", "aria-label", "onClick"]
const _hoisted_237 = {
  key: 0,
  class: "rb-ai-attnote",
  role: "alert"
}
const _hoisted_238 = ["disabled", "title", "aria-label"]
const _hoisted_239 = /*#__PURE__*/_createElementVNode("svg", {
  viewBox: "0 0 16 16",
  width: "22",
  height: "22",
  "aria-hidden": "true",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.3",
  "stroke-linecap": "round",
  "stroke-linejoin": "round"
}, [
  /*#__PURE__*/_createElementVNode("rect", {
    x: "1.8",
    y: "2.8",
    width: "12.4",
    height: "10.4",
    rx: "1.6"
  }),
  /*#__PURE__*/_createElementVNode("circle", {
    cx: "5.4",
    cy: "6.2",
    r: "1.15"
  }),
  /*#__PURE__*/_createElementVNode("path", { d: "M2.2 11.8l3.4-3.1 2.4 2.1 2.9-3 3 3" })
], -1 /* HOISTED */)
const _hoisted_240 = [
  _hoisted_239
]
const _hoisted_241 = ["placeholder", "disabled"]
const _hoisted_242 = ["disabled"]
const _hoisted_243 = {
  key: 2,
  class: "modal-mask"
}
const _hoisted_244 = { class: "modal wide" }
const _hoisted_245 = { class: "modal-head" }
const _hoisted_246 = { class: "modal-body" }
const _hoisted_247 = ["disabled", "title"]
const _hoisted_248 = ["disabled", "title"]
const _hoisted_249 = { style: {"font-size":"12px","color":"var(--muted)","margin-bottom":"8px"} }
const _hoisted_250 = {
  key: 0,
  class: "empty"
}
const _hoisted_251 = {
  key: 1,
  class: "tpl-grid"
}
const _hoisted_252 = ["disabled", "onClick"]
const _hoisted_253 = { class: "th" }
const _hoisted_254 = { class: "ic" }
const _hoisted_255 = { class: "tpl-name" }
const _hoisted_256 = {
  key: 0,
  class: "tpl-tag"
}
const _hoisted_257 = {
  key: 1,
  class: "tpl-tag edited"
}
const _hoisted_258 = { class: "td" }
const _hoisted_259 = { class: "tpl-actions" }
const _hoisted_260 = ["title", "onClick"]
const _hoisted_261 = ["title", "onClick"]
const _hoisted_262 = ["title", "onClick"]
const _hoisted_263 = { class: "modal-foot" }
const _hoisted_264 = {
  key: 3,
  class: "modal-mask"
}
const _hoisted_265 = { class: "modal" }
const _hoisted_266 = { class: "modal-head" }
const _hoisted_267 = { class: "modal-body" }
const _hoisted_268 = { style: {"margin-top":"0"} }
const _hoisted_269 = { class: "tpl-guide" }
const _hoisted_270 = { style: {"margin-bottom":"0"} }
const _hoisted_271 = ["href"]
const _hoisted_272 = { class: "modal-foot" }
const _hoisted_273 = ["disabled"]
const _hoisted_274 = {
  key: 4,
  class: "modal-mask"
}
const _hoisted_275 = { class: "modal-head" }
const _hoisted_276 = { class: "modal-body" }
const _hoisted_277 = {
  key: 0,
  style: {"font-size":"13px","background":"color-mix(in srgb,var(--danger) 12%,transparent)","color":"var(--danger)","padding":"8px 10px","border-radius":"8px","margin-bottom":"12px"}
}
const _hoisted_278 = {
  key: 0,
  class: "req"
}
const _hoisted_279 = {
  key: 1,
  class: "chip"
}
const _hoisted_280 = {
  key: 0,
  style: {"font-size":"12px","color":"var(--danger)","margin":"2px 0 4px"}
}
const _hoisted_281 = ["onUpdate:modelValue", "placeholder", "maxlength"]
const _hoisted_282 = ["onUpdate:modelValue"]
const _hoisted_283 = { value: "" }
const _hoisted_284 = ["value"]
const _hoisted_285 = {
  key: 3,
  class: "choice-field"
}
const _hoisted_286 = ["name", "value", "onUpdate:modelValue"]
const _hoisted_287 = ["onClick"]
const _hoisted_288 = {
  key: 4,
  class: "choice-field"
}
const _hoisted_289 = ["value", "onUpdate:modelValue"]
const _hoisted_290 = ["title"]
const _hoisted_291 = ["value", "onUpdate:modelValue"]
const _hoisted_292 = {
  key: 5,
  class: "imgfield"
}
const _hoisted_293 = ["src"]
const _hoisted_294 = { class: "hint" }
const _hoisted_295 = {
  key: 6,
  class: "imgfield"
}
const _hoisted_296 = ["onDragenter", "onDragleave", "onDrop"]
const _hoisted_297 = ["src"]
const _hoisted_298 = {
  key: 1,
  class: "dropzone-hint"
}
const _hoisted_299 = /*#__PURE__*/_createElementVNode("span", { class: "dz-ic" }, "🖼", -1 /* HOISTED */)
const _hoisted_300 = /*#__PURE__*/_createElementVNode("br", null, null, -1 /* HOISTED */)
const _hoisted_301 = { class: "imgactions" }
const _hoisted_302 = ["onClick"]
const _hoisted_303 = { class: "btn sm" }
const _hoisted_304 = ["onChange"]
const _hoisted_305 = ["onClick"]
const _hoisted_306 = ["onClick"]
const _hoisted_307 = {
  key: 7,
  class: "filefield"
}
const _hoisted_308 = {
  key: 0,
  class: "fileattach"
}
const _hoisted_309 = { class: "fa-ic" }
const _hoisted_310 = { class: "fa-name" }
const _hoisted_311 = ["onClick", "title"]
const _hoisted_312 = { class: "hint" }
const _hoisted_313 = {
  key: 8,
  class: "filefield"
}
const _hoisted_314 = {
  key: 0,
  class: "fileattach"
}
const _hoisted_315 = { class: "fa-ic" }
const _hoisted_316 = { class: "fa-name" }
const _hoisted_317 = ["onClick"]
const _hoisted_318 = ["onClick", "title"]
const _hoisted_319 = ["onClick"]
const _hoisted_320 = ["onDragenter", "onDragleave", "onDrop"]
const _hoisted_321 = { class: "dropzone-hint" }
const _hoisted_322 = /*#__PURE__*/_createElementVNode("span", { class: "dz-ic" }, "📎", -1 /* HOISTED */)
const _hoisted_323 = /*#__PURE__*/_createElementVNode("br", null, null, -1 /* HOISTED */)
const _hoisted_324 = { class: "imgactions" }
const _hoisted_325 = ["onClick"]
const _hoisted_326 = { class: "btn sm" }
const _hoisted_327 = ["onChange"]
const _hoisted_328 = ["onClick"]
const _hoisted_329 = {
  key: 9,
  class: "control"
}
const _hoisted_330 = ["step", "value", "onInput"]
const _hoisted_331 = {
  key: 10,
  class: "control"
}
const _hoisted_332 = ["type", "step", "onUpdate:modelValue", "placeholder", "readonly", "title", "autocomplete", "maxlength", "onInput"]
const _hoisted_333 = ["onClick", "title"]
const _hoisted_334 = ["onClick"]
const _hoisted_335 = {
  key: 11,
  class: "rule-hint"
}
const _hoisted_336 = { class: "modal-foot" }
const _hoisted_337 = ["disabled"]
const _hoisted_338 = { class: "modal" }
const _hoisted_339 = { class: "modal-head" }
const _hoisted_340 = { class: "modal-body" }
const _hoisted_341 = { class: "dk" }
const _hoisted_342 = {
  key: 0,
  class: "dv"
}
const _hoisted_343 = ["src"]
const _hoisted_344 = {
  key: 1,
  class: "dv"
}
const _hoisted_345 = { class: "fa-ic" }
const _hoisted_346 = { class: "val" }
const _hoisted_347 = ["onClick"]
const _hoisted_348 = ["onClick", "title"]
const _hoisted_349 = {
  key: 2,
  class: "dv"
}
const _hoisted_350 = ["href"]
const _hoisted_351 = ["onClick"]
const _hoisted_352 = ["disabled", "title", "onClick"]
const _hoisted_353 = ["title", "onClick"]
const _hoisted_354 = ["onClick", "title"]
const _hoisted_355 = ["title"]
const _hoisted_356 = { class: "mono" }
const _hoisted_357 = ["onClick", "title"]
const _hoisted_358 = { class: "modal-foot" }
const _hoisted_359 = ["title"]
const _hoisted_360 = { class: "modal sm" }
const _hoisted_361 = { class: "modal-head" }
const _hoisted_362 = { class: "modal-body" }
const _hoisted_363 = {
  key: 0,
  style: {"font-size":"13px","color":"var(--muted)"}
}
const _hoisted_364 = {
  key: 1,
  class: "ver-list"
}
const _hoisted_365 = { style: {"font-family":"monospace","color":"var(--muted)"} }
const _hoisted_366 = { style: {"flex":"1","font-size":"13px"} }
const _hoisted_367 = { style: {"font-size":"12px","color":"var(--muted)"} }
const _hoisted_368 = ["onClick"]
const _hoisted_369 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"10px"} }
const _hoisted_370 = { class: "modal-foot" }
const _hoisted_371 = {
  key: 7,
  class: "modal-mask"
}
const _hoisted_372 = { class: "modal wide schema-editor" }
const _hoisted_373 = { class: "modal-head" }
const _hoisted_374 = {
  key: 0,
  class: "tpl-meta"
}
const _hoisted_375 = { class: "field-row" }
const _hoisted_376 = { class: "field" }
const _hoisted_377 = {
  class: "field",
  style: {"max-width":"120px"}
}
const _hoisted_378 = { class: "field-row" }
const _hoisted_379 = {
  class: "field",
  style: {"max-width":"190px"}
}
const _hoisted_380 = { class: "iconpick-head" }
const _hoisted_381 = ["title"]
const _hoisted_382 = ["placeholder"]
const _hoisted_383 = { class: "field" }
const _hoisted_384 = {
  key: 1,
  style: {"color":"var(--muted)","font-size":"13px","margin-top":"0"}
}
const _hoisted_385 = { style: {"color":"var(--muted)","font-size":"13px","margin-top":"0"} }
const _hoisted_386 = {
  key: 2,
  class: "concat-help"
}
const _hoisted_387 = { style: {"font-size":"13px","color":"var(--muted)"} }
const _hoisted_388 = ["onDragover", "onDrop", "onDragleave"]
const _hoisted_389 = ["onDragstart", "title"]
const _hoisted_390 = ["onUpdate:modelValue", "placeholder"]
const _hoisted_391 = ["onUpdate:modelValue"]
const _hoisted_392 = { value: "text" }
const _hoisted_393 = { value: "textarea" }
const _hoisted_394 = { value: "password" }
const _hoisted_395 = { value: "number" }
const _hoisted_396 = { value: "date" }
const _hoisted_397 = { value: "month" }
const _hoisted_398 = { value: "datetime" }
const _hoisted_399 = { value: "datetime_sec" }
const _hoisted_400 = { value: "email" }
const _hoisted_401 = /*#__PURE__*/_createElementVNode("option", { value: "url" }, "URL", -1 /* HOISTED */)
const _hoisted_402 = { value: "tel" }
const _hoisted_403 = { value: "address" }
const _hoisted_404 = { value: "select" }
const _hoisted_405 = { value: "radio" }
const _hoisted_406 = { value: "checkbox" }
const _hoisted_407 = { value: "image" }
const _hoisted_408 = { value: "image_crop" }
const _hoisted_409 = { value: "file" }
const _hoisted_410 = { style: {"display":"flex","gap":"4px","justify-content":"flex-end"} }
const _hoisted_411 = ["disabled", "aria-label", "title", "onClick"]
const _hoisted_412 = ["disabled", "aria-label", "title", "onClick"]
const _hoisted_413 = ["onClick", "title"]
const _hoisted_414 = ["onUpdate:modelValue", "placeholder"]
const _hoisted_415 = {
  key: 1,
  class: "imgcfg"
}
const _hoisted_416 = { class: "cfg" }
const _hoisted_417 = ["onUpdate:modelValue"]
const _hoisted_418 = {
  key: 0,
  class: "cfg"
}
const _hoisted_419 = ["onUpdate:modelValue"]
const _hoisted_420 = {
  key: 1,
  class: "cfg"
}
const _hoisted_421 = ["onUpdate:modelValue"]
const _hoisted_422 = { value: "jpeg" }
const _hoisted_423 = { value: "png" }
const _hoisted_424 = { value: "webp" }
const _hoisted_425 = {
  key: 2,
  class: "imgcfg"
}
const _hoisted_426 = { class: "cfg" }
const _hoisted_427 = ["onUpdate:modelValue"]
const _hoisted_428 = { value: "1:1" }
const _hoisted_429 = { value: "3:4" }
const _hoisted_430 = { value: "4:3" }
const _hoisted_431 = { value: "16:9" }
const _hoisted_432 = { value: "free" }
const _hoisted_433 = { class: "cfg" }
const _hoisted_434 = ["onUpdate:modelValue"]
const _hoisted_435 = { class: "cfg" }
const _hoisted_436 = ["onUpdate:modelValue"]
const _hoisted_437 = { value: "jpeg" }
const _hoisted_438 = { value: "png" }
const _hoisted_439 = { value: "webp" }
const _hoisted_440 = {
  key: 3,
  class: "imgcfg"
}
const _hoisted_441 = { class: "cfg" }
const _hoisted_442 = ["onUpdate:modelValue"]
const _hoisted_443 = { value: "none" }
const _hoisted_444 = { value: "digits" }
const _hoisted_445 = { value: "alnum" }
const _hoisted_446 = { value: "alpha" }
const _hoisted_447 = { value: "hex" }
const _hoisted_448 = { value: "ascii" }
const _hoisted_449 = { value: "phone" }
const _hoisted_450 = { value: "custom" }
const _hoisted_451 = {
  key: 0,
  class: "cfg"
}
const _hoisted_452 = ["onUpdate:modelValue", "placeholder"]
const _hoisted_453 = ["onClick", "title"]
const _hoisted_454 = {
  key: 1,
  style: {"grid-column":"1/-1","font-size":"12px","color":"var(--danger)"}
}
const _hoisted_455 = {
  key: 2,
  class: "rx-help",
  style: {"grid-column":"1/-1","font-size":"12px","border":"1px solid var(--border,#ccc)","border-radius":"8px","padding":"8px 10px","margin":"4px 0"}
}
const _hoisted_456 = { style: {"width":"100%","border-collapse":"collapse"} }
const _hoisted_457 = { style: {"text-align":"left"} }
const _hoisted_458 = { style: {"text-align":"left"} }
const _hoisted_459 = { style: {"text-align":"left"} }
const _hoisted_460 = { style: {"text-align":"left"} }
const _hoisted_461 = ["onClick", "title"]
const _hoisted_462 = { style: {"margin":"6px 0 4px 18px","padding":"0"} }
const _hoisted_463 = ["onUpdate:modelValue"]
const _hoisted_464 = { class: "cfg" }
const _hoisted_465 = ["onUpdate:modelValue"]
const _hoisted_466 = { class: "cfg" }
const _hoisted_467 = ["onUpdate:modelValue"]
const _hoisted_468 = { class: "flags" }
const _hoisted_469 = ["checked", "onChange"]
const _hoisted_470 = ["onUpdate:modelValue"]
const _hoisted_471 = ["onUpdate:modelValue"]
const _hoisted_472 = {
  key: 0,
  class: "show-flags"
}
const _hoisted_473 = ["onUpdate:modelValue"]
const _hoisted_474 = ["onUpdate:modelValue"]
const _hoisted_475 = ["onUpdate:modelValue"]
const _hoisted_476 = {
  key: 1,
  class: "concat-base"
}
const _hoisted_477 = ["value", "onChange"]
const _hoisted_478 = { value: 0 }
const _hoisted_479 = ["value"]
const _hoisted_480 = {
  key: 2,
  class: "concat-sep-inline"
}
const _hoisted_481 = ["onUpdate:modelValue"]
const _hoisted_482 = { value: "none" }
const _hoisted_483 = { value: "space" }
const _hoisted_484 = {
  key: 0,
  value: "fullspace"
}
const _hoisted_485 = { value: "custom" }
const _hoisted_486 = { value: "paren" }
const _hoisted_487 = {
  key: 1,
  value: "parenfull"
}
const _hoisted_488 = ["onUpdate:modelValue", "placeholder"]
const _hoisted_489 = ["title"]
const _hoisted_490 = { class: "modal-foot" }
const _hoisted_491 = {
  key: 8,
  class: "modal-mask"
}
const _hoisted_492 = { class: "modal sm" }
const _hoisted_493 = { class: "modal-head" }
const _hoisted_494 = { class: "modal-body" }
const _hoisted_495 = { class: "field" }
const _hoisted_496 = { class: "dup-check" }
const _hoisted_497 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"6px"} }
const _hoisted_498 = { class: "modal-foot" }
const _hoisted_499 = ["disabled"]
const _hoisted_500 = {
  key: 9,
  class: "modal-mask"
}
const _hoisted_501 = { class: "modal wide" }
const _hoisted_502 = { class: "modal-head" }
const _hoisted_503 = { class: "modal-body" }
const _hoisted_504 = { style: {"color":"var(--muted)","font-size":"13px","margin-top":"0"} }
const _hoisted_505 = {
  key: 0,
  class: "reorder-byfield"
}
const _hoisted_506 = { class: "reorder-byfield-head" }
const _hoisted_507 = { class: "reorder-keynum" }
const _hoisted_508 = ["onUpdate:modelValue"]
const _hoisted_509 = { value: "" }
const _hoisted_510 = ["value"]
const _hoisted_511 = ["onUpdate:modelValue"]
const _hoisted_512 = { value: "asc" }
const _hoisted_513 = { value: "desc" }
const _hoisted_514 = ["onClick", "title"]
const _hoisted_515 = { class: "reorder-byfield-actions" }
const _hoisted_516 = ["disabled"]
const _hoisted_517 = { class: "reorder-listhead" }
const _hoisted_518 = { class: "reorder-list" }
const _hoisted_519 = ["onDragover", "onDrop", "onDragleave"]
const _hoisted_520 = ["onDragstart", "title"]
const _hoisted_521 = { class: "reorder-num" }
const _hoisted_522 = { class: "reorder-cell" }
const _hoisted_523 = { class: "reorder-title" }
const _hoisted_524 = {
  key: 0,
  class: "reorder-sub"
}
const _hoisted_525 = ["disabled", "aria-label", "title", "onClick"]
const _hoisted_526 = ["disabled", "aria-label", "title", "onClick"]
const _hoisted_527 = { class: "modal-foot" }
const _hoisted_528 = ["disabled"]
const _hoisted_529 = {
  key: 10,
  class: "modal-mask"
}
const _hoisted_530 = { class: "modal" }
const _hoisted_531 = { class: "modal-head" }
const _hoisted_532 = { class: "modal-body settings-body" }
const _hoisted_533 = { class: "field-row" }
const _hoisted_534 = { class: "field" }
const _hoisted_535 = {
  class: "field",
  style: {"max-width":"190px"}
}
const _hoisted_536 = { class: "iconpick-head" }
const _hoisted_537 = ["title"]
const _hoisted_538 = ["placeholder"]
const _hoisted_539 = { class: "field" }
const _hoisted_540 = ["placeholder"]
const _hoisted_541 = { class: "field" }
const _hoisted_542 = {
  class: "lock-toggle",
  style: {"display":"flex","align-items":"center","gap":"8px","cursor":"pointer"}
}
const _hoisted_543 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_544 = {
  key: 0,
  class: "field",
  style: {"margin-top":"8px"}
}
const _hoisted_545 = ["placeholder"]
const _hoisted_546 = {
  key: 0,
  class: "share-err"
}
const _hoisted_547 = { class: "modal-foot" }
const _hoisted_548 = ["disabled"]
const _hoisted_549 = { class: "modal sm" }
const _hoisted_550 = { class: "modal-head" }
const _hoisted_551 = { class: "modal-body" }
const _hoisted_552 = { class: "field" }
const _hoisted_553 = ["placeholder"]
const _hoisted_554 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_555 = { class: "cat-picks" }
const _hoisted_556 = ["onClick"]
const _hoisted_557 = { class: "modal-foot" }
const _hoisted_558 = {
  key: 12,
  class: "modal-mask"
}
const _hoisted_559 = { class: "modal coll-settings" }
const _hoisted_560 = { class: "modal-head" }
const _hoisted_561 = { class: "modal-body settings-body" }
const _hoisted_562 = {
  key: 0,
  class: "share-note"
}
const _hoisted_563 = {
  key: 1,
  class: "set-tabs",
  role: "tablist"
}
const _hoisted_564 = ["aria-selected", "title", "onClick"]
const _hoisted_565 = { class: "ic" }
const _hoisted_566 = { key: 2 }
const _hoisted_567 = { class: "field" }
const _hoisted_568 = { class: "field" }
const _hoisted_569 = ["placeholder"]
const _hoisted_570 = {
  class: "cat-picks",
  style: {"margin-top":"6px"}
}
const _hoisted_571 = ["onClick"]
const _hoisted_572 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_573 = { class: "field" }
const _hoisted_574 = ["placeholder"]
const _hoisted_575 = { class: "field-row" }
const _hoisted_576 = { class: "field" }
const _hoisted_577 = { class: "field" }
const _hoisted_578 = { class: "iconpick-head" }
const _hoisted_579 = ["title"]
const _hoisted_580 = ["placeholder"]
const _hoisted_581 = { class: "field" }
const _hoisted_582 = { style: {"display":"flex","gap":"8px","align-items":"center"} }
const _hoisted_583 = ["placeholder"]
const _hoisted_584 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_585 = { class: "field" }
const _hoisted_586 = { value: "" }
const _hoisted_587 = { value: "google" }
const _hoisted_588 = { value: "yahoo" }
const _hoisted_589 = { value: "osm" }
const _hoisted_590 = { value: "apple" }
const _hoisted_591 = { value: "bing" }
const _hoisted_592 = { key: 3 }
const _hoisted_593 = {
  key: 0,
  class: "field"
}
const _hoisted_594 = {
  class: "lock-toggle",
  style: {"display":"flex","align-items":"center","gap":"8px","cursor":"pointer"}
}
const _hoisted_595 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_596 = {
  key: 1,
  class: "field"
}
const _hoisted_597 = {
  class: "lock-toggle",
  style: {"display":"flex","align-items":"center","gap":"8px","cursor":"pointer"}
}
const _hoisted_598 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_599 = {
  key: 0,
  class: "field",
  style: {"margin-top":"8px"}
}
const _hoisted_600 = ["placeholder"]
const _hoisted_601 = {
  key: 4,
  class: "share-tab"
}
const _hoisted_602 = { style: {"font-size":"12px","color":"var(--muted)","margin-bottom":"10px"} }
const _hoisted_603 = { class: "share-body" }
const _hoisted_604 = {
  key: 0,
  class: "share-list"
}
const _hoisted_605 = { class: "share-user" }
const _hoisted_606 = ["value", "onChange"]
const _hoisted_607 = { value: "view" }
const _hoisted_608 = { value: "edit" }
const _hoisted_609 = { value: "delete" }
const _hoisted_610 = ["title"]
const _hoisted_611 = ["title"]
const _hoisted_612 = ["value", "onChange", "title"]
const _hoisted_613 = ["title"]
const _hoisted_614 = ["title"]
const _hoisted_615 = ["onClick", "title"]
const _hoisted_616 = ["onClick", "title"]
const _hoisted_617 = { class: "share-add" }
const _hoisted_618 = { class: "share-top" }
const _hoisted_619 = {
  key: 0,
  class: "share-search"
}
const _hoisted_620 = ["placeholder"]
const _hoisted_621 = {
  key: 0,
  class: "share-none"
}
const _hoisted_622 = {
  key: 1,
  class: "share-results"
}
const _hoisted_623 = ["onClick"]
const _hoisted_624 = { class: "muted" }
const _hoisted_625 = {
  key: 1,
  class: "share-picked"
}
const _hoisted_626 = { class: "share-user" }
const _hoisted_627 = { class: "muted" }
const _hoisted_628 = ["title"]
const _hoisted_629 = { class: "perm-label" }
const _hoisted_630 = /*#__PURE__*/_createElementVNode("span", {
  class: "perm-arrow",
  "aria-hidden": "true"
}, "⌄", -1 /* HOISTED */)
const _hoisted_631 = ["onClick"]
const _hoisted_632 = { class: "share-opts" }
const _hoisted_633 = { class: "so-row" }
const _hoisted_634 = { class: "sub" }
const _hoisted_635 = { class: "control" }
const _hoisted_636 = ["placeholder"]
const _hoisted_637 = ["title"]
const _hoisted_638 = { class: "so-row" }
const _hoisted_639 = { class: "sub" }
const _hoisted_640 = { class: "control" }
const _hoisted_641 = ["title"]
const _hoisted_642 = {
  key: 0,
  class: "so-row so-secret"
}
const _hoisted_643 = { style: {"display":"flex","align-items":"center","gap":"6px"} }
const _hoisted_644 = { class: "muted so-hint" }
const _hoisted_645 = {
  key: 0,
  class: "share-notice",
  style: {"font-size":"13px","background":"color-mix(in srgb,var(--primary,#3b82f6) 12%,transparent)","padding":"8px 10px","border-radius":"8px","margin":"6px 0","user-select":"all"}
}
const _hoisted_646 = {
  key: 1,
  class: "share-err"
}
const _hoisted_647 = ["disabled"]
const _hoisted_648 = {
  key: 0,
  class: "field"
}
const _hoisted_649 = { style: {"display":"flex","gap":"8px","flex-wrap":"wrap"} }
const _hoisted_650 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_651 = {
  key: 1,
  class: "field"
}
const _hoisted_652 = { style: {"display":"flex","gap":"8px","flex-wrap":"wrap","align-items":"center"} }
const _hoisted_653 = {
  key: 0,
  style: {"font-size":"12px","color":"var(--muted)"}
}
const _hoisted_654 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_655 = { class: "field" }
const _hoisted_656 = { style: {"display":"flex","gap":"8px","flex-wrap":"wrap"} }
const _hoisted_657 = ["disabled", "title"]
const _hoisted_658 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_659 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"2px"} }
const _hoisted_660 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"2px"} }
const _hoisted_661 = { class: "field" }
const _hoisted_662 = { style: {"display":"flex","gap":"8px","flex-wrap":"wrap","align-items":"center"} }
const _hoisted_663 = {
  key: 0,
  style: {"font-size":"12px","color":"var(--muted)"}
}
const _hoisted_664 = { style: {"display":"flex","gap":"8px","flex-wrap":"wrap","align-items":"center","margin-top":"10px"} }
const _hoisted_665 = {
  key: 0,
  style: {"font-size":"12px","color":"var(--muted)"}
}
const _hoisted_666 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_667 = { class: "field" }
const _hoisted_668 = { style: {"display":"flex","gap":"8px","flex-wrap":"wrap","align-items":"center"} }
const _hoisted_669 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_670 = { class: "modal-foot" }
const _hoisted_671 = { class: "modal sm" }
const _hoisted_672 = { class: "modal-head" }
const _hoisted_673 = ["disabled"]
const _hoisted_674 = { class: "modal-body" }
const _hoisted_675 = { style: {"font-size":"15px","margin-top":"0"} }
const _hoisted_676 = { style: {"display":"flex","flex-direction":"column","gap":"4px","padding":"10px 12px","background":"var(--surface-2)","border":"1px solid var(--border)","border-radius":"10px","font-size":"13px","word-break":"break-all"} }
const _hoisted_677 = { style: {"color":"var(--muted)"} }
const _hoisted_678 = /*#__PURE__*/_createElementVNode("div", null, "↓", -1 /* HOISTED */)
const _hoisted_679 = { style: {"font-weight":"700"} }
const _hoisted_680 = { class: "modal-foot" }
const _hoisted_681 = ["disabled"]
const _hoisted_682 = ["disabled"]
const _hoisted_683 = { class: "modal sm secret-modal" }
const _hoisted_684 = { class: "modal-head" }
const _hoisted_685 = { class: "modal-body" }
const _hoisted_686 = { class: "secret-lead" }
const _hoisted_687 = { class: "secret-cells" }
const _hoisted_688 = ["value", "onInput", "onKeydown"]
const _hoisted_689 = {
  key: 0,
  class: "share-err",
  style: {"text-align":"center"}
}
const _hoisted_690 = { class: "modal-foot" }
const _hoisted_691 = ["disabled"]
const _hoisted_692 = { class: "modal sm" }
const _hoisted_693 = { class: "modal-head" }
const _hoisted_694 = { class: "modal-body" }
const _hoisted_695 = { style: {"margin-top":"0","color":"var(--muted)"} }
const _hoisted_696 = { class: "field" }
const _hoisted_697 = {
  key: 0,
  class: "share-err"
}
const _hoisted_698 = { class: "modal-foot" }
const _hoisted_699 = ["disabled"]
const _hoisted_700 = {
  key: 16,
  class: "modal-mask"
}
const _hoisted_701 = { class: "modal wide" }
const _hoisted_702 = { class: "modal-head" }
const _hoisted_703 = { class: "modal-body" }
const _hoisted_704 = { style: {"margin":"0 0 10px","color":"var(--muted)","font-size":"13px"} }
const _hoisted_705 = { style: {"display":"flex","gap":"8px","flex-wrap":"wrap","align-items":"center"} }
const _hoisted_706 = ["disabled"]
const _hoisted_707 = { class: "filepick" }
const _hoisted_708 = { class: "btn sm" }
const _hoisted_709 = { class: "filepick-name" }
const _hoisted_710 = {
  key: 0,
  style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"}
}
const _hoisted_711 = { style: {"font-size":"12px","color":"var(--muted)","margin":"6px 0 10px"} }
const _hoisted_712 = { class: "field" }
const _hoisted_713 = { class: "field" }
const _hoisted_714 = { class: "filepick" }
const _hoisted_715 = { class: "btn sm" }
const _hoisted_716 = { class: "filepick-name" }
const _hoisted_717 = {
  key: 2,
  style: {"margin-top":"10px","color":"var(--muted)"}
}
const _hoisted_718 = {
  key: 3,
  style: {"margin-top":"10px","color":"var(--danger)"}
}
const _hoisted_719 = { style: {"margin-bottom":"10px"} }
const _hoisted_720 = { class: "chip" }
const _hoisted_721 = { class: "chip" }
const _hoisted_722 = {
  key: 0,
  class: "chip"
}
const _hoisted_723 = {
  key: 0,
  style: {"margin-bottom":"10px","font-size":"12px","color":"var(--muted)"}
}
const _hoisted_724 = { class: "field" }
const _hoisted_725 = {
  key: 1,
  style: {"color":"var(--danger)","font-size":"13px","margin-bottom":"8px"}
}
const _hoisted_726 = {
  key: 2,
  style: {"color":"var(--muted)","font-size":"12px","margin-bottom":"8px"}
}
const _hoisted_727 = {
  key: 3,
  style: {"margin":"8px 0"}
}
const _hoisted_728 = { style: {"height":"8px","border-radius":"4px","background":"var(--surface-2)","overflow":"hidden"} }
const _hoisted_729 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_730 = {
  key: 4,
  style: {"margin-top":"8px","color":"var(--danger)"}
}
const _hoisted_731 = { class: "modal-foot" }
const _hoisted_732 = ["disabled"]
const _hoisted_733 = ["disabled"]
const _hoisted_734 = ["disabled"]
const _hoisted_735 = ["disabled"]
const _hoisted_736 = {
  key: 17,
  class: "modal-mask"
}
const _hoisted_737 = { class: "modal wide" }
const _hoisted_738 = { class: "modal-head" }
const _hoisted_739 = { class: "modal-body" }
const _hoisted_740 = {
  key: 0,
  style: {"margin":"0 0 10px","color":"var(--muted)","font-size":"13px"}
}
const _hoisted_741 = { style: {"margin":"0 0 6px","color":"var(--muted)","font-size":"13px"} }
const _hoisted_742 = { style: {"margin":"0 0 10px","color":"var(--muted)","font-size":"13px"} }
const _hoisted_743 = { style: {"display":"flex","gap":"8px","flex-wrap":"wrap","align-items":"center"} }
const _hoisted_744 = ["disabled"]
const _hoisted_745 = {
  key: 0,
  class: "filepick"
}
const _hoisted_746 = { class: "btn sm" }
const _hoisted_747 = { class: "filepick-name" }
const _hoisted_748 = {
  key: 1,
  class: "filepick-name"
}
const _hoisted_749 = {
  key: 2,
  style: {"margin-top":"8px","color":"var(--danger)","font-size":"13px"}
}
const _hoisted_750 = {
  class: "field",
  style: {"margin-top":"10px"}
}
const _hoisted_751 = { class: "field" }
const _hoisted_752 = { class: "filepick" }
const _hoisted_753 = { class: "btn sm" }
const _hoisted_754 = { class: "filepick-name" }
const _hoisted_755 = {
  key: 4,
  style: {"margin-top":"10px","color":"var(--muted)"}
}
const _hoisted_756 = { style: {"margin-bottom":"10px","display":"flex","gap":"6px","flex-wrap":"wrap"} }
const _hoisted_757 = { class: "chip" }
const _hoisted_758 = { class: "chip" }
const _hoisted_759 = {
  key: 0,
  class: "chip"
}
const _hoisted_760 = { class: "chip" }
const _hoisted_761 = {
  key: 0,
  style: {"margin-bottom":"10px","font-size":"12px","color":"var(--muted)"}
}
const _hoisted_762 = {
  key: 1,
  style: {"margin":"8px 0"}
}
const _hoisted_763 = {
  key: 2,
  class: "field"
}
const _hoisted_764 = { style: {"max-height":"140px","overflow":"auto","font-size":"13px"} }
const _hoisted_765 = { style: {"color":"var(--muted)"} }
const _hoisted_766 = {
  key: 3,
  class: "field"
}
const _hoisted_767 = { style: {"max-height":"140px","overflow":"auto","font-size":"13px"} }
const _hoisted_768 = { style: {"color":"var(--muted)"} }
const _hoisted_769 = {
  key: 4,
  class: "field"
}
const _hoisted_770 = { style: {"font-size":"12px","color":"var(--muted)","margin-bottom":"4px"} }
const _hoisted_771 = { style: {"max-height":"200px","overflow":"auto","font-size":"13px"} }
const _hoisted_772 = { style: {"flex":"1","min-width":"12em"} }
const _hoisted_773 = { style: {"color":"var(--muted)"} }
const _hoisted_774 = {
  key: 0,
  style: {"color":"var(--muted)"}
}
const _hoisted_775 = { style: {"font-weight":"normal","display":"flex","gap":"4px","align-items":"center"} }
const _hoisted_776 = ["name", "onUpdate:modelValue"]
const _hoisted_777 = { style: {"color":"var(--muted)","font-size":"11px"} }
const _hoisted_778 = { style: {"font-weight":"normal","display":"flex","gap":"4px","align-items":"center"} }
const _hoisted_779 = ["name", "onUpdate:modelValue"]
const _hoisted_780 = { style: {"color":"var(--muted)","font-size":"11px"} }
const _hoisted_781 = {
  key: 5,
  class: "field"
}
const _hoisted_782 = { style: {"max-height":"110px","overflow":"auto","font-size":"13px"} }
const _hoisted_783 = { style: {"display":"flex","gap":"6px","align-items":"center","margin-top":"6px","font-weight":"normal"} }
const _hoisted_784 = {
  key: 6,
  class: "field"
}
const _hoisted_785 = { style: {"max-height":"110px","overflow":"auto","font-size":"13px"} }
const _hoisted_786 = { style: {"display":"flex","gap":"6px","align-items":"center","margin-top":"6px","font-weight":"normal"} }
const _hoisted_787 = {
  key: 7,
  style: {"font-size":"12px","color":"var(--muted)","margin-bottom":"8px"}
}
const _hoisted_788 = {
  key: 8,
  style: {"color":"var(--danger)","font-size":"13px","margin-bottom":"8px"}
}
const _hoisted_789 = {
  key: 9,
  style: {"margin":"8px 0"}
}
const _hoisted_790 = { style: {"height":"8px","border-radius":"4px","background":"var(--surface-2)","overflow":"hidden"} }
const _hoisted_791 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_792 = { style: {"margin-bottom":"10px","display":"flex","gap":"6px","flex-wrap":"wrap"} }
const _hoisted_793 = { class: "chip" }
const _hoisted_794 = { class: "chip" }
const _hoisted_795 = { class: "chip" }
const _hoisted_796 = {
  key: 0,
  class: "chip"
}
const _hoisted_797 = {
  key: 0,
  style: {"margin-bottom":"10px","font-size":"12px","color":"var(--muted)"}
}
const _hoisted_798 = {
  key: 1,
  style: {"margin":"8px 0"}
}
const _hoisted_799 = {
  key: 2,
  class: "field"
}
const _hoisted_800 = { style: {"max-height":"160px","overflow":"auto","font-size":"13px"} }
const _hoisted_801 = { style: {"color":"var(--muted)"} }
const _hoisted_802 = {
  key: 3,
  class: "field"
}
const _hoisted_803 = { style: {"max-height":"120px","overflow":"auto","font-size":"13px"} }
const _hoisted_804 = {
  key: 4,
  class: "field"
}
const _hoisted_805 = { style: {"max-height":"120px","overflow":"auto","font-size":"13px"} }
const _hoisted_806 = { style: {"display":"flex","gap":"6px","align-items":"center","margin-top":"6px","font-weight":"normal"} }
const _hoisted_807 = { style: {"font-size":"12px","color":"var(--muted)"} }
const _hoisted_808 = {
  key: 5,
  style: {"color":"var(--danger)","font-size":"13px","margin-bottom":"8px"}
}
const _hoisted_809 = {
  key: 6,
  style: {"margin":"8px 0"}
}
const _hoisted_810 = { style: {"height":"8px","border-radius":"4px","background":"var(--surface-2)","overflow":"hidden"} }
const _hoisted_811 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_812 = {
  key: 3,
  style: {"margin-top":"8px","color":"var(--danger)"}
}
const _hoisted_813 = { class: "modal-foot" }
const _hoisted_814 = ["disabled"]
const _hoisted_815 = ["disabled"]
const _hoisted_816 = ["disabled"]
const _hoisted_817 = ["disabled"]
const _hoisted_818 = ["disabled"]
const _hoisted_819 = {
  key: 18,
  class: "modal-mask"
}
const _hoisted_820 = { class: "modal" }
const _hoisted_821 = { class: "modal-head" }
const _hoisted_822 = { class: "modal-body" }
const _hoisted_823 = { style: {"margin":"0 0 12px","color":"var(--muted)","font-size":"13px"} }
const _hoisted_824 = { class: "field" }
const _hoisted_825 = { class: "field" }
const _hoisted_826 = { class: "field" }
const _hoisted_827 = { value: "standard" }
const _hoisted_828 = { value: "strong" }
const _hoisted_829 = { style: {"font-size":"12px","color":"var(--muted)"} }
const _hoisted_830 = {
  key: 0,
  style: {"margin-top":"10px","color":"var(--muted)"}
}
const _hoisted_831 = {
  key: 1,
  style: {"margin-top":"10px","color":"var(--danger)"}
}
const _hoisted_832 = { class: "modal-foot" }
const _hoisted_833 = ["disabled"]
const _hoisted_834 = ["disabled"]
const _hoisted_835 = {
  key: 19,
  class: "modal-mask"
}
const _hoisted_836 = { class: "modal wide" }
const _hoisted_837 = { class: "modal-head" }
const _hoisted_838 = { class: "modal-body" }
const _hoisted_839 = { style: {"margin-top":"0","color":"var(--muted)","font-size":"13px"} }
const _hoisted_840 = /*#__PURE__*/_createElementVNode("br", null, null, -1 /* HOISTED */)
const _hoisted_841 = { class: "filepick" }
const _hoisted_842 = { class: "btn sm" }
const _hoisted_843 = { class: "filepick-name" }
const _hoisted_844 = { style: {"margin":"12px 0 6px","color":"var(--muted)","font-size":"12px"} }
const _hoisted_845 = ["placeholder"]
const _hoisted_846 = { style: {"margin-bottom":"10px"} }
const _hoisted_847 = { class: "chip" }
const _hoisted_848 = { class: "chip" }
const _hoisted_849 = { class: "field" }
const _hoisted_850 = { class: "field" }
const _hoisted_851 = { class: "iconpick-head" }
const _hoisted_852 = ["title"]
const _hoisted_853 = ["placeholder"]
const _hoisted_854 = { style: {"color":"var(--muted)","font-size":"12px","margin":"4px 0 8px"} }
const _hoisted_855 = ["onUpdate:modelValue", "placeholder"]
const _hoisted_856 = ["onUpdate:modelValue"]
const _hoisted_857 = { value: "text" }
const _hoisted_858 = { value: "textarea" }
const _hoisted_859 = { value: "password" }
const _hoisted_860 = /*#__PURE__*/_createElementVNode("option", { value: "url" }, "URL", -1 /* HOISTED */)
const _hoisted_861 = { value: "email" }
const _hoisted_862 = { value: "tel" }
const _hoisted_863 = { value: "address" }
const _hoisted_864 = { value: "date" }
const _hoisted_865 = { value: "number" }
const _hoisted_866 = { value: "image" }
const _hoisted_867 = ["title"]
const _hoisted_868 = { class: "flags" }
const _hoisted_869 = ["checked", "onChange"]
const _hoisted_870 = ["onUpdate:modelValue"]
const _hoisted_871 = { class: "modal-foot" }
const _hoisted_872 = ["disabled"]
const _hoisted_873 = {
  key: 20,
  class: "modal-mask"
}
const _hoisted_874 = { class: "modal" }
const _hoisted_875 = { class: "modal-head" }
const _hoisted_876 = ["disabled"]
const _hoisted_877 = { class: "modal-body" }
const _hoisted_878 = {
  key: 0,
  class: "empty"
}
const _hoisted_879 = {
  key: 1,
  class: "empty"
}
const _hoisted_880 = { style: {"margin-top":"0","font-size":"13px","color":"var(--muted)"} }
const _hoisted_881 = { class: "field" }
const _hoisted_882 = { value: "all" }
const _hoisted_883 = ["value"]
const _hoisted_884 = { class: "field" }
const _hoisted_885 = ["placeholder"]
const _hoisted_886 = { class: "field" }
const _hoisted_887 = { class: "iconpick-head" }
const _hoisted_888 = ["title"]
const _hoisted_889 = ["placeholder"]
const _hoisted_890 = {
  key: 0,
  style: {"color":"var(--danger)","font-size":"13px"}
}
const _hoisted_891 = { class: "modal-foot" }
const _hoisted_892 = ["disabled"]
const _hoisted_893 = ["disabled"]
const _hoisted_894 = {
  key: 21,
  class: "modal-mask"
}
const _hoisted_895 = { class: "modal" }
const _hoisted_896 = { class: "modal-head" }
const _hoisted_897 = ["disabled"]
const _hoisted_898 = { class: "modal-body" }
const _hoisted_899 = {
  key: 0,
  class: "empty"
}
const _hoisted_900 = {
  key: 1,
  class: "empty"
}
const _hoisted_901 = {
  key: 2,
  class: "empty"
}
const _hoisted_902 = { style: {"margin-top":"0","font-size":"13px","color":"var(--muted)"} }
const _hoisted_903 = { class: "field" }
const _hoisted_904 = ["value"]
const _hoisted_905 = { class: "field" }
const _hoisted_906 = ["placeholder"]
const _hoisted_907 = { class: "field" }
const _hoisted_908 = { class: "iconpick-head" }
const _hoisted_909 = ["title"]
const _hoisted_910 = ["placeholder"]
const _hoisted_911 = {
  key: 0,
  style: {"color":"var(--danger)","font-size":"13px"}
}
const _hoisted_912 = { class: "modal-foot" }
const _hoisted_913 = ["disabled"]
const _hoisted_914 = ["disabled"]
const _hoisted_915 = {
  key: 22,
  class: "modal-mask"
}
const _hoisted_916 = { class: "modal wide" }
const _hoisted_917 = { class: "modal-head" }
const _hoisted_918 = { class: "modal-body" }
const _hoisted_919 = { class: "field" }
const _hoisted_920 = { style: {"font-size":"14px","color":"var(--muted)"} }
const _hoisted_921 = { class: "field" }
const _hoisted_922 = { class: "radios" }
const _hoisted_923 = { class: "field" }
const _hoisted_924 = ["value"]
const _hoisted_925 = { value: "" }
const _hoisted_926 = { value: "__newcoll__" }
const _hoisted_927 = ["value"]
const _hoisted_928 = {
  key: 0,
  class: "field"
}
const _hoisted_929 = ["placeholder"]
const _hoisted_930 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_931 = { style: {"color":"var(--muted)","font-size":"12px","margin":"6px 0 8px"} }
const _hoisted_932 = ["title"]
const _hoisted_933 = { class: "ms-label" }
const _hoisted_934 = {
  key: 0,
  class: "ms-sample"
}
const _hoisted_935 = {
  key: 1,
  class: "ms-empty"
}
const _hoisted_936 = /*#__PURE__*/_createElementVNode("span", { class: "map-arrow" }, "→", -1 /* HOISTED */)
const _hoisted_937 = ["onUpdate:modelValue"]
const _hoisted_938 = { value: "" }
const _hoisted_939 = ["value"]
const _hoisted_940 = { value: "__new__" }
const _hoisted_941 = {
  class: "field",
  style: {"margin-top":"12px"}
}
const _hoisted_942 = { value: "" }
const _hoisted_943 = ["value"]
const _hoisted_944 = { class: "modal-foot" }
const _hoisted_945 = ["disabled"]
const _hoisted_946 = {
  key: 23,
  class: "modal-mask"
}
const _hoisted_947 = { class: "modal" }
const _hoisted_948 = { class: "modal-head set-head" }
const _hoisted_949 = /*#__PURE__*/_createElementVNode("span", { class: "ic big" }, "⚙", -1 /* HOISTED */)
const _hoisted_950 = { class: "dim" }
const _hoisted_951 = ["title", "aria-label"]
const _hoisted_952 = /*#__PURE__*/_createElementVNode("svg", { viewBox: "0 0 24 24" }, [
  /*#__PURE__*/_createElementVNode("path", { d: "M18 6L6 18" }),
  /*#__PURE__*/_createElementVNode("path", { d: "M6 6l12 12" })
], -1 /* HOISTED */)
const _hoisted_953 = [
  _hoisted_952
]
const _hoisted_954 = { class: "modal-body settings-body" }
const _hoisted_955 = {
  class: "set-tabs",
  role: "tablist"
}
const _hoisted_956 = ["aria-selected", "title", "onClick"]
const _hoisted_957 = { class: "ic" }
const _hoisted_958 = { class: "set-group" }
const _hoisted_959 = /*#__PURE__*/_createElementVNode("span", { class: "ic" }, "🎨", -1 /* HOISTED */)
const _hoisted_960 = { class: "theme-picks" }
const _hoisted_961 = ["onClick"]
const _hoisted_962 = /*#__PURE__*/_createElementVNode("i", { class: "bar" }, null, -1 /* HOISTED */)
const _hoisted_963 = /*#__PURE__*/_createElementVNode("i", { class: "line" }, null, -1 /* HOISTED */)
const _hoisted_964 = /*#__PURE__*/_createElementVNode("i", { class: "line short" }, null, -1 /* HOISTED */)
const _hoisted_965 = [
  _hoisted_962,
  _hoisted_963,
  _hoisted_964
]
const _hoisted_966 = { class: "dim" }
const _hoisted_967 = {
  key: 0,
  class: "tick"
}
const _hoisted_968 = { class: "dim tiny" }
const _hoisted_969 = { class: "fl" }
const _hoisted_970 = { value: "auto" }
const _hoisted_971 = ["value"]
const _hoisted_972 = { class: "dim tiny" }
const _hoisted_973 = { class: "dim tiny" }
const _hoisted_974 = { class: "fl" }
const _hoisted_975 = ["aria-label"]
const _hoisted_976 = { value: "front" }
const _hoisted_977 = { value: "back" }
const _hoisted_978 = { class: "dim tiny" }
const _hoisted_979 = { class: "fl" }
const _hoisted_980 = { class: "ai-widthbox" }
const _hoisted_981 = ["min", "max", "aria-label"]
const _hoisted_982 = ["aria-label"]
const _hoisted_983 = /*#__PURE__*/_createElementVNode("option", { value: "px" }, "px", -1 /* HOISTED */)
const _hoisted_984 = /*#__PURE__*/_createElementVNode("option", { value: "%" }, "%", -1 /* HOISTED */)
const _hoisted_985 = [
  _hoisted_983,
  _hoisted_984
]
const _hoisted_986 = { class: "dim tiny" }
const _hoisted_987 = { class: "set-group" }
const _hoisted_988 = /*#__PURE__*/_createElementVNode("span", { class: "ic" }, "📁", -1 /* HOISTED */)
const _hoisted_989 = { class: "fl-row" }
const _hoisted_990 = ["placeholder", "aria-label"]
const _hoisted_991 = { class: "dim tiny" }
const _hoisted_992 = { class: "dim tiny" }
const _hoisted_993 = { class: "on" }
const _hoisted_994 = { key: 0 }
const _hoisted_995 = { class: "fl-row act" }
const _hoisted_996 = { class: "dim" }
const _hoisted_997 = { class: "fl-row act" }
const _hoisted_998 = { class: "dim" }
const _hoisted_999 = { class: "fl-row act" }
const _hoisted_1000 = { class: "dim" }
const _hoisted_1001 = { class: "dim tiny" }
const _hoisted_1002 = { class: "fl-row" }
const _hoisted_1003 = { class: "set-group" }
const _hoisted_1004 = /*#__PURE__*/_createElementVNode("span", { class: "ic" }, "💾", -1 /* HOISTED */)
const _hoisted_1005 = { class: "dim tiny" }
const _hoisted_1006 = { class: "fl-row" }
const _hoisted_1007 = { class: "modal-foot" }
const _hoisted_1008 = { class: "modal" }
const _hoisted_1009 = { class: "modal-head" }
const _hoisted_1010 = { class: "modal-body" }
const _hoisted_1011 = { style: {"margin-top":"0"} }
const _hoisted_1012 = {
  key: 0,
  style: {"font-size":"12px","color":"var(--muted)"}
}
const _hoisted_1013 = { class: "modal-foot" }
const _hoisted_1014 = ["disabled"]
const _hoisted_1015 = ["disabled"]
const _hoisted_1016 = ["disabled"]
const _hoisted_1017 = { class: "modal" }
const _hoisted_1018 = { class: "modal-head" }
const _hoisted_1019 = ["disabled"]
const _hoisted_1020 = { class: "modal-body" }
const _hoisted_1021 = { style: {"margin-top":"0"} }
const _hoisted_1022 = {
  key: 0,
  class: "confirm-check",
  style: {"align-items":"flex-start","margin-top":"6px"}
}
const _hoisted_1023 = /*#__PURE__*/_createElementVNode("br", null, null, -1 /* HOISTED */)
const _hoisted_1024 = { style: {"font-size":"12px","color":"var(--muted)"} }
const _hoisted_1025 = {
  key: 1,
  style: {"font-size":"13px","color":"var(--muted)","margin-top":"6px"}
}
const _hoisted_1026 = /*#__PURE__*/_createElementVNode("br", null, null, -1 /* HOISTED */)
const _hoisted_1027 = {
  key: 1,
  style: {"color":"var(--danger)","font-size":"13px","background":"color-mix(in srgb,var(--danger) 12%,transparent)","padding":"8px 10px","border-radius":"8px","margin-top":"10px"}
}
const _hoisted_1028 = { class: "modal-foot" }
const _hoisted_1029 = ["disabled"]
const _hoisted_1030 = ["disabled"]
const _hoisted_1031 = { class: "modal" }
const _hoisted_1032 = { class: "modal-head" }
const _hoisted_1033 = {
  key: 0,
  style: {"font-weight":"400","font-size":"14px","color":"var(--muted)"}
}
const _hoisted_1034 = { class: "modal-body" }
const _hoisted_1035 = {
  key: 0,
  class: "empty"
}
const _hoisted_1036 = {
  key: 1,
  class: "hist-list"
}
const _hoisted_1037 = { class: "hist-when" }
const _hoisted_1038 = { class: "hist-sum" }
const _hoisted_1039 = { key: 0 }
const _hoisted_1040 = {
  key: 1,
  class: "hist-tag"
}
const _hoisted_1041 = ["disabled", "onClick"]
const _hoisted_1042 = { class: "modal" }
const _hoisted_1043 = { class: "modal-head" }
const _hoisted_1044 = {
  key: 0,
  style: {"font-weight":"400","font-size":"14px","color":"var(--muted)"}
}
const _hoisted_1045 = { class: "modal-body" }
const _hoisted_1046 = {
  class: "hist-bar",
  style: {"display":"flex","gap":"8px","align-items":"center","margin-bottom":"10px"}
}
const _hoisted_1047 = ["disabled"]
const _hoisted_1048 = /*#__PURE__*/_createElementVNode("span", { style: {"flex":"1"} }, null, -1 /* HOISTED */)
const _hoisted_1049 = { style: {"font-size":"12px","color":"var(--muted)","margin-bottom":"8px"} }
const _hoisted_1050 = {
  key: 0,
  class: "empty"
}
const _hoisted_1051 = {
  key: 1,
  class: "hist-list"
}
const _hoisted_1052 = ["title"]
const _hoisted_1053 = { class: "hist-icon" }
const _hoisted_1054 = { class: "hist-main" }
const _hoisted_1055 = { class: "hist-head" }
const _hoisted_1056 = { class: "hist-op" }
const _hoisted_1057 = { class: "hist-sum" }
const _hoisted_1058 = { class: "hist-when" }
const _hoisted_1059 = {
  key: 0,
  class: "hist-lines"
}
const _hoisted_1060 = {
  key: 0,
  class: "hist-tag"
}
const _hoisted_1061 = ["disabled", "onClick", "title"]
const _hoisted_1062 = {
  key: 28,
  class: "modal-mask"
}
const _hoisted_1063 = { class: "modal" }
const _hoisted_1064 = { class: "modal-head" }
const _hoisted_1065 = ["disabled"]
const _hoisted_1066 = {
  key: 0,
  style: {"margin-top":"0","font-size":"13px","color":"var(--muted)"}
}
const _hoisted_1067 = { class: "field" }
const _hoisted_1068 = { class: "confirm-check" }
const _hoisted_1069 = {
  class: "field",
  style: {"margin-top":"8px"}
}
const _hoisted_1070 = { class: "field" }
const _hoisted_1071 = { style: {"font-size":"13px","color":"var(--muted)","margin-top":"0"} }
const _hoisted_1072 = {
  key: 2,
  style: {"color":"var(--danger)","font-size":"13px"}
}
const _hoisted_1073 = {
  key: 3,
  style: {"font-size":"13px","color":"var(--muted)"}
}
const _hoisted_1074 = { class: "modal-foot" }
const _hoisted_1075 = ["disabled"]
const _hoisted_1076 = ["disabled"]
const _hoisted_1077 = {
  key: 29,
  class: "modal-mask"
}
const _hoisted_1078 = { class: "modal" }
const _hoisted_1079 = { class: "modal-head" }
const _hoisted_1080 = ["disabled"]
const _hoisted_1081 = { class: "modal-body" }
const _hoisted_1082 = { class: "filepick" }
const _hoisted_1083 = { class: "btn sm" }
const _hoisted_1084 = { class: "filepick-name" }
const _hoisted_1085 = {
  class: "field",
  style: {"margin-top":"12px"}
}
const _hoisted_1086 = { class: "field" }
const _hoisted_1087 = { style: {"font-size":"12px","color":"var(--muted)","margin-top":"4px"} }
const _hoisted_1088 = { class: "field" }
const _hoisted_1089 = { class: "radios" }
const _hoisted_1090 = { style: {"color":"var(--danger)","font-size":"13px","background":"color-mix(in srgb,var(--danger) 12%,transparent)","padding":"8px 10px","border-radius":"8px"} }
const _hoisted_1091 = { class: "confirm-check" }
const _hoisted_1092 = {
  key: 1,
  style: {"color":"var(--danger)","font-size":"13px","margin-top":"8px"}
}
const _hoisted_1093 = {
  key: 2,
  style: {"font-size":"13px","color":"var(--muted)","margin-top":"8px"}
}
const _hoisted_1094 = { class: "modal-foot" }
const _hoisted_1095 = ["disabled"]
const _hoisted_1096 = ["disabled"]
const _hoisted_1097 = {
  key: 30,
  class: "modal-mask"
}
const _hoisted_1098 = { class: "modal" }
const _hoisted_1099 = { class: "modal-head" }
const _hoisted_1100 = ["disabled"]
const _hoisted_1101 = { class: "modal-body" }
const _hoisted_1102 = { style: {"margin-top":"0","font-size":"13px"} }
const _hoisted_1103 = { style: {"color":"var(--danger)","font-size":"13px","background":"color-mix(in srgb,var(--danger) 12%,transparent)","padding":"8px 10px","border-radius":"8px"} }
const _hoisted_1104 = { class: "field" }
const _hoisted_1105 = { class: "field" }
const _hoisted_1106 = { style: {"display":"flex","align-items":"center","gap":"6px","font-size":"13px","color":"var(--muted)"} }
const _hoisted_1107 = {
  key: 0,
  style: {"color":"var(--danger)","font-size":"13px","margin-top":"8px"}
}
const _hoisted_1108 = {
  key: 1,
  style: {"font-size":"13px","color":"var(--muted)","margin-top":"8px"}
}
const _hoisted_1109 = { class: "modal-foot" }
const _hoisted_1110 = ["disabled"]
const _hoisted_1111 = ["disabled"]
const _hoisted_1112 = {
  key: 31,
  class: "modal-mask"
}
const _hoisted_1113 = { class: "modal" }
const _hoisted_1114 = { class: "modal-head" }
const _hoisted_1115 = ["disabled"]
const _hoisted_1116 = { class: "modal-body" }
const _hoisted_1117 = { style: {"margin-top":"0","font-size":"13px","color":"var(--muted)"} }
const _hoisted_1118 = { class: "field" }
const _hoisted_1119 = { class: "field" }
const _hoisted_1120 = { class: "field" }
const _hoisted_1121 = {
  key: 0,
  style: {"color":"var(--danger)","font-size":"13px"}
}
const _hoisted_1122 = {
  key: 1,
  style: {"font-size":"13px","color":"var(--muted)"}
}
const _hoisted_1123 = { class: "modal-foot" }
const _hoisted_1124 = ["disabled"]
const _hoisted_1125 = ["disabled"]
const _hoisted_1126 = {
  key: 32,
  class: "modal-mask"
}
const _hoisted_1127 = { class: "modal" }
const _hoisted_1128 = { class: "modal-head" }
const _hoisted_1129 = ["disabled"]
const _hoisted_1130 = { class: "modal-body" }
const _hoisted_1131 = { style: {"margin-top":"0","font-size":"13px"} }
const _hoisted_1132 = { style: {"color":"var(--danger)","font-size":"13px","background":"color-mix(in srgb,var(--danger) 12%,transparent)","padding":"8px 10px","border-radius":"8px"} }
const _hoisted_1133 = { class: "field" }
const _hoisted_1134 = {
  key: 0,
  style: {"color":"var(--danger)","font-size":"13px"}
}
const _hoisted_1135 = {
  key: 1,
  style: {"font-size":"13px","color":"var(--muted)"}
}
const _hoisted_1136 = { class: "modal-foot" }
const _hoisted_1137 = ["disabled"]
const _hoisted_1138 = ["disabled"]
const _hoisted_1139 = { class: "modal" }
const _hoisted_1140 = { class: "modal-head" }
const _hoisted_1141 = { class: "modal-body" }
const _hoisted_1142 = { style: {"font-size":"15px","margin-top":"0"} }
const _hoisted_1143 = { style: {"color":"var(--danger)","font-size":"13px"} }
const _hoisted_1144 = { class: "confirm-check" }
const _hoisted_1145 = { class: "modal-foot" }
const _hoisted_1146 = ["disabled"]
const _hoisted_1147 = { class: "modal" }
const _hoisted_1148 = { class: "modal-head" }
const _hoisted_1149 = { class: "modal-body" }
const _hoisted_1150 = { style: {"font-size":"14px","margin-top":"0"} }
const _hoisted_1151 = { style: {"margin":"8px 0","padding-left":"20px","color":"var(--danger)","font-size":"13px"} }
const _hoisted_1152 = { style: {"color":"var(--danger)","font-size":"13px"} }
const _hoisted_1153 = {
  key: 0,
  style: {"font-size":"13px","color":"var(--muted)","margin-top":"8px"}
}
const _hoisted_1154 = { style: {"margin":"6px 0 0","padding-left":"20px"} }
const _hoisted_1155 = { class: "confirm-check" }
const _hoisted_1156 = { class: "modal-foot" }
const _hoisted_1157 = ["disabled"]
const _hoisted_1158 = { class: "modal" }
const _hoisted_1159 = { class: "modal-head" }
const _hoisted_1160 = {
  class: "modal-body",
  style: {"display":"flex","flex-direction":"column","align-items":"center","gap":"10px"}
}
const _hoisted_1161 = { style: {"margin":"0","color":"var(--muted)","font-size":"12px","align-self":"flex-start"} }
const _hoisted_1162 = ["src"]
const _hoisted_1163 = { class: "modal-foot" }
const _hoisted_1164 = ["disabled"]
const _hoisted_1165 = { class: "modal" }
const _hoisted_1166 = { class: "modal-head" }
const _hoisted_1167 = { class: "modal-body" }
const _hoisted_1168 = {
  key: 0,
  class: "empty"
}
const _hoisted_1169 = {
  key: 1,
  class: "empty"
}
const _hoisted_1170 = /*#__PURE__*/_createElementVNode("br", null, null, -1 /* HOISTED */)
const _hoisted_1171 = { style: {"margin-top":"0","color":"var(--muted)","font-size":"13px"} }
const _hoisted_1172 = {
  key: 0,
  class: "empty"
}
const _hoisted_1173 = /*#__PURE__*/_createElementVNode("br", null, null, -1 /* HOISTED */)
const _hoisted_1174 = {
  key: 1,
  class: "note-list"
}
const _hoisted_1175 = ["onClick"]
const _hoisted_1176 = { class: "ni-title" }
const _hoisted_1177 = { class: "ni-cat" }
const _hoisted_1178 = { style: {"font-size":"12px","color":"var(--muted)","margin-bottom":"6px"} }
const _hoisted_1179 = {
  key: 0,
  class: "empty"
}
const _hoisted_1180 = {
  key: 1,
  class: "note-list"
}
const _hoisted_1181 = ["onClick"]
const _hoisted_1182 = { class: "ni-title" }
const _hoisted_1183 = { class: "modal-foot" }
const _hoisted_1184 = { class: "modal" }
const _hoisted_1185 = { class: "modal-head" }
const _hoisted_1186 = { class: "modal-body" }
const _hoisted_1187 = { class: "fp-path" }
const _hoisted_1188 = ["disabled"]
const _hoisted_1189 = { class: "fp-cur" }
const _hoisted_1190 = {
  key: 0,
  class: "empty"
}
const _hoisted_1191 = {
  key: 1,
  class: "empty"
}
const _hoisted_1192 = {
  key: 2,
  class: "empty"
}
const _hoisted_1193 = {
  key: 3,
  class: "note-list fp-list"
}
const _hoisted_1194 = ["onClick", "onDblclick"]
const _hoisted_1195 = { class: "ni-title" }
const _hoisted_1196 = { class: "ni-cat" }
const _hoisted_1197 = { class: "modal-foot" }
const _hoisted_1198 = ["disabled"]
const _hoisted_1199 = ["placeholder"]
const _hoisted_1200 = { class: "emoji-tabs" }
const _hoisted_1201 = ["title", "onClick"]
const _hoisted_1202 = { class: "emoji-palette" }
const _hoisted_1203 = { class: "emoji-cat" }
const _hoisted_1204 = {
  key: 0,
  class: "emoji-none"
}
const _hoisted_1205 = {
  key: 1,
  class: "emoji-none"
}
const _hoisted_1206 = { class: "emoji-grid" }
const _hoisted_1207 = ["onClick", "title"]
const _hoisted_1208 = { class: "pwgen-head" }
const _hoisted_1209 = { class: "pwgen-out" }
const _hoisted_1210 = ["title"]
const _hoisted_1211 = ["title"]
const _hoisted_1212 = { class: "pwgen-meter" }
const _hoisted_1213 = { class: "pwgen-strength" }
const _hoisted_1214 = { class: "muted" }
const _hoisted_1215 = { key: 0 }
const _hoisted_1216 = { class: "pwgen-row" }
const _hoisted_1217 = { class: "sub" }
const _hoisted_1218 = ["min", "max"]
const _hoisted_1219 = ["min", "max"]
const _hoisted_1220 = {
  key: 0,
  class: "pwgen-opts"
}
const _hoisted_1221 = { class: "pwgen-note" }
const _hoisted_1222 = { class: "pwgen-classes" }
const _hoisted_1223 = { class: "pwgen-hdr" }
const _hoisted_1224 = { class: "pwgen-mmhdr" }
const _hoisted_1225 = { class: "pwgen-cls-on" }
const _hoisted_1226 = ["checked", "disabled", "onChange"]
const _hoisted_1227 = {
  key: 0,
  class: "pwgen-mm"
}
const _hoisted_1228 = ["max", "value", "onChange", "title"]
const _hoisted_1229 = /*#__PURE__*/_createElementVNode("span", { class: "pwgen-mm-sep" }, "/", -1 /* HOISTED */)
const _hoisted_1230 = ["max", "value", "placeholder", "onChange", "title"]
const _hoisted_1231 = {
  key: 0,
  class: "pwgen-symsel"
}
const _hoisted_1232 = { class: "pwgen-symsel-head" }
const _hoisted_1233 = { class: "sub" }
const _hoisted_1234 = { class: "pwgen-symgrid" }
const _hoisted_1235 = ["title", "onClick"]
const _hoisted_1236 = { class: "pwgen-opts" }
const _hoisted_1237 = ["disabled"]
const _hoisted_1238 = ["disabled"]
const _hoisted_1239 = {
  key: 2,
  class: "pwgen-note"
}
const _hoisted_1240 = {
  key: 3,
  class: "pwgen-err"
}
const _hoisted_1241 = { class: "pwgen-foot" }
const _hoisted_1242 = ["disabled"]
const _hoisted_1243 = {
  key: 40,
  class: "toast"
}
const _hoisted_1244 = {
  key: 0,
  class: "hd"
}
const _hoisted_1245 = {
  key: 0,
  class: "sep"
}
const _hoisted_1246 = ["disabled", "onClick"]
const _hoisted_1247 = {
  key: 0,
  class: "s"
}

return function render(_ctx, _cache) {
  return (_openBlock(), _createElementBlock(_Fragment, null, [
    (_ctx.authenticated === null)
      ? (_openBlock(), _createElementBlock("div", _hoisted_1, [
          _createElementVNode("div", _hoisted_2, [
            _hoisted_3,
            _createElementVNode("p", null, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */)
          ])
        ]))
      : (_ctx.enc.enabled && !_ctx.enc.unlocked)
        ? (_openBlock(), _createElementBlock("div", _hoisted_4, [
            _createElementVNode("form", {
              class: "login-card",
              onSubmit: _cache[2] || (_cache[2] = _withModifiers((...args) => (_ctx.doUnlock && _ctx.doUnlock(...args)), ["prevent"]))
            }, [
              _hoisted_5,
              _createElementVNode("h2", _hoisted_6, _toDisplayString(_ctx.t('Locked')), 1 /* TEXT */),
              _createElementVNode("p", _hoisted_7, _toDisplayString(_ctx.t('Enter your master key to unlock.')), 1 /* TEXT */),
              _withDirectives(_createElementVNode("input", {
                type: "password",
                "onUpdate:modelValue": _cache[0] || (_cache[0] = $event => ((_ctx.unlockKey) = $event)),
                placeholder: _ctx.t('Master key'),
                autofocus: "",
                autocomplete: "off",
                style: {"width":"100%","padding":"11px 12px","border-radius":"10px","border":"1px solid var(--border)","background":"var(--surface-2)","color":"var(--text)","margin-bottom":"8px"}
              }, null, 8 /* PROPS */, _hoisted_8), [
                [_vModelText, _ctx.unlockKey]
              ]),
              _createElementVNode("label", _hoisted_9, [
                _withDirectives(_createElementVNode("input", {
                  type: "checkbox",
                  "onUpdate:modelValue": _cache[1] || (_cache[1] = $event => ((_ctx.unlockRemember) = $event))
                }, null, 512 /* NEED_PATCH */), [
                  [_vModelCheckbox, _ctx.unlockRemember]
                ]),
                _createTextVNode(" " + _toDisplayString(_ctx.t('Remember on this device (no re-entry until logout)')), 1 /* TEXT */)
              ]),
              (_ctx.unlockErr)
                ? (_openBlock(), _createElementBlock("div", _hoisted_10, _toDisplayString(_ctx.unlockErr), 1 /* TEXT */))
                : _createCommentVNode("v-if", true),
              _createElementVNode("button", {
                type: "submit",
                class: "btn primary block",
                disabled: _ctx.encForm.busy
              }, _toDisplayString(_ctx.t('🔓 Unlock')), 9 /* TEXT, PROPS */, _hoisted_11)
            ], 32 /* NEED_HYDRATION */)
          ]))
        : (_openBlock(), _createElementBlock("div", {
            key: 2,
            class: _normalizeClass(["layout", { 'has-ai': _ctx.ai.show }])
          }, [
            _createElementVNode("div", {
              class: _normalizeClass(["backdrop", {show: _ctx.sidebarOpen}]),
              onClick: _cache[3] || (_cache[3] = $event => (_ctx.sidebarOpen=false))
            }, null, 2 /* CLASS */),
            _createElementVNode("aside", {
              class: _normalizeClass(["sidebar", {open: _ctx.sidebarOpen}])
            }, [
              _createElementVNode("div", _hoisted_12, [
                _hoisted_13,
                (_ctx.version)
                  ? (_openBlock(), _createElementBlock("span", _hoisted_15, "v" + _toDisplayString(_ctx.version), 1 /* TEXT */))
                  : _createCommentVNode("v-if", true)
              ]),
              _createElementVNode("button", {
                class: _normalizeClass(["coll-home", {active: !_ctx.current}]),
                onClick: _cache[4] || (_cache[4] = (...args) => (_ctx.goHome && _ctx.goHome(...args))),
                title: _ctx.t('Show every collection on the home screen')
              }, [
                _createTextVNode("🗂️ "),
                _createElementVNode("span", _hoisted_17, _toDisplayString(_ctx.t('Categories: {c}', { c: _ctx.categoryNames.length })), 1 /* TEXT */),
                _hoisted_18,
                _createElementVNode("span", _hoisted_19, _toDisplayString(_ctx.t('Collections: {n}', { n: _ctx.collections.length })), 1 /* TEXT */)
              ], 10 /* CLASS, PROPS */, _hoisted_16),
              _createElementVNode("datalist", _hoisted_20, [
                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.categoryNames, (n) => {
                  return (_openBlock(), _createElementBlock("option", {
                    key: n,
                    value: n
                  }, null, 8 /* PROPS */, _hoisted_21))
                }), 128 /* KEYED_FRAGMENT */))
              ]),
              _createElementVNode("nav", _hoisted_22, [
                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.collGroups, (g) => {
                  return (_openBlock(), _createElementBlock(_Fragment, {
                    key: 'g:' + g.key
                  }, [
                    _createElementVNode("div", {
                      class: _normalizeClass(["cat-head", {fixed: g.fixed, collapsed: _ctx.catOpen !== g.key, dragging: _ctx.catDrag.from === g.key, dragover: _ctx.catDrag.over === g.key || (_ctx.collDrag.from !== null && _ctx.collDrag.overCat === g.key), 'has-active': !!(_ctx.current && g.items.some((it) => it.c.id === _ctx.current.id))}]),
                      draggable: !g.fixed,
                      title: g.fixed ? _ctx.t('Collections in no category. Always at the top.') : (g.note ? g.note + '\n\n' : '') + _ctx.t('Drag to reorder the categories'),
                      onClick: $event => (_ctx.toggleCat(g.key)),
                      onContextmenu: $event => (_ctx.ctxCat($event, g)),
                      onDragstart: $event => (_ctx.catDragStart(g, $event)),
                      onDragover: _withModifiers($event => (_ctx.catDragOver(g)), ["prevent"]),
                      onDragleave: $event => (_ctx.catDragLeave(g)),
                      onDrop: _withModifiers($event => (_ctx.catDrop(g)), ["prevent"]),
                      onDragend: _cache[5] || (_cache[5] = (...args) => (_ctx.catDragEnd && _ctx.catDragEnd(...args)))
                    }, [
                      _createElementVNode("span", _hoisted_24, _toDisplayString(_ctx.catOpen !== g.key ? '▸' : '▾'), 1 /* TEXT */),
                      _createElementVNode("span", _hoisted_25, _toDisplayString(g.fixed ? '📥' : (g.icon || '📂')), 1 /* TEXT */),
                      _createElementVNode("span", _hoisted_26, _toDisplayString(g.name), 1 /* TEXT */),
                      (g.secret)
                        ? (_openBlock(), _createElementBlock("span", {
                            key: 0,
                            class: "cat-sec",
                            title: _ctx.t('Secret category')
                          }, "🕶️", 8 /* PROPS */, _hoisted_27))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("span", _hoisted_28, _toDisplayString(g.items.length), 1 /* TEXT */),
                      (!g.fixed)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 1,
                            type: "button",
                            class: "icon-btn row-menu",
                            "aria-haspopup": "menu",
                            "aria-label": g.name,
                            onClick: _withModifiers($event => (_ctx.ctxDots($event, 'ctxCat', g)), ["stop"])
                          }, "⋯", 8 /* PROPS */, _hoisted_29))
                        : _createCommentVNode("v-if", true)
                    ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_23),
                    (_ctx.catOpen === g.key)
                      ? (_openBlock(true), _createElementBlock(_Fragment, { key: 0 }, _renderList(g.items, ({ c, ci }) => {
                          return (_openBlock(), _createElementBlock("div", {
                            key: c.id,
                            class: "coll-row"
                          }, [
                            _createElementVNode("button", {
                              class: _normalizeClass(["coll-item", {active: _ctx.current && _ctx.current.id===c.id, dragging: _ctx.collDrag.from===ci, dragover: _ctx.collDrag.over===ci}]),
                              onContextmenu: $event => (_ctx.ctxColl($event, c)),
                              draggable: "true",
                              onClick: $event => (_ctx.selectCollection(c.id)),
                              onDragstart: $event => (_ctx.cDragStart(ci, $event)),
                              onDragover: _withModifiers($event => (_ctx.cDragOver(ci)), ["prevent"]),
                              onDragleave: $event => (_ctx.cDragLeave(ci)),
                              onDrop: _withModifiers($event => (_ctx.cDrop(ci)), ["prevent"]),
                              onDragend: _cache[6] || (_cache[6] = (...args) => (_ctx.cDragEnd && _ctx.cDragEnd(...args))),
                              onMouseenter: $event => (_ctx.showCollTip(c, $event)),
                              onMousemove: _cache[7] || (_cache[7] = $event => (_ctx.moveCollTip($event))),
                              onMouseleave: _cache[8] || (_cache[8] = (...args) => (_ctx.hideCollTip && _ctx.hideCollTip(...args))),
                              onFocus: $event => (_ctx.showCollTip(c, $event)),
                              onBlur: _cache[9] || (_cache[9] = (...args) => (_ctx.hideCollTip && _ctx.hideCollTip(...args)))
                            }, [
                              _createElementVNode("span", {
                                class: "ci-bar",
                                style: _normalizeStyle({background: c.color})
                              }, null, 4 /* STYLE */),
                              (_ctx.shareBadge(c))
                                ? (_openBlock(), _createElementBlock("span", {
                                    key: 0,
                                    class: "share-badge",
                                    title: _ctx.shareBadgeTitle(c)
                                  }, _toDisplayString(_ctx.shareBadge(c)), 9 /* TEXT, PROPS */, _hoisted_31))
                                : _createCommentVNode("v-if", true),
                              _createElementVNode("span", _hoisted_32, _toDisplayString(c.icon), 1 /* TEXT */),
                              _createElementVNode("span", _hoisted_33, _toDisplayString(c.name), 1 /* TEXT */),
                              (c.secret)
                                ? (_openBlock(), _createElementBlock("span", {
                                    key: 1,
                                    class: "ci-lock",
                                    title: _ctx.t('Secret collection')
                                  }, "🕶️", 8 /* PROPS */, _hoisted_34))
                                : _createCommentVNode("v-if", true),
                              (c.locked)
                                ? (_openBlock(), _createElementBlock("span", {
                                    key: 2,
                                    class: "ci-lock",
                                    title: _ctx.t('Edit lock (view only)')
                                  }, "🔒", 8 /* PROPS */, _hoisted_35))
                                : _createCommentVNode("v-if", true),
                              _createElementVNode("span", _hoisted_36, _toDisplayString(c.record_count), 1 /* TEXT */)
                            ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_30),
                            _createElementVNode("button", {
                              type: "button",
                              class: "icon-btn row-menu",
                              "aria-haspopup": "menu",
                              "aria-label": c.name,
                              onClick: $event => (_ctx.ctxDots($event, 'ctxColl', c))
                            }, "⋯", 8 /* PROPS */, _hoisted_37)
                          ]))
                        }), 128 /* KEYED_FRAGMENT */))
                      : _createCommentVNode("v-if", true)
                  ], 64 /* STABLE_FRAGMENT */))
                }), 128 /* KEYED_FRAGMENT */)),
                (!_ctx.collections.length)
                  ? (_openBlock(), _createElementBlock("div", _hoisted_38, [
                      _createElementVNode("div", null, _toDisplayString(_ctx.t('No collections yet')), 1 /* TEXT */)
                    ]))
                  : _createCommentVNode("v-if", true)
              ]),
              (_ctx.collTip.show)
                ? (_openBlock(), _createElementBlock("div", {
                    key: 0,
                    class: "coll-tip",
                    style: _normalizeStyle({left: _ctx.collTip.x + 'px', top: _ctx.collTip.y + 'px'})
                  }, [
                    _createElementVNode("div", _hoisted_39, _toDisplayString(_ctx.collTip.name), 1 /* TEXT */),
                    _createElementVNode("div", _hoisted_40, _toDisplayString(_ctx.collTip.desc), 1 /* TEXT */)
                  ], 4 /* STYLE */))
                : _createCommentVNode("v-if", true),
              _createElementVNode("div", _hoisted_41, [
                _createElementVNode("button", {
                  class: "btn primary block",
                  onClick: _cache[10] || (_cache[10] = (...args) => (_ctx.openTemplatePicker && _ctx.openTemplatePicker(...args)))
                }, _toDisplayString(_ctx.t('＋ New collection')), 1 /* TEXT */),
                _createElementVNode("button", {
                  type: "button",
                  class: "btn sm block",
                  onClick: _cache[11] || (_cache[11] = $event => (_ctx.openCategoryEdit(null))),
                  title: _ctx.t('Make a category, then drag collections onto its heading')
                }, "📂 " + _toDisplayString(_ctx.t('＋ New category')), 9 /* TEXT, PROPS */, _hoisted_42),
                _createElementVNode("button", {
                  class: _normalizeClass(["btn sm block secret-toggle", {on: _ctx.secretShown}]),
                  onClick: _cache[12] || (_cache[12] = (...args) => (_ctx.openSecretToggle && _ctx.openSecretToggle(...args))),
                  title: _ctx.t('Show or hide secret collections')
                }, _toDisplayString(_ctx.secretShown ? _ctx.t('🕶️ Hide secret collections') : _ctx.t('🕶️ Secret toggle')), 11 /* TEXT, CLASS, PROPS */, _hoisted_43),
                _createElementVNode("button", {
                  class: "btn sm block",
                  onClick: _cache[13] || (_cache[13] = (...args) => (_ctx.openSettings && _ctx.openSettings(...args))),
                  title: _ctx.t('Theme, storage location, etc.')
                }, _toDisplayString(_ctx.t('⚙️ Settings')), 9 /* TEXT, PROPS */, _hoisted_44)
              ])
            ], 2 /* CLASS */),
            _createElementVNode("main", _hoisted_45, [
              _createElementVNode("div", _hoisted_46, [
                _createElementVNode("button", {
                  class: "btn ghost hamburger",
                  onClick: _cache[14] || (_cache[14] = $event => (_ctx.sidebarOpen=true))
                }, "☰"),
                (_ctx.current)
                  ? (_openBlock(), _createElementBlock("div", _hoisted_47, [
                      (_ctx.shareBadge(_ctx.current))
                        ? (_openBlock(), _createElementBlock("span", {
                            key: 0,
                            class: "share-badge",
                            title: _ctx.shareBadgeTitle(_ctx.current)
                          }, _toDisplayString(_ctx.shareBadge(_ctx.current)), 9 /* TEXT, PROPS */, _hoisted_48))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("span", _hoisted_49, _toDisplayString(_ctx.current.icon), 1 /* TEXT */),
                      _createElementVNode("span", _hoisted_50, _toDisplayString(_ctx.current.name), 1 /* TEXT */)
                    ]))
                  : (_openBlock(), _createElementBlock("div", _hoisted_51, [
                      _createElementVNode("span", _hoisted_52, _toDisplayString(_ctx.t('All collections')), 1 /* TEXT */)
                    ])),
                _hoisted_53,
                (_ctx.current && _ctx.undoTop)
                  ? (_openBlock(), _createElementBlock("button", {
                      key: 2,
                      class: "btn ghost sm rb-undo",
                      onClick: _cache[15] || (_cache[15] = (...args) => (_ctx.doUndo && _ctx.doUndo(...args))),
                      title: _ctx.t('Undo: {what}', {what: _ctx.undoTop})
                    }, [
                      _createElementVNode("span", null, [
                        _createTextVNode("↶ "),
                        _createElementVNode("span", _hoisted_55, _toDisplayString(_ctx.t('Undo')), 1 /* TEXT */)
                      ])
                    ], 8 /* PROPS */, _hoisted_54))
                  : _createCommentVNode("v-if", true),
                (_ctx.current)
                  ? (_openBlock(), _createElementBlock("button", {
                      key: 3,
                      type: "button",
                      class: "btn ghost ph-only tb-more",
                      "aria-haspopup": "menu",
                      "aria-label": (_ctx.isOwner && !_ctx.isLocked ? _ctx.t('🧩 Edit collection') + ' / ' : '') + _ctx.t('⚙️ Collection settings'),
                      onClick: _cache[16] || (_cache[16] = (...args) => (_ctx.ctxMore && _ctx.ctxMore(...args)))
                    }, "⋯", 8 /* PROPS */, _hoisted_56))
                  : _createCommentVNode("v-if", true),
                (_ctx.current)
                  ? (_openBlock(), _createElementBlock("div", _hoisted_57, [
                      _createElementVNode("div", _hoisted_58, [
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.views, (v) => {
                          return (_openBlock(), _createElementBlock("button", {
                            key: v.key,
                            class: _normalizeClass(["vbtn", {on: _ctx.curView===v.key}]),
                            title: _ctx.t(v.label),
                            onClick: $event => (_ctx.setView(v.key)),
                            innerHTML: v.icon
                          }, null, 10 /* CLASS, PROPS */, _hoisted_59))
                        }), 128 /* KEYED_FRAGMENT */))
                      ]),
                      (_ctx.isOwner && !_ctx.isLocked)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            class: "btn sm",
                            onClick: _cache[17] || (_cache[17] = (...args) => (_ctx.openSchemaEditor && _ctx.openSchemaEditor(...args))),
                            title: _ctx.t('Edit fields (form)')
                          }, _toDisplayString(_ctx.t('🧩 Edit collection')), 9 /* TEXT, PROPS */, _hoisted_60))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("button", {
                        class: "btn sm",
                        onClick: _cache[18] || (_cache[18] = (...args) => (_ctx.openCollSettings && _ctx.openCollSettings(...args))),
                        title: _ctx.t('Collection name, description, color, etc.')
                      }, _toDisplayString(_ctx.t('⚙️ Collection settings')), 9 /* TEXT, PROPS */, _hoisted_61),
                      (_ctx.canEdit)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 1,
                            class: "btn accent sm",
                            onClick: _cache[19] || (_cache[19] = (...args) => (_ctx.openNewRecord && _ctx.openNewRecord(...args)))
                          }, _toDisplayString(_ctx.t('＋ New record')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      _hoisted_62
                    ]))
                  : _createCommentVNode("v-if", true)
              ]),
              _createElementVNode("div", {
                class: _normalizeClass(["content", {'content-table': _ctx.current && _ctx.curView==='table' && _ctx.records.length, 'content-note': _ctx.current && _ctx.curView==='note' && _ctx.records.length}]),
                onScroll: _cache[55] || (_cache[55] = (...args) => (_ctx.onScrollNearBottom && _ctx.onScrollNearBottom(...args)))
              }, [
                (!_ctx.current)
                  ? (_openBlock(), _createElementBlock("div", _hoisted_63, [
                      (_ctx.collections.length)
                        ? (_openBlock(true), _createElementBlock(_Fragment, { key: 0 }, _renderList(_ctx.collGroups, (g) => {
                            return (_openBlock(), _createElementBlock(_Fragment, {
                              key: 'h:' + g.key
                            }, [
                              (g.items.length)
                                ? (_openBlock(), _createElementBlock("h4", _hoisted_64, [
                                    _createElementVNode("span", null, _toDisplayString(g.fixed ? '📥' : (g.icon || '📂')), 1 /* TEXT */),
                                    _createTextVNode(" " + _toDisplayString(g.name) + " ", 1 /* TEXT */),
                                    (g.secret)
                                      ? (_openBlock(), _createElementBlock("span", {
                                          key: 0,
                                          title: _ctx.t('Secret category')
                                        }, "🕶️", 8 /* PROPS */, _hoisted_65))
                                      : _createCommentVNode("v-if", true),
                                    _createTextVNode(),
                                    _createElementVNode("span", _hoisted_66, _toDisplayString(g.items.length), 1 /* TEXT */)
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (g.items.length && g.note)
                                ? (_openBlock(), _createElementBlock("p", _hoisted_67, _toDisplayString(g.note), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                              (g.items.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_68, [
                                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(g.items, ({ c }) => {
                                      return (_openBlock(), _createElementBlock("button", {
                                        key: c.id,
                                        class: "home-card",
                                        onClick: $event => (_ctx.selectCollection(c.id))
                                      }, [
                                        _createElementVNode("span", {
                                          class: "hc-bar",
                                          style: _normalizeStyle({background: c.color})
                                        }, null, 4 /* STYLE */),
                                        _createElementVNode("div", {
                                          class: "hc-icon",
                                          style: _normalizeStyle({background: c.color + '22', color: c.color})
                                        }, [
                                          _createTextVNode(_toDisplayString(c.icon), 1 /* TEXT */),
                                          (_ctx.shareBadge(c))
                                            ? (_openBlock(), _createElementBlock("span", {
                                                key: 0,
                                                class: "hc-badge",
                                                title: _ctx.shareBadgeTitle(c)
                                              }, _toDisplayString(_ctx.shareBadge(c)), 9 /* TEXT, PROPS */, _hoisted_70))
                                            : _createCommentVNode("v-if", true)
                                        ], 4 /* STYLE */),
                                        _createElementVNode("div", _hoisted_71, [
                                          _createElementVNode("div", _hoisted_72, _toDisplayString(c.name), 1 /* TEXT */),
                                          _createElementVNode("div", _hoisted_73, _toDisplayString(c.description || _ctx.t('(no description)')), 1 /* TEXT */),
                                          _createElementVNode("div", _hoisted_74, _toDisplayString(_ctx.tn('{n} items', c.record_count, '{n} item')), 1 /* TEXT */)
                                        ])
                                      ], 8 /* PROPS */, _hoisted_69))
                                    }), 128 /* KEYED_FRAGMENT */))
                                  ]))
                                : _createCommentVNode("v-if", true)
                            ], 64 /* STABLE_FRAGMENT */))
                          }), 128 /* KEYED_FRAGMENT */))
                        : (_openBlock(), _createElementBlock("div", _hoisted_75, [
                            _hoisted_76,
                            _createElementVNode("p", null, [
                              _createTextVNode(_toDisplayString(_ctx.t('No collections yet.')), 1 /* TEXT */),
                              _hoisted_77,
                              _createTextVNode(_toDisplayString(_ctx.t('Create one from “＋ New collection” on the left.')), 1 /* TEXT */)
                            ]),
                            _createElementVNode("button", {
                              type: "button",
                              class: "btn primary ph-only",
                              onClick: _cache[20] || (_cache[20] = (...args) => (_ctx.openTemplatePicker && _ctx.openTemplatePicker(...args)))
                            }, _toDisplayString(_ctx.t('＋ New collection')), 1 /* TEXT */)
                          ]))
                    ]))
                  : (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                      _createElementVNode("div", _hoisted_78, [
                        _createElementVNode("div", _hoisted_79, [
                          _createElementVNode("button", {
                            type: "button",
                            class: _normalizeClass(["lt-toggle", {on: _ctx.selectionMode}]),
                            onClick: _cache[21] || (_cache[21] = (...args) => (_ctx.toggleSelectionMode && _ctx.toggleSelectionMode(...args))),
                            title: _ctx.t('Search, sort & bulk actions')
                          }, [
                            _createTextVNode("☰"),
                            _createElementVNode("span", _hoisted_81, _toDisplayString(_ctx.t('Search, sort & bulk actions')), 1 /* TEXT */)
                          ], 10 /* CLASS, PROPS */, _hoisted_80),
                          _createElementVNode("span", _hoisted_82, [
                            (_ctx.shareBadge(_ctx.current))
                              ? (_openBlock(), _createElementBlock("span", {
                                  key: 0,
                                  class: "share-badge",
                                  title: _ctx.shareBadgeTitle(_ctx.current)
                                }, _toDisplayString(_ctx.shareBadge(_ctx.current)), 9 /* TEXT, PROPS */, _hoisted_83))
                              : _createCommentVNode("v-if", true),
                            _createElementVNode("span", _hoisted_84, _toDisplayString(_ctx.current.icon), 1 /* TEXT */),
                            _createTextVNode(_toDisplayString(_ctx.current.name), 1 /* TEXT */)
                          ]),
                          (_ctx.records.length)
                            ? (_openBlock(), _createElementBlock("span", _hoisted_85, _toDisplayString(_ctx.t('{shown} / {total} items', {shown: _ctx.visibleRecords.length, total: _ctx.records.length})), 1 /* TEXT */))
                            : _createCommentVNode("v-if", true)
                        ]),
                        _withDirectives(_createElementVNode("div", _hoisted_86, [
                          _createElementVNode("div", _hoisted_87, [
                            _createElementVNode("div", _hoisted_88, [
                              _withDirectives(_createElementVNode("input", {
                                class: "searchinput",
                                "onUpdate:modelValue": _cache[22] || (_cache[22] = $event => ((_ctx.search) = $event)),
                                onInput: _cache[23] || (_cache[23] = (...args) => (_ctx.onSearchInput && _ctx.onSearchInput(...args))),
                                placeholder: _ctx.t('🔍 Search in this collection')
                              }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_89), [
                                [_vModelText, _ctx.search]
                              ]),
                              _createElementVNode("label", {
                                class: "search-mode",
                                title: _ctx.t('Treat the search text as a regular expression')
                              }, [
                                _withDirectives(_createElementVNode("input", {
                                  type: "checkbox",
                                  "onUpdate:modelValue": _cache[24] || (_cache[24] = $event => ((_ctx.searchRegex) = $event)),
                                  onChange: _cache[25] || (_cache[25] = (...args) => (_ctx.onSearchInput && _ctx.onSearchInput(...args)))
                                }, null, 544 /* NEED_HYDRATION, NEED_PATCH */), [
                                  [_vModelCheckbox, _ctx.searchRegex]
                                ]),
                                _createTextVNode(" " + _toDisplayString(_ctx.t('Regex')), 1 /* TEXT */)
                              ], 8 /* PROPS */, _hoisted_90),
                              (_ctx.searchRegex)
                                ? (_openBlock(), _createElementBlock("button", {
                                    key: 0,
                                    type: "button",
                                    class: _normalizeClass(["rx-help-btn", {on: _ctx.showRegexHelp}]),
                                    onClick: _cache[26] || (_cache[26] = $event => (_ctx.showRegexHelp = !_ctx.showRegexHelp)),
                                    title: _ctx.t('Show usable regular-expression syntax'),
                                    "aria-expanded": _ctx.showRegexHelp ? 'true' : 'false'
                                  }, "?", 10 /* CLASS, PROPS */, _hoisted_91))
                                : _createCommentVNode("v-if", true),
                              (_ctx.searchRegex && _ctx.searchBad)
                                ? (_openBlock(), _createElementBlock("span", _hoisted_92, "⚠️ " + _toDisplayString(_ctx.t('Invalid regular expression')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                              (_ctx.canEdit && !_ctx.isLocked)
                                ? (_openBlock(), _createElementBlock("label", {
                                    key: 2,
                                    class: "replace-toggle",
                                    title: _ctx.t('Find & replace text across the matched records')
                                  }, [
                                    _withDirectives(_createElementVNode("input", {
                                      type: "checkbox",
                                      "onUpdate:modelValue": _cache[27] || (_cache[27] = $event => ((_ctx.replaceOn) = $event))
                                    }, null, 512 /* NEED_PATCH */), [
                                      [_vModelCheckbox, _ctx.replaceOn]
                                    ]),
                                    _createTextVNode(" " + _toDisplayString(_ctx.t('Replace')), 1 /* TEXT */)
                                  ], 8 /* PROPS */, _hoisted_93))
                                : _createCommentVNode("v-if", true),
                              (_ctx.canEdit && !_ctx.isLocked && _ctx.replaceOn)
                                ? (_openBlock(), _createElementBlock(_Fragment, { key: 3 }, [
                                    _withDirectives(_createElementVNode("input", {
                                      class: "searchinput replaceinput",
                                      "onUpdate:modelValue": _cache[28] || (_cache[28] = $event => ((_ctx.replaceWith) = $event)),
                                      placeholder: _ctx.t('Replace with…')
                                    }, null, 8 /* PROPS */, _hoisted_94), [
                                      [_vModelText, _ctx.replaceWith]
                                    ]),
                                    (_ctx.search)
                                      ? (_openBlock(), _createElementBlock("span", _hoisted_95, _toDisplayString(_ctx.tn('{n} matched', _ctx.records.length, '{n} matched')), 1 /* TEXT */))
                                      : _createCommentVNode("v-if", true),
                                    _createElementVNode("button", {
                                      class: "btn sm sr-apply",
                                      disabled: !_ctx.search || _ctx.replaceBusy,
                                      onClick: _cache[29] || (_cache[29] = (...args) => (_ctx.applyReplace && _ctx.applyReplace(...args)))
                                    }, _toDisplayString(_ctx.replaceBusy ? _ctx.t('Replacing…') : _ctx.t('Replace all')), 9 /* TEXT, PROPS */, _hoisted_96)
                                  ], 64 /* STABLE_FRAGMENT */))
                                : _createCommentVNode("v-if", true)
                            ]),
                            (_ctx.searchRegex && _ctx.showRegexHelp)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_97, [
                                  _createElementVNode("div", _hoisted_98, [
                                    _createElementVNode("span", null, _toDisplayString(_ctx.regexHelpPage === 1 ? _ctx.t('Usable regular expressions') : _ctx.t('Examples')), 1 /* TEXT */),
                                    _createElementVNode("span", _hoisted_99, [
                                      _createElementVNode("button", {
                                        type: "button",
                                        class: "rx-nav",
                                        disabled: _ctx.regexHelpPage === 1,
                                        onClick: _cache[30] || (_cache[30] = $event => (_ctx.regexHelpPage = 1)),
                                        title: _ctx.t('Previous')
                                      }, "‹", 8 /* PROPS */, _hoisted_100),
                                      _createElementVNode("span", _hoisted_101, _toDisplayString(_ctx.regexHelpPage) + " / 2", 1 /* TEXT */),
                                      _createElementVNode("button", {
                                        type: "button",
                                        class: "rx-nav",
                                        disabled: _ctx.regexHelpPage === 2,
                                        onClick: _cache[31] || (_cache[31] = $event => (_ctx.regexHelpPage = 2)),
                                        title: _ctx.t('Next')
                                      }, "›", 8 /* PROPS */, _hoisted_102)
                                    ])
                                  ]),
                                  _createElementVNode("table", _hoisted_103, [
                                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList((_ctx.regexHelpPage === 1 ? _ctx.regexHelpRows : _ctx.regexExampleRows), (row) => {
                                      return (_openBlock(), _createElementBlock("tr", {
                                        key: row.p
                                      }, [
                                        _createElementVNode("td", _hoisted_104, [
                                          _createElementVNode("code", null, _toDisplayString(row.p), 1 /* TEXT */)
                                        ]),
                                        _createElementVNode("td", _hoisted_105, _toDisplayString(row.d), 1 /* TEXT */),
                                        _createElementVNode("td", _hoisted_106, [
                                          _createElementVNode("code", null, _toDisplayString(row.e), 1 /* TEXT */)
                                        ])
                                      ]))
                                    }), 128 /* KEYED_FRAGMENT */))
                                  ]),
                                  (_ctx.regexHelpPage === 1)
                                    ? (_openBlock(), _createElementBlock("ul", _hoisted_107, [
                                        _createElementVNode("li", null, _toDisplayString(_ctx.t('Matching is case-sensitive. Put (?i) at the start of the pattern to ignore case.')), 1 /* TEXT */),
                                        _createElementVNode("li", null, _toDisplayString(_ctx.t('Unicode text such as Japanese is supported.')), 1 /* TEXT */),
                                        _createElementVNode("li", null, _toDisplayString(_ctx.t('In the replacement text, $1 $2 … insert the captured groups.')), 1 /* TEXT */)
                                      ]))
                                    : (_openBlock(), _createElementBlock("ul", _hoisted_108, [
                                        _createElementVNode("li", null, _toDisplayString(_ctx.t('The right column shows text that would match.')), 1 /* TEXT */)
                                      ]))
                                ]))
                              : _createCommentVNode("v-if", true)
                          ]),
                          _createElementVNode("div", {
                            class: _normalizeClass(["lt-actions", {picked: _ctx.selectedIds.length}])
                          }, [
                            _createElementVNode("span", _hoisted_109, _toDisplayString(_ctx.selectedIds.length ? _ctx.tn('{n} selected', _ctx.selectedIds.length, '{n} selected') : _ctx.t('Select records')), 1 /* TEXT */),
                            _createElementVNode("button", {
                              class: "btn sm ghost",
                              onClick: _cache[32] || (_cache[32] = (...args) => (_ctx.selectAll && _ctx.selectAll(...args))),
                              disabled: !_ctx.records.length
                            }, _toDisplayString(_ctx.t('Select all')), 9 /* TEXT, PROPS */, _hoisted_110),
                            _createElementVNode("button", {
                              class: "btn sm ghost",
                              disabled: !_ctx.selectedIds.length,
                              onClick: _cache[33] || (_cache[33] = (...args) => (_ctx.clearSelection && _ctx.clearSelection(...args)))
                            }, _toDisplayString(_ctx.t('Clear')), 9 /* TEXT, PROPS */, _hoisted_111),
                            _hoisted_112,
                            _createElementVNode("span", {
                              class: "sortgroup",
                              title: _ctx.t('Display order — only changes how records are shown here')
                            }, [
                              _createElementVNode("span", _hoisted_114, "👁 " + _toDisplayString(_ctx.t('Sort')), 1 /* TEXT */),
                              _createElementVNode("select", {
                                class: "sortselect",
                                value: _ctx.normSort(_ctx.current.record_sort),
                                onChange: _cache[34] || (_cache[34] = $event => (_ctx.setSort($event.target.value))),
                                title: _ctx.t('Display order — only changes how records are shown here')
                              }, [
                                _createElementVNode("option", _hoisted_116, _toDisplayString(_ctx.t('Registration order (oldest first)')), 1 /* TEXT */),
                                _createElementVNode("option", _hoisted_117, _toDisplayString(_ctx.t('Registration order (newest first)')), 1 /* TEXT */),
                                _createElementVNode("option", _hoisted_118, _toDisplayString(_ctx.t('By name (character code, ascending)')), 1 /* TEXT */),
                                _createElementVNode("option", _hoisted_119, _toDisplayString(_ctx.t('By name (character code, descending)')), 1 /* TEXT */)
                              ], 40 /* PROPS, NEED_HYDRATION */, _hoisted_115)
                            ], 8 /* PROPS */, _hoisted_113),
                            (_ctx.canEdit && _ctx.records.length>1)
                              ? (_openBlock(), _createElementBlock("button", {
                                  key: 0,
                                  class: "btn sm reorder-open",
                                  onClick: _cache[35] || (_cache[35] = (...args) => (_ctx.openReorder && _ctx.openReorder(...args))),
                                  title: _ctx.t('Edit the saved registration order of the records (drag, or sort by up to 5 fields)')
                                }, "⇅ " + _toDisplayString(_ctx.t('Edit saved order')), 9 /* TEXT, PROPS */, _hoisted_120))
                              : _createCommentVNode("v-if", true),
                            (_ctx.canEdit)
                              ? (_openBlock(), _createElementBlock("button", {
                                  key: 1,
                                  class: "btn sm",
                                  disabled: !_ctx.selectedIds.length,
                                  onClick: _cache[36] || (_cache[36] = (...args) => (_ctx.duplicateInPlace && _ctx.duplicateInPlace(...args))),
                                  title: _ctx.t('Duplicate within this collection')
                                }, _toDisplayString(_ctx.t('Duplicate')), 9 /* TEXT, PROPS */, _hoisted_121))
                              : _createCommentVNode("v-if", true),
                            (_ctx.isOwner && !_ctx.isLocked)
                              ? (_openBlock(), _createElementBlock("button", {
                                  key: 2,
                                  class: "btn sm",
                                  disabled: !_ctx.selectedIds.length,
                                  onClick: _cache[37] || (_cache[37] = $event => (_ctx.openTransferBulk('copy')))
                                }, _toDisplayString(_ctx.t('Copy to collection')), 9 /* TEXT, PROPS */, _hoisted_122))
                              : _createCommentVNode("v-if", true),
                            (_ctx.isOwner && !_ctx.isLocked)
                              ? (_openBlock(), _createElementBlock("button", {
                                  key: 3,
                                  class: "btn sm",
                                  disabled: !_ctx.selectedIds.length,
                                  onClick: _cache[38] || (_cache[38] = $event => (_ctx.openTransferBulk('move')))
                                }, _toDisplayString(_ctx.t('Move to collection')), 9 /* TEXT, PROPS */, _hoisted_123))
                              : _createCommentVNode("v-if", true),
                            (_ctx.canDelete)
                              ? (_openBlock(), _createElementBlock("button", {
                                  key: 4,
                                  class: "btn sm danger",
                                  disabled: !_ctx.selectedIds.length,
                                  onClick: _cache[39] || (_cache[39] = (...args) => (_ctx.openBulkDelete && _ctx.openBulkDelete(...args)))
                                }, _toDisplayString(_ctx.t('Delete')), 9 /* TEXT, PROPS */, _hoisted_124))
                              : _createCommentVNode("v-if", true)
                          ], 2 /* CLASS */)
                        ], 512 /* NEED_PATCH */), [
                          [_vShow, _ctx.selectionMode]
                        ])
                      ]),
                      (!_ctx.records.length)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_125, [
                            _createElementVNode("div", _hoisted_126, _toDisplayString(_ctx.current.icon), 1 /* TEXT */),
                            (_ctx.search)
                              ? (_openBlock(), _createElementBlock("p", _hoisted_127, _toDisplayString(_ctx.t('No records match “{q}”', {q: _ctx.search})), 1 /* TEXT */))
                              : (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                                  _createElementVNode("p", null, _toDisplayString(_ctx.t('No records yet')), 1 /* TEXT */),
                                  _createElementVNode("button", {
                                    class: "btn primary",
                                    onClick: _cache[40] || (_cache[40] = (...args) => (_ctx.openNewRecord && _ctx.openNewRecord(...args)))
                                  }, _toDisplayString(_ctx.t('＋ Add the first record')), 1 /* TEXT */)
                                ], 64 /* STABLE_FRAGMENT */))
                          ]))
                        : (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                            _createCommentVNode(" カード型 "),
                            (_ctx.curView==='card')
                              ? (_openBlock(), _createElementBlock("div", _hoisted_128, [
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.visibleRecords, (r) => {
                                    return (_openBlock(), _createElementBlock("div", {
                                      key: r.id,
                                      class: _normalizeClass(["rec-wrap card", {sel: _ctx.isSelected(r.id)}]),
                                      onContextmenu: $event => (_ctx.ctxRecord($event, r))
                                    }, [
                                      _createElementVNode("input", {
                                        type: "checkbox",
                                        class: "rec-check",
                                        checked: _ctx.isSelected(r.id),
                                        onChange: $event => (_ctx.toggleSelect(r.id))
                                      }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_130),
                                      _createElementVNode("button", {
                                        class: "rec-copy",
                                        onClick: _withModifiers($event => (_ctx.copyRecord(r)), ["stop"]),
                                        title: _ctx.t('Copy the whole card')
                                      }, "⧉", 8 /* PROPS */, _hoisted_131),
                                      _createElementVNode("button", {
                                        class: "rec-card",
                                        onClick: $event => (_ctx.openRecord(r))
                                      }, [
                                        _createElementVNode("div", _hoisted_133, _toDisplayString(r.title), 1 /* TEXT */),
                                        _createElementVNode("div", _hoisted_134, [
                                          _createElementVNode("span", null, _toDisplayString(_ctx.summary(r)), 1 /* TEXT */)
                                        ])
                                      ], 8 /* PROPS */, _hoisted_132)
                                    ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_129))
                                  }), 128 /* KEYED_FRAGMENT */))
                                ]))
                              : (_ctx.curView==='list')
                                ? (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                                    _createCommentVNode(" リスト型（既定・detail/image からのフォールバック先） "),
                                    _createElementVNode("div", _hoisted_135, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.visibleRecords, (r) => {
                                        return (_openBlock(), _createElementBlock("div", {
                                          key: r.id,
                                          class: _normalizeClass(["rec-wrap row", {sel: _ctx.isSelected(r.id)}]),
                                          onContextmenu: $event => (_ctx.ctxRecord($event, r))
                                        }, [
                                          _createElementVNode("input", {
                                            type: "checkbox",
                                            class: "rec-check inline",
                                            checked: _ctx.isSelected(r.id),
                                            onChange: $event => (_ctx.toggleSelect(r.id))
                                          }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_137),
                                          _createElementVNode("button", {
                                            class: "rec-row",
                                            onClick: $event => (_ctx.openRecord(r))
                                          }, [
                                            _createElementVNode("span", _hoisted_139, _toDisplayString(r.title), 1 /* TEXT */),
                                            _createElementVNode("span", _hoisted_140, _toDisplayString(_ctx.summary(r)), 1 /* TEXT */),
                                            _hoisted_141
                                          ], 8 /* PROPS */, _hoisted_138),
                                          _createElementVNode("button", {
                                            class: "rec-copy inline",
                                            onClick: _withModifiers($event => (_ctx.copyRecord(r)), ["stop"]),
                                            title: _ctx.t('Copy the whole card')
                                          }, "⧉", 8 /* PROPS */, _hoisted_142)
                                        ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_136))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ])
                                  ], 2112 /* STABLE_FRAGMENT, DEV_ROOT_FRAGMENT */))
                                : (_ctx.curView==='table')
                                  ? (_openBlock(), _createElementBlock(_Fragment, { key: 2 }, [
                                      _createCommentVNode(" 表計算型（左端の項目を固定／2列目以降はドラッグで横スクロール） "),
                                      _createElementVNode("div", {
                                        class: _normalizeClass(["rec-table-wrap", {dragging: _ctx.tableDrag.active}]),
                                        onScroll: _cache[44] || (_cache[44] = (...args) => (_ctx.onScrollNearBottom && _ctx.onScrollNearBottom(...args))),
                                        onPointerdown: _cache[45] || (_cache[45] = (...args) => (_ctx.tableDown && _ctx.tableDown(...args))),
                                        onPointermove: _cache[46] || (_cache[46] = (...args) => (_ctx.tableMove && _ctx.tableMove(...args))),
                                        onPointerup: _cache[47] || (_cache[47] = (...args) => (_ctx.tableUp && _ctx.tableUp(...args))),
                                        onPointercancel: _cache[48] || (_cache[48] = (...args) => (_ctx.tableUp && _ctx.tableUp(...args)))
                                      }, [
                                        _createElementVNode("table", _hoisted_143, [
                                          _createElementVNode("thead", null, [
                                            _createElementVNode("tr", null, [
                                              _createElementVNode("th", {
                                                class: _normalizeClass(["rt-frozen", {'rt-keycol': _ctx.tableFrozenCol && _ctx.tableFrozenCol.keycol, 'rt-emptycol': _ctx.tableFrozenCol && _ctx.emptyColumnIds.has(_ctx.tableFrozenCol.id)}])
                                              }, [
                                                _createElementVNode("label", _hoisted_144, [
                                                  _createElementVNode("input", {
                                                    type: "checkbox",
                                                    checked: _ctx.allSelected,
                                                    onChange: _cache[41] || (_cache[41] = $event => (_ctx.allSelected ? _ctx.clearSelection() : _ctx.selectAll()))
                                                  }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_145),
                                                  (_ctx.tableFrozenCol)
                                                    ? (_openBlock(), _createElementBlock("span", _hoisted_146, _toDisplayString(_ctx.tableFrozenCol.label), 1 /* TEXT */))
                                                    : _createCommentVNode("v-if", true)
                                                ])
                                              ], 2 /* CLASS */),
                                              (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.tableScrollCols, (col) => {
                                                return (_openBlock(), _createElementBlock("th", {
                                                  key: col.id,
                                                  class: _normalizeClass({'rt-keycol': col.keycol, 'rt-emptycol': _ctx.emptyColumnIds.has(col.id)})
                                                }, _toDisplayString(col.label), 3 /* TEXT, CLASS */))
                                              }), 128 /* KEYED_FRAGMENT */)),
                                              _hoisted_147
                                            ])
                                          ]),
                                          _createElementVNode("tbody", null, [
                                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.visibleRecords, (r) => {
                                              return (_openBlock(), _createElementBlock("tr", {
                                                key: r.id,
                                                class: _normalizeClass({sel: _ctx.isSelected(r.id)}),
                                                onContextmenu: $event => (_ctx.ctxRecord($event, r))
                                              }, [
                                                _createElementVNode("td", {
                                                  class: "rt-frozen",
                                                  onContextmenu: $event => (_ctx.ctxRecord($event, r, _ctx.tableFrozenCol))
                                                }, [
                                                  _createElementVNode("label", {
                                                    class: "rt-fcell",
                                                    onClick: _cache[42] || (_cache[42] = _withModifiers(() => {}, ["stop"]))
                                                  }, [
                                                    _createElementVNode("input", {
                                                      type: "checkbox",
                                                      checked: _ctx.isSelected(r.id),
                                                      onChange: $event => (_ctx.toggleSelect(r.id))
                                                    }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_150)
                                                  ]),
                                                  _createElementVNode("span", {
                                                    class: _normalizeClass(["rt-fval", {mono: _ctx.tableFrozenCol && _ctx.tableFrozenCol.secret, 'rt-keycol': _ctx.tableFrozenCol && _ctx.tableFrozenCol.keycol}]),
                                                    onClick: $event => (_ctx.openRecord(r)),
                                                    title: _ctx.t('Edit')
                                                  }, [
                                                    (_ctx.colImg(r, _ctx.tableFrozenCol))
                                                      ? (_openBlock(), _createElementBlock("img", {
                                                          key: 0,
                                                          src: _ctx.colImg(r, _ctx.tableFrozenCol),
                                                          class: "rt-thumb",
                                                          loading: "lazy"
                                                        }, null, 8 /* PROPS */, _hoisted_152))
                                                      : (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                                                          _createTextVNode(_toDisplayString(_ctx.colText(r, _ctx.tableFrozenCol)), 1 /* TEXT */)
                                                        ], 64 /* STABLE_FRAGMENT */))
                                                  ], 10 /* CLASS, PROPS */, _hoisted_151)
                                                ], 40 /* PROPS, NEED_HYDRATION */, _hoisted_149),
                                                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.tableScrollCols, (col) => {
                                                  return (_openBlock(), _createElementBlock("td", {
                                                    key: col.id,
                                                    class: _normalizeClass({mono: col.secret, 'rt-keycol': col.keycol}),
                                                    onContextmenu: $event => (_ctx.ctxRecord($event, r, col))
                                                  }, [
                                                    (_ctx.colImg(r, col))
                                                      ? (_openBlock(), _createElementBlock("img", {
                                                          key: 0,
                                                          src: _ctx.colImg(r, col),
                                                          class: "rt-thumb",
                                                          loading: "lazy"
                                                        }, null, 8 /* PROPS */, _hoisted_154))
                                                      : (_openBlock(), _createElementBlock("span", _hoisted_155, _toDisplayString(_ctx.colText(r, col)), 1 /* TEXT */))
                                                  ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_153))
                                                }), 128 /* KEYED_FRAGMENT */)),
                                                _createElementVNode("td", {
                                                  class: "rt-actions",
                                                  onClick: _cache[43] || (_cache[43] = _withModifiers(() => {}, ["stop"]))
                                                }, [
                                                  _createElementVNode("button", {
                                                    class: "rec-copy inline",
                                                    onClick: $event => (_ctx.copyRecord(r)),
                                                    title: _ctx.t('Copy the whole card')
                                                  }, "⧉", 8 /* PROPS */, _hoisted_156)
                                                ])
                                              ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_148))
                                            }), 128 /* KEYED_FRAGMENT */))
                                          ])
                                        ])
                                      ], 34 /* CLASS, NEED_HYDRATION */)
                                    ], 2112 /* STABLE_FRAGMENT, DEV_ROOT_FRAGMENT */))
                                  : (_ctx.curView==='note')
                                    ? (_openBlock(), _createElementBlock(_Fragment, { key: 3 }, [
                                        _createCommentVNode(" ノート形式（本体は「タイトル一覧｜内容」の2列。コレクション一覧＝左サイドバーが\n               Notes のグループ列に相当し、全体で3ペインになる） "),
                                        _createElementVNode("div", {
                                          class: _normalizeClass(["note-view", {'has-sel': _ctx.noteCur}])
                                        }, [
                                          _createElementVNode("div", _hoisted_157, [
                                            _createElementVNode("div", _hoisted_158, [
                                              (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.visibleRecords, (r) => {
                                                return (_openBlock(), _createElementBlock("button", {
                                                  key: r.id,
                                                  type: "button",
                                                  class: _normalizeClass(["note-titem", {on: _ctx.note.id===r.id}]),
                                                  onClick: $event => (_ctx.selNoteRec(r)),
                                                  onContextmenu: $event => (_ctx.ctxRecord($event, r))
                                                }, [
                                                  _createElementVNode("span", _hoisted_160, _toDisplayString(r.title), 1 /* TEXT */),
                                                  (_ctx.summary(r))
                                                    ? (_openBlock(), _createElementBlock("span", _hoisted_161, _toDisplayString(_ctx.summary(r)), 1 /* TEXT */))
                                                    : _createCommentVNode("v-if", true)
                                                ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_159))
                                              }), 128 /* KEYED_FRAGMENT */))
                                            ])
                                          ]),
                                          _createElementVNode("div", {
                                            class: "note-pane note-content",
                                            style: _normalizeStyle({'--rb-coll-color': _ctx.current.color})
                                          }, [
                                            (_ctx.noteCur)
                                              ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                                                  _createElementVNode("div", _hoisted_162, [
                                                    _createElementVNode("button", {
                                                      type: "button",
                                                      class: "btn sm ph-only nc-back",
                                                      onClick: _cache[49] || (_cache[49] = (...args) => (_ctx.noteBack && _ctx.noteBack(...args)))
                                                    }, _toDisplayString(_ctx.t('← Back')), 1 /* TEXT */),
                                                    _createElementVNode("h3", _hoisted_163, _toDisplayString(_ctx.noteCur.title), 1 /* TEXT */),
                                                    _createElementVNode("div", _hoisted_164, [
                                                      _createElementVNode("button", {
                                                        type: "button",
                                                        class: "btn sm",
                                                        onClick: _cache[50] || (_cache[50] = $event => (_ctx.copyRecord(_ctx.noteCur))),
                                                        title: _ctx.t('⧉ Copy all')
                                                      }, "⧉", 8 /* PROPS */, _hoisted_165),
                                                      (_ctx.isOwner && !_ctx.isLocked)
                                                        ? (_openBlock(), _createElementBlock("button", {
                                                            key: 0,
                                                            type: "button",
                                                            class: "btn sm",
                                                            onClick: _cache[51] || (_cache[51] = $event => (_ctx.openTransfer(_ctx.noteCur))),
                                                            title: _ctx.t('↔ Move / Copy')
                                                          }, "↔", 8 /* PROPS */, _hoisted_166))
                                                        : _createCommentVNode("v-if", true),
                                                      (_ctx.canEdit)
                                                        ? (_openBlock(), _createElementBlock("button", {
                                                            key: 1,
                                                            type: "button",
                                                            class: "btn sm",
                                                            onClick: _cache[52] || (_cache[52] = $event => (_ctx.ctxDuplicate(_ctx.noteCur))),
                                                            title: _ctx.t('Duplicate within this collection')
                                                          }, _toDisplayString(_ctx.t('Duplicate')), 9 /* TEXT, PROPS */, _hoisted_167))
                                                        : _createCommentVNode("v-if", true),
                                                      (_ctx.canEdit)
                                                        ? (_openBlock(), _createElementBlock("button", {
                                                            key: 2,
                                                            type: "button",
                                                            class: "btn sm primary",
                                                            onClick: _cache[53] || (_cache[53] = $event => (_ctx.editRecord(_ctx.noteCur)))
                                                          }, _toDisplayString(_ctx.t('Edit')), 1 /* TEXT */))
                                                        : _createCommentVNode("v-if", true),
                                                      (_ctx.canDelete)
                                                        ? (_openBlock(), _createElementBlock("button", {
                                                            key: 3,
                                                            type: "button",
                                                            class: "btn sm danger",
                                                            onClick: _cache[54] || (_cache[54] = $event => (_ctx.deleteRecord(_ctx.noteCur)))
                                                          }, _toDisplayString(_ctx.t('Delete')), 1 /* TEXT */))
                                                        : _createCommentVNode("v-if", true)
                                                    ])
                                                  ]),
                                                  _createElementVNode("div", _hoisted_168, [
                                                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.current.fields, (f) => {
                                                      return _withDirectives((_openBlock(), _createElementBlock("div", {
                                                        key: f.key,
                                                        class: "detail-row"
                                                      }, [
                                                        _createElementVNode("div", _hoisted_169, _toDisplayString(f.label), 1 /* TEXT */),
                                                        (f.type==='image' || f.type==='image_crop')
                                                          ? (_openBlock(), _createElementBlock("div", _hoisted_170, [
                                                              _createElementVNode("img", {
                                                                src: _ctx.imgUrl(_ctx.noteCur.data[f.key]),
                                                                class: "imgpreview lg"
                                                              }, null, 8 /* PROPS */, _hoisted_171)
                                                            ]))
                                                          : (f.type==='file')
                                                            ? (_openBlock(), _createElementBlock("div", _hoisted_172, [
                                                                _createElementVNode("span", _hoisted_173, _toDisplayString(_ctx.fileIcon(_ctx.noteCur.data[f.key])), 1 /* TEXT */),
                                                                _createElementVNode("span", _hoisted_174, _toDisplayString(_ctx.fileName(_ctx.noteCur.data[f.key])), 1 /* TEXT */),
                                                                _createElementVNode("button", {
                                                                  type: "button",
                                                                  class: "btn sm",
                                                                  onClick: $event => (_ctx.openAttachment(_ctx.noteCur.data[f.key]))
                                                                }, _toDisplayString(_ctx.t('Open')), 9 /* TEXT, PROPS */, _hoisted_175),
                                                                _createElementVNode("button", {
                                                                  type: "button",
                                                                  class: "btn sm",
                                                                  onClick: $event => (_ctx.downloadAttachment(_ctx.noteCur.data[f.key])),
                                                                  title: _ctx.t('Download')
                                                                }, "⬇", 8 /* PROPS */, _hoisted_176)
                                                              ]))
                                                            : (_openBlock(), _createElementBlock("div", _hoisted_177, [
                                                                (_ctx.linkFor(f, _ctx.noteCur.data[f.key]))
                                                                  ? (_openBlock(), _createElementBlock("a", {
                                                                      key: 0,
                                                                      class: "val link",
                                                                      href: _ctx.linkFor(f, _ctx.noteCur.data[f.key]),
                                                                      target: "_blank",
                                                                      rel: "noopener noreferrer"
                                                                    }, _toDisplayString(_ctx.displayVal(_ctx.noteCur, f)), 9 /* TEXT, PROPS */, _hoisted_178))
                                                                  : (_openBlock(), _createElementBlock("span", {
                                                                      key: 1,
                                                                      class: _normalizeClass(["val", {mono: f.secret}])
                                                                    }, _toDisplayString(_ctx.displayVal(_ctx.noteCur, f)), 3 /* TEXT, CLASS */)),
                                                                (f.secret && !_ctx.secretsMasked)
                                                                  ? (_openBlock(), _createElementBlock("button", {
                                                                      key: 2,
                                                                      type: "button",
                                                                      class: "icon-btn",
                                                                      onClick: $event => (_ctx.toggleReveal(f.key))
                                                                    }, _toDisplayString(_ctx.reveal[f.key]?'🙈':'👁'), 9 /* TEXT, PROPS */, _hoisted_179))
                                                                  : _createCommentVNode("v-if", true),
                                                                (f.type==='date' || f.type==='month' || _ctx.isDateTime(f))
                                                                  ? (_openBlock(), _createElementBlock("button", {
                                                                      key: 3,
                                                                      type: "button",
                                                                      class: "icon-btn",
                                                                      disabled: !_ctx.apps.calendar,
                                                                      title: _ctx.apps.calendar ? _ctx.t('Add reminder') : _ctx.t('The Calendar app is not enabled'),
                                                                      onClick: $event => (_ctx.addReminder(_ctx.noteCur, f))
                                                                    }, "📅", 8 /* PROPS */, _hoisted_180))
                                                                  : _createCommentVNode("v-if", true),
                                                                (_ctx.fieldHasMap(f) && _ctx.noteCur.data[f.key])
                                                                  ? (_openBlock(), _createElementBlock("button", {
                                                                      key: 4,
                                                                      type: "button",
                                                                      class: "icon-btn",
                                                                      title: _ctx.t('Open in map'),
                                                                      onClick: $event => (_ctx.openMap(_ctx.noteCur.data[f.key]))
                                                                    }, "🌐", 8 /* PROPS */, _hoisted_181))
                                                                  : _createCommentVNode("v-if", true),
                                                                (!(f.secret && _ctx.secretsMasked))
                                                                  ? (_openBlock(), _createElementBlock("button", {
                                                                      key: 5,
                                                                      type: "button",
                                                                      class: "icon-btn",
                                                                      onClick: $event => (_ctx.copyVal(f.secret ? _ctx.openDecrypted[f.key] : _ctx.noteCur.data[f.key])),
                                                                      title: _ctx.t('Copy')
                                                                    }, "⧉", 8 /* PROPS */, _hoisted_182))
                                                                  : _createCommentVNode("v-if", true),
                                                                (_ctx.totpNow[f.key])
                                                                  ? (_openBlock(), _createElementBlock("span", {
                                                                      key: 6,
                                                                      class: "totp-now",
                                                                      title: _ctx.t('The one-time password for now')
                                                                    }, [
                                                                      _createTextVNode("🔢 "),
                                                                      _createElementVNode("b", _hoisted_184, _toDisplayString(_ctx.totpNow[f.key].code), 1 /* TEXT */),
                                                                      _createTextVNode(),
                                                                      _createElementVNode("small", null, _toDisplayString(_ctx.totpNow[f.key].remaining) + "s", 1 /* TEXT */),
                                                                      _createElementVNode("button", {
                                                                        type: "button",
                                                                        class: "icon-btn",
                                                                        onClick: $event => (_ctx.copyVal(_ctx.totpNow[f.key].code)),
                                                                        title: _ctx.t('Copy the code')
                                                                      }, "⧉", 8 /* PROPS */, _hoisted_185)
                                                                    ], 8 /* PROPS */, _hoisted_183))
                                                                  : _createCommentVNode("v-if", true)
                                                              ]))
                                                      ])), [
                                                        [_vShow, (_ctx.noteCur.data[f.key] != null && _ctx.noteCur.data[f.key] !== '') || (f.secret && _ctx.secretsMasked)]
                                                      ])
                                                    }), 128 /* KEYED_FRAGMENT */))
                                                  ])
                                                ], 64 /* STABLE_FRAGMENT */))
                                              : (_openBlock(), _createElementBlock("div", _hoisted_186, [
                                                  _hoisted_187,
                                                  _createElementVNode("p", null, _toDisplayString(_ctx.t('Select a record on the left to see its contents.')), 1 /* TEXT */)
                                                ]))
                                          ], 4 /* STYLE */)
                                        ], 2 /* CLASS */)
                                      ], 2112 /* STABLE_FRAGMENT, DEV_ROOT_FRAGMENT */))
                                    : _createCommentVNode("v-if", true)
                          ], 64 /* STABLE_FRAGMENT */))
                    ], 64 /* STABLE_FRAGMENT */))
              ], 34 /* CLASS, NEED_HYDRATION */),
              (_ctx.current && _ctx.records.length && _ctx.curView!=='table' && _ctx.curView!=='note')
                ? (_openBlock(), _createElementBlock("div", _hoisted_188, [
                    _createElementVNode("button", {
                      class: "scrollnav-btn",
                      onClick: _cache[56] || (_cache[56] = (...args) => (_ctx.scrollToTop && _ctx.scrollToTop(...args))),
                      title: _ctx.t('To top')
                    }, "▲", 8 /* PROPS */, _hoisted_189),
                    _createElementVNode("button", {
                      class: "scrollnav-btn",
                      onClick: _cache[57] || (_cache[57] = (...args) => (_ctx.scrollToBottom && _ctx.scrollToBottom(...args))),
                      title: _ctx.t('To bottom')
                    }, "▼", 8 /* PROPS */, _hoisted_190)
                  ]))
                : _createCommentVNode("v-if", true)
            ]),
            _createCommentVNode(" AI assistant (through AI-Hub) at the far right (the owner, 2026-10-04). Shut: a narrow\n       strip with the name written downwards and a triangle pointing the way it opens; open, a\n       column as wide as Settings says. It reads only what the browser sends, never a secret\n       field, and changes nothing. "),
            (_ctx.ai.show && !_ctx.ai.open)
              ? (_openBlock(), _createElementBlock("div", _hoisted_191, [
                  _createElementVNode("button", {
                    type: "button",
                    class: "hnd",
                    onClick: _cache[58] || (_cache[58] = (...args) => (_ctx.aiToggle && _ctx.aiToggle(...args))),
                    title: _ctx.t('Show') + ' — ' + _ctx.t('AI assistant')
                  }, _hoisted_195, 8 /* PROPS */, _hoisted_192),
                  _createElementVNode("span", _hoisted_196, _toDisplayString(_ctx.t('AI assistant')), 1 /* TEXT */)
                ]))
              : _createCommentVNode("v-if", true),
            (_ctx.ai.show && _ctx.ai.open)
              ? (_openBlock(), _createElementBlock("section", {
                  key: 1,
                  class: _normalizeClass(["rb-ai", { 'is-drop': _ctx.ai.drop }]),
                  style: _normalizeStyle({ '--rb-ai-width': _ctx.aiWidth() }),
                  onDragover: _cache[78] || (_cache[78] = (...args) => (_ctx.aiDragOver && _ctx.aiDragOver(...args))),
                  onDragleave: _cache[79] || (_cache[79] = (...args) => (_ctx.aiDragLeave && _ctx.aiDragLeave(...args))),
                  onDrop: _cache[80] || (_cache[80] = (...args) => (_ctx.aiDrop && _ctx.aiDrop(...args)))
                }, [
                  _createCommentVNode(" The edge between the work and the assistant (the owner, 2026-10-06): dragged, the\n         column takes the width there and then and the work gives up the same; let go, the\n         width is kept as Settings keeps it. A double click puts back the 500px it starts at;\n         with the keyboard, ← and → move it 10px. "),
                  _createElementVNode("div", {
                    class: "rb-ai-grip",
                    role: "separator",
                    "aria-orientation": "vertical",
                    tabindex: "0",
                    "aria-valuenow": parseFloat(_ctx.aiWidthNow()),
                    "aria-valuemin": _ctx.aiWidthU === '%' ? 15 : 240,
                    "aria-valuemax": _ctx.aiWidthU === '%' ? 60 : 1200,
                    "aria-valuetext": _ctx.aiWidthNow(),
                    title: _ctx.t('Drag to change the width; double-click to reset'),
                    "aria-label": _ctx.t('Drag to change the width; double-click to reset'),
                    onPointerdown: _cache[59] || (_cache[59] = (...args) => (_ctx.aiGripDown && _ctx.aiGripDown(...args))),
                    onPointermove: _cache[60] || (_cache[60] = (...args) => (_ctx.aiGripMove && _ctx.aiGripMove(...args))),
                    onPointerup: _cache[61] || (_cache[61] = (...args) => (_ctx.aiGripUp && _ctx.aiGripUp(...args))),
                    onPointercancel: _cache[62] || (_cache[62] = (...args) => (_ctx.aiGripUp && _ctx.aiGripUp(...args))),
                    onLostpointercapture: _cache[63] || (_cache[63] = (...args) => (_ctx.aiGripUp && _ctx.aiGripUp(...args))),
                    onDblclick: _cache[64] || (_cache[64] = (...args) => (_ctx.aiGripReset && _ctx.aiGripReset(...args))),
                    onKeydown: _cache[65] || (_cache[65] = (...args) => (_ctx.aiGripKey && _ctx.aiGripKey(...args)))
                  }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_197),
                  _createElementVNode("div", _hoisted_198, [
                    _createElementVNode("span", _hoisted_199, _toDisplayString(_ctx.t('AI assistant')), 1 /* TEXT */),
                    _hoisted_200,
                    (_ctx.ai.model)
                      ? (_openBlock(), _createElementBlock("span", {
                          key: 0,
                          class: "model",
                          title: _ctx.ai.model
                        }, _toDisplayString(_ctx.ai.model), 9 /* TEXT, PROPS */, _hoisted_201))
                      : _createCommentVNode("v-if", true),
                    _createCommentVNode(" The conversation saved to Files as Markdown, as it stands or summed up by the AI\n           (the owner, 2026-10-06): AI-Hub/RegiBase/ in the person's Files. "),
                    _createElementVNode("button", {
                      type: "button",
                      class: "rb-ai-ic",
                      onClick: _cache[66] || (_cache[66] = $event => (_ctx.aiSave(false))),
                      disabled: !_ctx.ai.msgs.length || _ctx.ai.busy || !!_ctx.ai.saving,
                      title: _ctx.t('Save the conversation'),
                      "aria-label": _ctx.t('Save the conversation')
                    }, _hoisted_204, 8 /* PROPS */, _hoisted_202),
                    _createElementVNode("button", {
                      type: "button",
                      class: "rb-ai-ic",
                      onClick: _cache[67] || (_cache[67] = $event => (_ctx.aiSave(true))),
                      disabled: !_ctx.ai.msgs.length || _ctx.ai.busy || !!_ctx.ai.saving || !_ctx.ai.ready,
                      title: _ctx.t('Sum up the conversation and save it'),
                      "aria-label": _ctx.t('Sum up the conversation and save it')
                    }, _hoisted_207, 8 /* PROPS */, _hoisted_205),
                    _createElementVNode("button", {
                      type: "button",
                      class: "btn xs rb-ai-new",
                      onClick: _cache[68] || (_cache[68] = (...args) => (_ctx.aiClear && _ctx.aiClear(...args))),
                      disabled: _ctx.ai.busy,
                      title: _ctx.t('New conversation'),
                      "aria-label": _ctx.t('New conversation')
                    }, [
                      _createTextVNode("＋"),
                      _createElementVNode("span", _hoisted_209, _toDisplayString(_ctx.t('New conversation')), 1 /* TEXT */)
                    ], 8 /* PROPS */, _hoisted_208),
                    _createElementVNode("button", {
                      type: "button",
                      class: "hnd",
                      onClick: _cache[69] || (_cache[69] = (...args) => (_ctx.aiToggle && _ctx.aiToggle(...args))),
                      title: _ctx.t('Hide') + ' — ' + _ctx.t('AI assistant')
                    }, _hoisted_213, 8 /* PROPS */, _hoisted_210)
                  ]),
                  _createElementVNode("div", _hoisted_214, [
                    (!_ctx.ai.msgs.length)
                      ? (_openBlock(), _createElementBlock("p", _hoisted_215, _toDisplayString(_ctx.t('Ask how to use RegiBase, or to help find and organise your records. Secret fields such as passwords are never shown to the assistant.')), 1 /* TEXT */))
                      : _createCommentVNode("v-if", true),
                    (!_ctx.ai.msgs.length && _ctx.ai.imagesOk)
                      ? (_openBlock(), _createElementBlock("p", _hoisted_216, _toDisplayString(_ctx.t('You can also paste (Ctrl+V) or drop images here.')), 1 /* TEXT */))
                      : _createCommentVNode("v-if", true),
                    _createCommentVNode(" Each message can be copied as it stands (the owner, 2026-10-06): the button shows while\n           the pointer is on the message; images sent with a question are shown small above its words. "),
                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.ai.msgs, (m, i) => {
                      return (_openBlock(), _createElementBlock("div", {
                        class: _normalizeClass(["rb-ai-msg", m.role === 'user' ? 'is-user' : 'is-bot']),
                        key: i
                      }, [
                        _createElementVNode("div", _hoisted_217, [
                          (m.images && m.images.length)
                            ? (_openBlock(), _createElementBlock("div", _hoisted_218, [
                                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(m.images, (im, k) => {
                                  return (_openBlock(), _createElementBlock("img", {
                                    key: k,
                                    src: im.url,
                                    alt: im.name,
                                    title: im.name
                                  }, null, 8 /* PROPS */, _hoisted_219))
                                }), 128 /* KEYED_FRAGMENT */))
                              ]))
                            : _createCommentVNode("v-if", true),
                          _createTextVNode(_toDisplayString(m.text), 1 /* TEXT */),
                          (m.actions && m.actions.length)
                            ? (_openBlock(), _createElementBlock("div", _hoisted_220, [
                                _createElementVNode("div", _hoisted_221, _toDisplayString(_ctx.t('What was actually done')), 1 /* TEXT */),
                                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(m.actions, (a, k) => {
                                  return (_openBlock(), _createElementBlock("div", {
                                    class: _normalizeClass(["rb-ai-act", a.ok ? 'ok' : 'ng']),
                                    key: k
                                  }, [
                                    _createElementVNode("span", _hoisted_222, _toDisplayString(a.ok ? '✓' : '✗'), 1 /* TEXT */),
                                    _createTextVNode(),
                                    _createElementVNode("span", null, _toDisplayString(a.ok ? (a.report || _ctx.aiToolLabel(a)) : _ctx.aiToolLabel(a)), 1 /* TEXT */),
                                    (!a.ok)
                                      ? (_openBlock(), _createElementBlock("span", _hoisted_223, " （" + _toDisplayString(_ctx.t('Failed')) + "）", 1 /* TEXT */))
                                      : _createCommentVNode("v-if", true)
                                  ], 2 /* CLASS */))
                                }), 128 /* KEYED_FRAGMENT */))
                              ]))
                            : _createCommentVNode("v-if", true)
                        ]),
                        (m.text)
                          ? (_openBlock(), _createElementBlock("button", {
                              key: 0,
                              type: "button",
                              class: _normalizeClass(["rb-ai-copy", { done: m.copied }]),
                              title: _ctx.t('Copy'),
                              "aria-label": _ctx.t('Copy'),
                              onClick: $event => (_ctx.aiCopy(m))
                            }, [
                              _createTextVNode(_toDisplayString(m.copied ? '✓' : '📋'), 1 /* TEXT */),
                              (m.copied)
                                ? (_openBlock(), _createElementBlock("span", _hoisted_225, _toDisplayString(_ctx.t('Copied')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true)
                            ], 10 /* CLASS, PROPS */, _hoisted_224))
                          : _createCommentVNode("v-if", true)
                      ], 2 /* CLASS */))
                    }), 128 /* KEYED_FRAGMENT */)),
                    (_ctx.ai.busy)
                      ? (_openBlock(), _createElementBlock("div", _hoisted_226, [
                          _createElementVNode("div", _hoisted_227, _toDisplayString(_ctx.t('Thinking…')), 1 /* TEXT */)
                        ]))
                      : _createCommentVNode("v-if", true),
                    (_ctx.ai.error)
                      ? (_openBlock(), _createElementBlock("p", _hoisted_228, _toDisplayString(_ctx.ai.error), 1 /* TEXT */))
                      : _createCommentVNode("v-if", true),
                    (_ctx.ai.note)
                      ? (_openBlock(), _createElementBlock("p", _hoisted_229, _toDisplayString(_ctx.ai.note), 1 /* TEXT */))
                      : _createCommentVNode("v-if", true),
                    (_ctx.ai.saving)
                      ? (_openBlock(), _createElementBlock("p", _hoisted_230, _toDisplayString(_ctx.ai.saving === 'summary' ? _ctx.t('Summing up the conversation…') : _ctx.t('Saving the conversation…')), 1 /* TEXT */))
                      : _createCommentVNode("v-if", true),
                    (_ctx.ai.saved)
                      ? (_openBlock(), _createElementBlock("p", _hoisted_231, [
                          _createTextVNode(_toDisplayString(_ctx.t('Saved to {path}.', { path: _ctx.ai.saved.path })) + " ", 1 /* TEXT */),
                          _createElementVNode("a", {
                            href: _ctx.ai.saved.url,
                            target: "_blank",
                            rel: "noopener"
                          }, _toDisplayString(_ctx.t('Open in Files')), 9 /* TEXT, PROPS */, _hoisted_232)
                        ]))
                      : _createCommentVNode("v-if", true)
                  ], 512 /* NEED_PATCH */),
                  _createElementVNode("div", _hoisted_233, [
                    _createCommentVNode(" Images pasted (Ctrl+V) or dropped go with the next question: shown small here, × takes one off. "),
                    (_ctx.ai.images.length || _ctx.ai.attNote)
                      ? (_openBlock(), _createElementBlock("div", _hoisted_234, [
                          (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.ai.images, (im, k) => {
                            return (_openBlock(), _createElementBlock("span", {
                              class: "rb-ai-thumb",
                              key: im.id
                            }, [
                              _createElementVNode("img", {
                                src: im.url,
                                alt: im.name,
                                title: im.name
                              }, null, 8 /* PROPS */, _hoisted_235),
                              _createElementVNode("button", {
                                type: "button",
                                title: _ctx.t('Remove image'),
                                "aria-label": _ctx.t('Remove image'),
                                onClick: $event => (_ctx.aiUnattach(k))
                              }, "×", 8 /* PROPS */, _hoisted_236)
                            ]))
                          }), 128 /* KEYED_FRAGMENT */)),
                          (_ctx.ai.attNote)
                            ? (_openBlock(), _createElementBlock("p", _hoisted_237, _toDisplayString(_ctx.ai.attNote), 1 /* TEXT */))
                            : _createCommentVNode("v-if", true)
                        ]))
                      : _createCommentVNode("v-if", true),
                    _createCommentVNode(" A finger has neither Ctrl+V nor anything to drop: this button asks the phone for its photos. "),
                    (_ctx.ai.imagesOk)
                      ? (_openBlock(), _createElementBlock("button", {
                          key: 1,
                          type: "button",
                          class: _normalizeClass(["rb-ai-photo", { wait: _ctx.ai.adding }]),
                          onClick: _cache[70] || (_cache[70] = $event => (_ctx.$refs.aiFile.click())),
                          disabled: !_ctx.ai.ready || _ctx.ai.adding,
                          title: _ctx.t('Add images'),
                          "aria-label": _ctx.t('Add images')
                        }, _hoisted_240, 10 /* CLASS, PROPS */, _hoisted_238))
                      : _createCommentVNode("v-if", true),
                    (_ctx.ai.imagesOk)
                      ? (_openBlock(), _createElementBlock("input", {
                          key: 2,
                          type: "file",
                          ref: "aiFile",
                          multiple: "",
                          accept: "image/jpeg,image/png,image/gif,image/webp",
                          style: {"display":"none"},
                          onChange: _cache[71] || (_cache[71] = (...args) => (_ctx.aiPicked && _ctx.aiPicked(...args)))
                        }, null, 544 /* NEED_HYDRATION, NEED_PATCH */))
                      : _createCommentVNode("v-if", true),
                    _withDirectives(_createElementVNode("textarea", {
                      "onUpdate:modelValue": _cache[72] || (_cache[72] = $event => ((_ctx.ai.input) = $event)),
                      rows: "2",
                      placeholder: _ctx.ai.ready ? _ctx.t('Message to the assistant…') : _ctx.aiNotReady(),
                      disabled: !_ctx.ai.ready,
                      onKeydown: _cache[73] || (_cache[73] = $event => (_ctx.aiKey($event))),
                      onPaste: _cache[74] || (_cache[74] = (...args) => (_ctx.aiPaste && _ctx.aiPaste(...args))),
                      onCompositionstart: _cache[75] || (_cache[75] = $event => (_ctx.ai.composing = true)),
                      onCompositionend: _cache[76] || (_cache[76] = $event => (_ctx.ai.composing = false))
                    }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_241), [
                      [_vModelText, _ctx.ai.input]
                    ]),
                    _createElementVNode("button", {
                      type: "button",
                      class: "btn primary",
                      onClick: _cache[77] || (_cache[77] = (...args) => (_ctx.aiSend && _ctx.aiSend(...args))),
                      disabled: _ctx.ai.busy || _ctx.ai.adding || !_ctx.ai.ready || (!_ctx.ai.input.trim() && !_ctx.ai.images.length)
                    }, _toDisplayString(_ctx.t('Send')), 9 /* TEXT, PROPS */, _hoisted_242)
                  ])
                ], 38 /* CLASS, STYLE, NEED_HYDRATION */))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Template picker "),
            (_ctx.modal && _ctx.modal.type==='template')
              ? (_openBlock(), _createElementBlock("div", _hoisted_243, [
                  _createElementVNode("div", _hoisted_244, [
                    _createElementVNode("div", _hoisted_245, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('New collection')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[81] || (_cache[81] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_246, [
                      _createElementVNode("button", {
                        class: "btn block",
                        style: {"margin-bottom":"8px"},
                        onClick: _cache[82] || (_cache[82] = (...args) => (_ctx.openPwImport && _ctx.openPwImport(...args)))
                      }, _toDisplayString(_ctx.t('🔑 Import passwords (KeePass, Bitwarden, LastPass, Chrome…)')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn block",
                        style: {"margin-bottom":"8px"},
                        onClick: _cache[83] || (_cache[83] = (...args) => (_ctx.openImport && _ctx.openImport(...args)))
                      }, _toDisplayString(_ctx.t('📥 Import from CSV / JSON file (auto-create fields)')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn block",
                        style: {"margin-bottom":"8px"},
                        disabled: !_ctx.apps.contacts,
                        title: _ctx.apps.contacts ? '' : _ctx.t('The Contacts app is not enabled'),
                        onClick: _cache[84] || (_cache[84] = (...args) => (_ctx.openContactsImport && _ctx.openContactsImport(...args)))
                      }, _toDisplayString(_ctx.t('📇 Import from Contacts')), 9 /* TEXT, PROPS */, _hoisted_247),
                      _createElementVNode("button", {
                        class: "btn block",
                        style: {"margin-bottom":"14px"},
                        disabled: !_ctx.apps.tables,
                        title: _ctx.apps.tables ? '' : _ctx.t('The Tables app is not enabled'),
                        onClick: _cache[85] || (_cache[85] = (...args) => (_ctx.openTablesImport && _ctx.openTablesImport(...args)))
                      }, _toDisplayString(_ctx.t('📊 Import from Tables')), 9 /* TEXT, PROPS */, _hoisted_248),
                      _createElementVNode("div", _hoisted_249, _toDisplayString(_ctx.t('Or create from a template:')), 1 /* TEXT */),
                      (_ctx.templatesLoading && !_ctx.templates.length)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_250, [
                            _createElementVNode("p", null, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */)
                          ]))
                        : (_openBlock(), _createElementBlock("div", _hoisted_251, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.templates, (tpl) => {
                              return (_openBlock(), _createElementBlock("div", {
                                key: tpl.key,
                                class: _normalizeClass(["tpl-card", {disabled: _ctx.busy}])
                              }, [
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "tpl-main",
                                  disabled: _ctx.busy,
                                  onClick: $event => (_ctx.createFromTemplate(tpl))
                                }, [
                                  _createElementVNode("div", _hoisted_253, [
                                    _createElementVNode("span", _hoisted_254, _toDisplayString(tpl.icon), 1 /* TEXT */),
                                    _createElementVNode("span", _hoisted_255, _toDisplayString(tpl.name), 1 /* TEXT */),
                                    (tpl.custom)
                                      ? (_openBlock(), _createElementBlock("span", _hoisted_256, _toDisplayString(_ctx.t('Custom')), 1 /* TEXT */))
                                      : (tpl.overridden)
                                        ? (_openBlock(), _createElementBlock("span", _hoisted_257, _toDisplayString(_ctx.t('Edited')), 1 /* TEXT */))
                                        : _createCommentVNode("v-if", true)
                                  ]),
                                  _createElementVNode("div", _hoisted_258, _toDisplayString(tpl.description), 1 /* TEXT */)
                                ], 8 /* PROPS */, _hoisted_252),
                                _createElementVNode("div", _hoisted_259, [
                                  _createElementVNode("button", {
                                    type: "button",
                                    class: "icon-btn",
                                    title: _ctx.t('Edit template'),
                                    onClick: _withModifiers($event => (_ctx.openTemplateEditor(tpl)), ["stop"])
                                  }, "✏️", 8 /* PROPS */, _hoisted_260),
                                  (tpl.custom)
                                    ? (_openBlock(), _createElementBlock("button", {
                                        key: 0,
                                        type: "button",
                                        class: "icon-btn",
                                        title: _ctx.t('Delete template'),
                                        onClick: _withModifiers($event => (_ctx.deleteTemplate(tpl)), ["stop"])
                                      }, "🗑", 8 /* PROPS */, _hoisted_261))
                                    : (tpl.overridden)
                                      ? (_openBlock(), _createElementBlock("button", {
                                          key: 1,
                                          type: "button",
                                          class: "icon-btn",
                                          title: _ctx.t('Reset to default'),
                                          onClick: _withModifiers($event => (_ctx.resetTemplate(tpl)), ["stop"])
                                        }, "↺", 8 /* PROPS */, _hoisted_262))
                                      : _createCommentVNode("v-if", true)
                                ])
                              ], 2 /* CLASS */))
                            }), 128 /* KEYED_FRAGMENT */))
                          ]))
                    ]),
                    _createElementVNode("div", _hoisted_263, [
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[86] || (_cache[86] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Advice shown before a template with a guide (the AI templates) is used "),
            (_ctx.modal && _ctx.modal.type==='tplGuide')
              ? (_openBlock(), _createElementBlock("div", _hoisted_264, [
                  _createElementVNode("div", _hoisted_265, [
                    _createElementVNode("div", _hoisted_266, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.modal.tpl.icon) + " " + _toDisplayString(_ctx.modal.tpl.name), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[87] || (_cache[87] = $event => (_ctx.modal={type:'template'}))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_267, [
                      _createElementVNode("p", _hoisted_268, _toDisplayString(_ctx.t('Before you create it:')), 1 /* TEXT */),
                      _createElementVNode("ul", _hoisted_269, [
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.modal.tpl.guide, (g, i) => {
                          return (_openBlock(), _createElementBlock("li", {
                            key: i,
                            style: {"margin-bottom":"6px"}
                          }, _toDisplayString(g), 1 /* TEXT */))
                        }), 128 /* KEYED_FRAGMENT */))
                      ]),
                      _createElementVNode("p", _hoisted_270, [
                        _createElementVNode("a", {
                          href: _ctx.aiGuideUrl(),
                          target: "_blank",
                          rel: "noopener noreferrer"
                        }, "📖 " + _toDisplayString(_ctx.t('How to use RegiBase with AI')), 9 /* TEXT, PROPS */, _hoisted_271)
                      ])
                    ]),
                    _createElementVNode("div", _hoisted_272, [
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[88] || (_cache[88] = $event => (_ctx.modal={type:'template'}))
                      }, _toDisplayString(_ctx.t('← Back')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn primary",
                        disabled: _ctx.busy,
                        onClick: _cache[89] || (_cache[89] = $event => (_ctx.createFromTemplate(_ctx.modal.tpl, true)))
                      }, _toDisplayString(_ctx.t('Create collection')), 9 /* TEXT, PROPS */, _hoisted_273)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Record form "),
            (_ctx.modal && _ctx.modal.type==='record')
              ? (_openBlock(), _createElementBlock("div", _hoisted_274, [
                  _createElementVNode("form", {
                    class: "modal",
                    novalidate: "",
                    onSubmit: _cache[96] || (_cache[96] = _withModifiers((...args) => (_ctx.saveRecord && _ctx.saveRecord(...args)), ["prevent"]))
                  }, [
                    _createElementVNode("div", _hoisted_275, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.editingRecordId ? _ctx.t('Edit record') : _ctx.t('New record')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        type: "button",
                        class: "icon-btn",
                        onClick: _cache[90] || (_cache[90] = $event => (_ctx.closeRecordForm()))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_276, [
                      (_ctx.attachWarn)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_277, "⚠️ " + _toDisplayString(_ctx.t('Please set a save folder for images and files in this collection’s settings.')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.current.fields, (f) => {
                        return (_openBlock(), _createElementBlock("div", {
                          key: f.key,
                          class: "field"
                        }, [
                          _createElementVNode("label", null, [
                            _createTextVNode(_toDisplayString(f.label) + " ", 1 /* TEXT */),
                            (f.required)
                              ? (_openBlock(), _createElementBlock("span", _hoisted_278, "*"))
                              : _createCommentVNode("v-if", true),
                            _createTextVNode(),
                            (f.secret)
                              ? (_openBlock(), _createElementBlock("span", _hoisted_279, _toDisplayString(_ctx.t('Secret')), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true)
                          ]),
                          (_ctx.editBroken[f.key])
                            ? (_openBlock(), _createElementBlock("div", _hoisted_280, "⚠️ " + _toDisplayString(_ctx.t('This value could not be decrypted. It is kept as it is unless you type a new one.')), 1 /* TEXT */))
                            : _createCommentVNode("v-if", true),
                          (f.type==='textarea')
                            ? _withDirectives((_openBlock(), _createElementBlock("textarea", {
                                key: 1,
                                "onUpdate:modelValue": $event => ((_ctx.form[f.key]) = $event),
                                placeholder: f.placeholder||'',
                                maxlength: _ctx.ruleMax(f)
                              }, null, 8 /* PROPS */, _hoisted_281)), [
                                [_vModelText, _ctx.form[f.key]]
                              ])
                            : (f.type==='select')
                              ? _withDirectives((_openBlock(), _createElementBlock("select", {
                                  key: 2,
                                  "onUpdate:modelValue": $event => ((_ctx.form[f.key]) = $event)
                                }, [
                                  _createElementVNode("option", _hoisted_283, _toDisplayString(_ctx.t('— Select —')), 1 /* TEXT */),
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(f.options, (o) => {
                                    return (_openBlock(), _createElementBlock("option", {
                                      key: o,
                                      value: o
                                    }, _toDisplayString(o), 9 /* TEXT, PROPS */, _hoisted_284))
                                  }), 128 /* KEYED_FRAGMENT */))
                                ], 8 /* PROPS */, _hoisted_282)), [
                                  [_vModelSelect, _ctx.form[f.key]]
                                ])
                              : (f.type==='radio')
                                ? (_openBlock(), _createElementBlock("div", _hoisted_285, [
                                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(f.options, (o) => {
                                      return (_openBlock(), _createElementBlock("label", {
                                        key: o,
                                        class: "choice-opt"
                                      }, [
                                        _withDirectives(_createElementVNode("input", {
                                          type: "radio",
                                          name: 'r_'+f.key,
                                          value: o,
                                          "onUpdate:modelValue": $event => ((_ctx.form[f.key]) = $event)
                                        }, null, 8 /* PROPS */, _hoisted_286), [
                                          [_vModelRadio, _ctx.form[f.key]]
                                        ]),
                                        _createTextVNode(),
                                        _createElementVNode("span", null, _toDisplayString(o), 1 /* TEXT */)
                                      ]))
                                    }), 128 /* KEYED_FRAGMENT */)),
                                    (_ctx.form[f.key])
                                      ? (_openBlock(), _createElementBlock("button", {
                                          key: 0,
                                          type: "button",
                                          class: "btn sm choice-clear",
                                          onClick: $event => (_ctx.form[f.key]='')
                                        }, _toDisplayString(_ctx.t('Clear')), 9 /* TEXT, PROPS */, _hoisted_287))
                                      : _createCommentVNode("v-if", true)
                                  ]))
                                : (f.type==='checkbox')
                                  ? (_openBlock(), _createElementBlock("div", _hoisted_288, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(f.options, (o) => {
                                        return (_openBlock(), _createElementBlock("label", {
                                          key: o,
                                          class: "choice-opt"
                                        }, [
                                          _withDirectives(_createElementVNode("input", {
                                            type: "checkbox",
                                            value: o,
                                            "onUpdate:modelValue": $event => ((_ctx.form[f.key]) = $event)
                                          }, null, 8 /* PROPS */, _hoisted_289), [
                                            [_vModelCheckbox, _ctx.form[f.key]]
                                          ]),
                                          _createTextVNode(),
                                          _createElementVNode("span", null, _toDisplayString(o), 1 /* TEXT */)
                                        ]))
                                      }), 128 /* KEYED_FRAGMENT */)),
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.cbOld(f), (o) => {
                                        return (_openBlock(), _createElementBlock("label", {
                                          key: 'old:'+o,
                                          class: "choice-opt",
                                          title: _ctx.t('No longer one of the choices; kept as it was.')
                                        }, [
                                          _withDirectives(_createElementVNode("input", {
                                            type: "checkbox",
                                            value: o,
                                            "onUpdate:modelValue": $event => ((_ctx.form[f.key]) = $event)
                                          }, null, 8 /* PROPS */, _hoisted_291), [
                                            [_vModelCheckbox, _ctx.form[f.key]]
                                          ]),
                                          _createTextVNode(),
                                          _createElementVNode("span", null, _toDisplayString(_ctx.t('(old)')) + " " + _toDisplayString(o), 1 /* TEXT */)
                                        ], 8 /* PROPS */, _hoisted_290))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ]))
                                  : ((f.type==='image' || f.type==='image_crop') && !_ctx.isOwner)
                                    ? (_openBlock(), _createElementBlock("div", _hoisted_292, [
                                        (_ctx.form[f.key])
                                          ? (_openBlock(), _createElementBlock("img", {
                                              key: 0,
                                              src: _ctx.imgUrl(_ctx.form[f.key]),
                                              class: "imgpreview"
                                            }, null, 8 /* PROPS */, _hoisted_293))
                                          : _createCommentVNode("v-if", true),
                                        _createElementVNode("div", _hoisted_294, _toDisplayString(_ctx.t('Only the owner of the collection can change its attachments.')), 1 /* TEXT */)
                                      ]))
                                    : (f.type==='image' || f.type==='image_crop')
                                      ? (_openBlock(), _createElementBlock("div", _hoisted_295, [
                                          _createElementVNode("div", {
                                            class: _normalizeClass(["dropzone", {over: _ctx.dropKey===f.key}]),
                                            onDragover: _cache[91] || (_cache[91] = _withModifiers(() => {}, ["prevent"])),
                                            onDragenter: _withModifiers($event => (_ctx.dropKey=f.key), ["prevent"]),
                                            onDragleave: _withModifiers($event => (_ctx.onDropLeave(f.key)), ["prevent"]),
                                            onDrop: _withModifiers($event => (_ctx.onImageDrop($event, f)), ["prevent"])
                                          }, [
                                            (_ctx.form[f.key])
                                              ? (_openBlock(), _createElementBlock("img", {
                                                  key: 0,
                                                  src: _ctx.imgUrl(_ctx.form[f.key]),
                                                  class: "imgpreview"
                                                }, null, 8 /* PROPS */, _hoisted_297))
                                              : (_openBlock(), _createElementBlock("div", _hoisted_298, [
                                                  _hoisted_299,
                                                  _createTextVNode(_toDisplayString(_ctx.t('Drag & drop an image here')), 1 /* TEXT */),
                                                  _hoisted_300,
                                                  _createTextVNode(_toDisplayString(f.type==='image_crop' ? _ctx.t('or choose with the button below (will be cropped)') : _ctx.t('or choose with the button below')), 1 /* TEXT */)
                                                ]))
                                          ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_296),
                                          _createElementVNode("div", _hoisted_301, [
                                            _createElementVNode("button", {
                                              type: "button",
                                              class: "btn sm",
                                              onClick: $event => (_ctx.pickImageFromNc(f))
                                            }, _toDisplayString(_ctx.t('📂 Choose file')), 9 /* TEXT, PROPS */, _hoisted_302),
                                            _createElementVNode("label", _hoisted_303, [
                                              _createTextVNode(_toDisplayString(_ctx.t('⬆ Upload')), 1 /* TEXT */),
                                              _createElementVNode("input", {
                                                type: "file",
                                                accept: "image/*",
                                                style: {"display":"none"},
                                                onChange: $event => (_ctx.onImagePick($event, f))
                                              }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_304)
                                            ]),
                                            (_ctx.form[f.key] && f.type==='image_crop')
                                              ? (_openBlock(), _createElementBlock("button", {
                                                  key: 0,
                                                  type: "button",
                                                  class: "btn sm",
                                                  onClick: $event => (_ctx.recropCurrent(f))
                                                }, _toDisplayString(_ctx.t('✂ Re-crop')), 9 /* TEXT, PROPS */, _hoisted_305))
                                              : _createCommentVNode("v-if", true),
                                            (_ctx.form[f.key])
                                              ? (_openBlock(), _createElementBlock("button", {
                                                  key: 1,
                                                  type: "button",
                                                  class: "btn sm danger",
                                                  onClick: $event => (_ctx.form[f.key]='')
                                                }, _toDisplayString(_ctx.t('Delete')), 9 /* TEXT, PROPS */, _hoisted_306))
                                              : _createCommentVNode("v-if", true)
                                          ])
                                        ]))
                                      : (f.type==='file' && !_ctx.isOwner)
                                        ? (_openBlock(), _createElementBlock("div", _hoisted_307, [
                                            (_ctx.form[f.key])
                                              ? (_openBlock(), _createElementBlock("div", _hoisted_308, [
                                                  _createElementVNode("span", _hoisted_309, _toDisplayString(_ctx.fileIcon(_ctx.form[f.key])), 1 /* TEXT */),
                                                  _createElementVNode("span", _hoisted_310, _toDisplayString(_ctx.fileName(_ctx.form[f.key])), 1 /* TEXT */),
                                                  _createElementVNode("button", {
                                                    type: "button",
                                                    class: "btn sm",
                                                    onClick: $event => (_ctx.downloadAttachment(_ctx.form[f.key])),
                                                    title: _ctx.t('Download')
                                                  }, "⬇", 8 /* PROPS */, _hoisted_311)
                                                ]))
                                              : _createCommentVNode("v-if", true),
                                            _createElementVNode("div", _hoisted_312, _toDisplayString(_ctx.t('Only the owner of the collection can change its attachments.')), 1 /* TEXT */)
                                          ]))
                                        : (f.type==='file')
                                          ? (_openBlock(), _createElementBlock("div", _hoisted_313, [
                                              (_ctx.form[f.key])
                                                ? (_openBlock(), _createElementBlock("div", _hoisted_314, [
                                                    _createElementVNode("span", _hoisted_315, _toDisplayString(_ctx.fileIcon(_ctx.form[f.key])), 1 /* TEXT */),
                                                    _createElementVNode("span", _hoisted_316, _toDisplayString(_ctx.fileName(_ctx.form[f.key])), 1 /* TEXT */),
                                                    _createElementVNode("button", {
                                                      type: "button",
                                                      class: "btn sm",
                                                      onClick: $event => (_ctx.openAttachment(_ctx.form[f.key]))
                                                    }, _toDisplayString(_ctx.t('Open')), 9 /* TEXT, PROPS */, _hoisted_317),
                                                    _createElementVNode("button", {
                                                      type: "button",
                                                      class: "btn sm",
                                                      onClick: $event => (_ctx.downloadAttachment(_ctx.form[f.key])),
                                                      title: _ctx.t('Download')
                                                    }, "⬇", 8 /* PROPS */, _hoisted_318),
                                                    _createElementVNode("button", {
                                                      type: "button",
                                                      class: "btn sm danger",
                                                      onClick: $event => (_ctx.form[f.key]='')
                                                    }, _toDisplayString(_ctx.t('Delete')), 9 /* TEXT, PROPS */, _hoisted_319)
                                                  ]))
                                                : (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                                                    _createElementVNode("div", {
                                                      class: _normalizeClass(["dropzone", {over: _ctx.dropKey===f.key}]),
                                                      onDragover: _cache[92] || (_cache[92] = _withModifiers(() => {}, ["prevent"])),
                                                      onDragenter: _withModifiers($event => (_ctx.dropKey=f.key), ["prevent"]),
                                                      onDragleave: _withModifiers($event => (_ctx.onDropLeave(f.key)), ["prevent"]),
                                                      onDrop: _withModifiers($event => (_ctx.onDocDrop($event, f)), ["prevent"])
                                                    }, [
                                                      _createElementVNode("div", _hoisted_321, [
                                                        _hoisted_322,
                                                        _createTextVNode(_toDisplayString(_ctx.t('Drag & drop PDF / Word / Excel / ODF')), 1 /* TEXT */),
                                                        _hoisted_323,
                                                        _createTextVNode(_toDisplayString(_ctx.t('or choose and attach below')), 1 /* TEXT */)
                                                      ])
                                                    ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_320),
                                                    _createElementVNode("div", _hoisted_324, [
                                                      _createElementVNode("button", {
                                                        type: "button",
                                                        class: "btn sm",
                                                        onClick: $event => (_ctx.pickDocFromNc(f))
                                                      }, _toDisplayString(_ctx.t('📂 Choose file')), 9 /* TEXT, PROPS */, _hoisted_325),
                                                      _createElementVNode("label", _hoisted_326, [
                                                        _createTextVNode(_toDisplayString(_ctx.t('⬆ Upload')), 1 /* TEXT */),
                                                        _createElementVNode("input", {
                                                          type: "file",
                                                          accept: ".pdf,.odt,.ods,.odp,.docx,.xlsx",
                                                          style: {"display":"none"},
                                                          onChange: $event => (_ctx.onDocPick($event, f))
                                                        }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_327)
                                                      ]),
                                                      _createElementVNode("button", {
                                                        type: "button",
                                                        class: "btn sm",
                                                        onClick: $event => (_ctx.openNotePicker(f))
                                                      }, _toDisplayString(_ctx.t('📝 Attach a note')), 9 /* TEXT, PROPS */, _hoisted_328)
                                                    ])
                                                  ], 64 /* STABLE_FRAGMENT */))
                                            ]))
                                          : (_ctx.isDateTime(f) && !f.secret)
                                            ? (_openBlock(), _createElementBlock("div", _hoisted_329, [
                                                _createElementVNode("input", {
                                                  type: "datetime-local",
                                                  step: f.type==='datetime_sec' ? 1 : 60,
                                                  value: _ctx.dtIn(f, _ctx.form[f.key]),
                                                  onInput: $event => (_ctx.form[f.key] = _ctx.dtOut(f, $event.target.value))
                                                }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_330)
                                              ]))
                                            : (_openBlock(), _createElementBlock("div", _hoisted_331, [
                                                _withDirectives(_createElementVNode("input", {
                                                  type: _ctx.inputType(f),
                                                  step: _ctx.inputType(f)==='number' ? 'any' : null,
                                                  class: _normalizeClass({'secret-mask': f.secret && !_ctx.reveal[f.key]}),
                                                  "onUpdate:modelValue": $event => ((_ctx.form[f.key]) = $event),
                                                  placeholder: (f.secret && _ctx.secretsMasked) ? _ctx.t('(hidden — not shared)') : (f.placeholder||''),
                                                  readonly: (f.secret && _ctx.secretsMasked) || f.key==='kp_uuid',
                                                  title: f.key==='kp_uuid' ? _ctx.t('The ID of the entry in KeePass. It is set by the import and used to refresh the collection.') : null,
                                                  autocomplete: f.secret?'off':'',
                                                  autocorrect: "off",
                                                  autocapitalize: "off",
                                                  spellcheck: "false",
                                                  "data-1p-ignore": "",
                                                  "data-lpignore": "true",
                                                  "data-bwignore": "",
                                                  "data-form-type": "other",
                                                  maxlength: _ctx.ruleMax(f),
                                                  onInput: $event => (_ctx.longNum(f, $event.target.value))
                                                }, null, 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_332), [
                                                  [_vModelDynamic, _ctx.form[f.key]]
                                                ]),
                                                (f.secret && !_ctx.secretsMasked)
                                                  ? (_openBlock(), _createElementBlock("button", {
                                                      key: 0,
                                                      type: "button",
                                                      class: "icon-btn",
                                                      onClick: _withModifiers($event => (_ctx.openPwGen('record', f)), ["stop"]),
                                                      title: _ctx.t('Generate a password')
                                                    }, "🎲", 8 /* PROPS */, _hoisted_333))
                                                  : _createCommentVNode("v-if", true),
                                                (f.secret && !_ctx.secretsMasked)
                                                  ? (_openBlock(), _createElementBlock("button", {
                                                      key: 1,
                                                      type: "button",
                                                      class: "icon-btn",
                                                      onClick: $event => (_ctx.toggleReveal(f.key))
                                                    }, _toDisplayString(_ctx.reveal[f.key]?'🙈':'👁'), 9 /* TEXT, PROPS */, _hoisted_334))
                                                  : _createCommentVNode("v-if", true)
                                              ])),
                          (_ctx.ruleHint(f))
                            ? (_openBlock(), _createElementBlock("div", _hoisted_335, "📏 " + _toDisplayString(_ctx.ruleHint(f)), 1 /* TEXT */))
                            : _createCommentVNode("v-if", true)
                        ]))
                      }), 128 /* KEYED_FRAGMENT */))
                    ]),
                    _createElementVNode("div", _hoisted_336, [
                      (_ctx.editingRecordId)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            type: "button",
                            class: "btn danger",
                            onClick: _cache[93] || (_cache[93] = $event => (_ctx.deleteRecord({id:_ctx.editingRecordId})))
                          }, _toDisplayString(_ctx.t('Delete')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      false
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 1,
                            type: "button",
                            class: "btn",
                            onClick: _cache[94] || (_cache[94] = $event => (_ctx.openVersions(_ctx.editingRecordId)))
                          }, "🕐 " + _toDisplayString(_ctx.t('Versions')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        onClick: _cache[95] || (_cache[95] = $event => (_ctx.closeRecordForm()))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        type: "submit",
                        class: "btn primary",
                        disabled: _ctx.recordSaving
                      }, _toDisplayString(_ctx.t('Save')), 9 /* TEXT, PROPS */, _hoisted_337)
                    ])
                  ], 32 /* NEED_HYDRATION */)
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Record detail "),
            (_ctx.modal && _ctx.modal.type==='detail')
              ? (_openBlock(), _createElementBlock("div", {
                  key: 5,
                  class: "modal-mask",
                  onClick: _cache[104] || (_cache[104] = _withModifiers($event => (_ctx.modal=null), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_338, [
                    _createElementVNode("div", _hoisted_339, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.modal.rec.title), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[97] || (_cache[97] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_340, [
                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.current.fields, (f) => {
                        return _withDirectives((_openBlock(), _createElementBlock("div", {
                          key: f.key,
                          class: "detail-row"
                        }, [
                          _createElementVNode("div", _hoisted_341, _toDisplayString(f.label), 1 /* TEXT */),
                          (f.type==='image' || f.type==='image_crop')
                            ? (_openBlock(), _createElementBlock("div", _hoisted_342, [
                                _createElementVNode("img", {
                                  src: _ctx.imgUrl(_ctx.modal.rec.data[f.key]),
                                  class: "imgpreview lg"
                                }, null, 8 /* PROPS */, _hoisted_343)
                              ]))
                            : (f.type==='file')
                              ? (_openBlock(), _createElementBlock("div", _hoisted_344, [
                                  _createElementVNode("span", _hoisted_345, _toDisplayString(_ctx.fileIcon(_ctx.modal.rec.data[f.key])), 1 /* TEXT */),
                                  _createElementVNode("span", _hoisted_346, _toDisplayString(_ctx.fileName(_ctx.modal.rec.data[f.key])), 1 /* TEXT */),
                                  _createElementVNode("button", {
                                    class: "btn sm",
                                    onClick: $event => (_ctx.openAttachment(_ctx.modal.rec.data[f.key]))
                                  }, _toDisplayString(_ctx.t('Open')), 9 /* TEXT, PROPS */, _hoisted_347),
                                  _createElementVNode("button", {
                                    class: "btn sm",
                                    onClick: $event => (_ctx.downloadAttachment(_ctx.modal.rec.data[f.key])),
                                    title: _ctx.t('Download')
                                  }, "⬇", 8 /* PROPS */, _hoisted_348)
                                ]))
                              : (_openBlock(), _createElementBlock("div", _hoisted_349, [
                                  (_ctx.linkFor(f, _ctx.modal.rec.data[f.key]))
                                    ? (_openBlock(), _createElementBlock("a", {
                                        key: 0,
                                        class: "val link",
                                        href: _ctx.linkFor(f, _ctx.modal.rec.data[f.key]),
                                        target: "_blank",
                                        rel: "noopener noreferrer"
                                      }, _toDisplayString(_ctx.displayVal(_ctx.modal.rec, f)), 9 /* TEXT, PROPS */, _hoisted_350))
                                    : (_openBlock(), _createElementBlock("span", {
                                        key: 1,
                                        class: _normalizeClass(["val", {mono: f.secret}])
                                      }, _toDisplayString(_ctx.displayVal(_ctx.modal.rec, f)), 3 /* TEXT, CLASS */)),
                                  (f.secret && !_ctx.secretsMasked)
                                    ? (_openBlock(), _createElementBlock("button", {
                                        key: 2,
                                        class: "icon-btn",
                                        onClick: $event => (_ctx.toggleReveal(f.key))
                                      }, _toDisplayString(_ctx.reveal[f.key]?'🙈':'👁'), 9 /* TEXT, PROPS */, _hoisted_351))
                                    : _createCommentVNode("v-if", true),
                                  (f.type==='date' || f.type==='month' || _ctx.isDateTime(f))
                                    ? (_openBlock(), _createElementBlock("button", {
                                        key: 3,
                                        type: "button",
                                        class: "icon-btn",
                                        disabled: !_ctx.apps.calendar,
                                        title: _ctx.apps.calendar ? _ctx.t('Add reminder') : _ctx.t('The Calendar app is not enabled'),
                                        onClick: $event => (_ctx.addReminder(_ctx.modal.rec, f))
                                      }, "📅", 8 /* PROPS */, _hoisted_352))
                                    : _createCommentVNode("v-if", true),
                                  (_ctx.fieldHasMap(f) && _ctx.modal.rec.data[f.key])
                                    ? (_openBlock(), _createElementBlock("button", {
                                        key: 4,
                                        type: "button",
                                        class: "icon-btn",
                                        title: _ctx.t('Open in map'),
                                        onClick: $event => (_ctx.openMap(_ctx.modal.rec.data[f.key]))
                                      }, "🌐", 8 /* PROPS */, _hoisted_353))
                                    : _createCommentVNode("v-if", true),
                                  (!(f.secret && _ctx.secretsMasked))
                                    ? (_openBlock(), _createElementBlock("button", {
                                        key: 5,
                                        class: "icon-btn",
                                        onClick: $event => (_ctx.copyVal(f.secret ? _ctx.openDecrypted[f.key] : _ctx.modal.rec.data[f.key])),
                                        title: _ctx.t('Copy')
                                      }, "⧉", 8 /* PROPS */, _hoisted_354))
                                    : _createCommentVNode("v-if", true),
                                  (_ctx.totpNow[f.key])
                                    ? (_openBlock(), _createElementBlock("span", {
                                        key: 6,
                                        class: "totp-now",
                                        title: _ctx.t('The one-time password for now')
                                      }, [
                                        _createTextVNode("🔢 "),
                                        _createElementVNode("b", _hoisted_356, _toDisplayString(_ctx.totpNow[f.key].code), 1 /* TEXT */),
                                        _createTextVNode(),
                                        _createElementVNode("small", null, _toDisplayString(_ctx.totpNow[f.key].remaining) + "s", 1 /* TEXT */),
                                        _createElementVNode("button", {
                                          type: "button",
                                          class: "icon-btn",
                                          onClick: $event => (_ctx.copyVal(_ctx.totpNow[f.key].code)),
                                          title: _ctx.t('Copy the code')
                                        }, "⧉", 8 /* PROPS */, _hoisted_357)
                                      ], 8 /* PROPS */, _hoisted_355))
                                    : _createCommentVNode("v-if", true)
                                ]))
                        ])), [
                          [_vShow, (_ctx.modal.rec.data[f.key] != null && _ctx.modal.rec.data[f.key] !== '') || (f.secret && _ctx.secretsMasked)]
                        ])
                      }), 128 /* KEYED_FRAGMENT */))
                    ]),
                    _createElementVNode("div", _hoisted_358, [
                      (_ctx.canDelete)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            class: "btn danger",
                            onClick: _cache[98] || (_cache[98] = $event => (_ctx.deleteRecord(_ctx.modal.rec)))
                          }, _toDisplayString(_ctx.t('Delete')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[99] || (_cache[99] = $event => (_ctx.copyRecord(_ctx.modal.rec)))
                      }, _toDisplayString(_ctx.t('⧉ Copy all')), 1 /* TEXT */),
                      (_ctx.isOwner && !_ctx.isLocked)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 1,
                            class: "btn",
                            onClick: _cache[100] || (_cache[100] = $event => (_ctx.openTransfer(_ctx.modal.rec)))
                          }, _toDisplayString(_ctx.t('↔ Move / Copy')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.canEdit)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 2,
                            class: "btn",
                            onClick: _cache[101] || (_cache[101] = $event => (_ctx.ctxDuplicate(_ctx.modal.rec))),
                            title: _ctx.t('Duplicate within this collection')
                          }, _toDisplayString(_ctx.t('Duplicate')), 9 /* TEXT, PROPS */, _hoisted_359))
                        : _createCommentVNode("v-if", true),
                      false
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 3,
                            class: "btn",
                            onClick: _cache[102] || (_cache[102] = $event => (_ctx.openVersions(_ctx.modal.rec.id)))
                          }, "🕐 " + _toDisplayString(_ctx.t('Versions')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.canEdit)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 4,
                            class: "btn primary",
                            onClick: _cache[103] || (_cache[103] = $event => (_ctx.editRecord(_ctx.modal.rec)))
                          }, _toDisplayString(_ctx.t('Edit')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Versions kept beside a record. Floats above the record/detail modal. "),
            (_ctx.vers.open)
              ? (_openBlock(), _createElementBlock("div", {
                  key: 6,
                  class: "modal-mask cropper-mask",
                  onClick: _cache[107] || (_cache[107] = _withModifiers($event => (_ctx.vers.open=false), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_360, [
                    _createElementVNode("div", _hoisted_361, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('Versions of “{name}”', {name: _ctx.vers.title})), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[105] || (_cache[105] = $event => (_ctx.vers.open=false))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_362, [
                      (!_ctx.vers.list.length)
                        ? (_openBlock(), _createElementBlock("p", _hoisted_363, _toDisplayString(_ctx.t('None yet. One is kept each time the record is edited, if versions are switched on in the settings.')), 1 /* TEXT */))
                        : (_openBlock(), _createElementBlock("ol", _hoisted_364, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.vers.list, (v) => {
                              return (_openBlock(), _createElementBlock("li", {
                                key: v.number,
                                style: {"display":"flex","align-items":"center","gap":"10px","padding":"6px 0","border-bottom":"1px solid var(--border)"}
                              }, [
                                _createElementVNode("span", _hoisted_365, "#" + _toDisplayString(String(v.number).padStart(2,'0')), 1 /* TEXT */),
                                _createElementVNode("span", _hoisted_366, _toDisplayString(_ctx.fmtHistTime(v.created_at)), 1 /* TEXT */),
                                _createElementVNode("span", _hoisted_367, _toDisplayString(v.size) + " B", 1 /* TEXT */),
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm",
                                  onClick: $event => (_ctx.restoreVersion(v.number))
                                }, _toDisplayString(_ctx.t('Put this one back')), 9 /* TEXT, PROPS */, _hoisted_368)
                              ]))
                            }), 128 /* KEYED_FRAGMENT */))
                          ])),
                      _createElementVNode("p", _hoisted_369, _toDisplayString(_ctx.t('Putting a version back keeps what is there now as a version of its own, so it can be undone the same way.')), 1 /* TEXT */)
                    ]),
                    _createElementVNode("div", _hoisted_370, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn primary",
                        onClick: _cache[106] || (_cache[106] = $event => (_ctx.vers.open=false))
                      }, _toDisplayString(_ctx.t('Done')), 1 /* TEXT */)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Schema editor "),
            (_ctx.modal && _ctx.modal.type==='schema')
              ? (_openBlock(), _createElementBlock("div", _hoisted_371, [
                  _createElementVNode("div", _hoisted_372, [
                    _createElementVNode("div", _hoisted_373, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.schemaMode==='template' ? (_ctx.tplEdit.row_id || _ctx.tplEdit.builtin_key ? _ctx.t('✏️ Edit template') : _ctx.t('⭐ New template')) : _ctx.t('🧩 Edit collection')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[108] || (_cache[108] = (...args) => (_ctx.closeSchemaEditor && _ctx.closeSchemaEditor(...args)))
                      }, "✕")
                    ]),
                    _createElementVNode("div", {
                      class: "modal-body",
                      ref: "schemaBody",
                      onDragover: _cache[116] || (_cache[116] = $event => (_ctx.onSchemaAutoScroll($event)))
                    }, [
                      (_ctx.schemaMode==='template')
                        ? (_openBlock(), _createElementBlock("div", _hoisted_374, [
                            _createElementVNode("div", _hoisted_375, [
                              _createElementVNode("div", _hoisted_376, [
                                _createElementVNode("label", null, "🏷️ " + _toDisplayString(_ctx.t('Template name')), 1 /* TEXT */),
                                _withDirectives(_createElementVNode("input", {
                                  "onUpdate:modelValue": _cache[109] || (_cache[109] = $event => ((_ctx.tplEdit.name) = $event))
                                }, null, 512 /* NEED_PATCH */), [
                                  [_vModelText, _ctx.tplEdit.name]
                                ])
                              ]),
                              _createElementVNode("div", _hoisted_377, [
                                _createElementVNode("label", null, "🎨 " + _toDisplayString(_ctx.t('Color')), 1 /* TEXT */),
                                _withDirectives(_createElementVNode("input", {
                                  type: "color",
                                  "onUpdate:modelValue": _cache[110] || (_cache[110] = $event => ((_ctx.tplEdit.color) = $event)),
                                  style: {"height":"44px","padding":"4px","width":"100%"}
                                }, null, 512 /* NEED_PATCH */), [
                                  [_vModelText, _ctx.tplEdit.color]
                                ])
                              ])
                            ]),
                            _createElementVNode("div", _hoisted_378, [
                              _createElementVNode("div", _hoisted_379, [
                                _createElementVNode("label", null, "😀 " + _toDisplayString(_ctx.t('Icon')), 1 /* TEXT */),
                                _createElementVNode("div", _hoisted_380, [
                                  _createElementVNode("button", {
                                    type: "button",
                                    class: _normalizeClass(["iconpick-cur", {open: _ctx.iconPickerOpen && _ctx.iconTarget==='tplEdit'}]),
                                    onClick: _cache[111] || (_cache[111] = _withModifiers($event => (_ctx.openIconPicker('tplEdit')), ["stop"])),
                                    title: _ctx.t('Click to choose an icon')
                                  }, _toDisplayString(_ctx.tplEdit.icon || '🗂️'), 11 /* TEXT, CLASS, PROPS */, _hoisted_381),
                                  _withDirectives(_createElementVNode("input", {
                                    "onUpdate:modelValue": _cache[112] || (_cache[112] = $event => ((_ctx.tplEdit.icon) = $event)),
                                    maxlength: "16",
                                    placeholder: _ctx.t('Emoji')
                                  }, null, 8 /* PROPS */, _hoisted_382), [
                                    [_vModelText, _ctx.tplEdit.icon]
                                  ])
                                ])
                              ]),
                              _createElementVNode("div", _hoisted_383, [
                                _createElementVNode("label", null, "📝 " + _toDisplayString(_ctx.t('Description')), 1 /* TEXT */),
                                _withDirectives(_createElementVNode("input", {
                                  "onUpdate:modelValue": _cache[113] || (_cache[113] = $event => ((_ctx.tplEdit.description) = $event))
                                }, null, 512 /* NEED_PATCH */), [
                                  [_vModelText, _ctx.tplEdit.description]
                                ])
                              ])
                            ])
                          ]))
                        : _createCommentVNode("v-if", true),
                      (_ctx.schemaMode!=='template')
                        ? (_openBlock(), _createElementBlock("p", _hoisted_384, _toDisplayString(_ctx.t('※ Here you edit this collection\'s input form — the fields records are entered into. It does not change the records already saved.')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("p", _hoisted_385, _toDisplayString(_ctx.t('The fields you create here become the input form. 🏷️ Emphasis marks the field(s) used as the record\'s name — shown as the record title in lists, cards and details, and used for name sorting. Tick more than one to combine them (e.g. first name + last name), joined in field order; the emphasized values are shown in bold.')), 1 /* TEXT */),
                      (_ctx.schemaMode!=='template')
                        ? (_openBlock(), _createElementBlock("div", _hoisted_386, [
                            _createElementVNode("div", _hoisted_387, "🔗 " + _toDisplayString(_ctx.t('Concatenate with: on a field, pick the next field to show combined with it, and the character to put between them — chain them (A→B→C) for a 3-way combine (e.g. Last name → First name → “Yamada Taro”). This only changes how records are shown in lists/table; the stored data is not merged.')), 1 /* TEXT */)
                          ]))
                        : _createCommentVNode("v-if", true),
                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.schemaFields, (f, i) => {
                        return (_openBlock(), _createElementBlock("div", {
                          key: f._uid,
                          class: _normalizeClass(["schema-row sortable", {dragover: _ctx.dragOverIndex===i, dragging: _ctx.dragIndex===i}]),
                          onDragover: _withModifiers($event => (_ctx.onFieldDragOver(i)), ["prevent"]),
                          onDrop: _withModifiers($event => (_ctx.onFieldDrop(i)), ["prevent"]),
                          onDragleave: $event => (_ctx.onFieldDragLeave(i))
                        }, [
                          _createElementVNode("span", {
                            class: "drag-handle",
                            draggable: "true",
                            onDragstart: $event => (_ctx.onFieldDragStart(i, $event)),
                            onDragend: _cache[114] || (_cache[114] = (...args) => (_ctx.onFieldDragEnd && _ctx.onFieldDragEnd(...args))),
                            title: _ctx.t('Drag to reorder')
                          }, "⠿", 40 /* PROPS, NEED_HYDRATION */, _hoisted_389),
                          _withDirectives(_createElementVNode("input", {
                            "onUpdate:modelValue": $event => ((f.label) = $event),
                            class: _normalizeClass({'field-required-empty': !(f.label||'').trim()}),
                            placeholder: _ctx.t('Display name (required)')
                          }, null, 10 /* CLASS, PROPS */, _hoisted_390), [
                            [_vModelText, f.label]
                          ]),
                          _withDirectives(_createElementVNode("select", {
                            "onUpdate:modelValue": $event => ((f.type) = $event)
                          }, [
                            _createElementVNode("option", _hoisted_392, _toDisplayString(_ctx.t('Text')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_393, _toDisplayString(_ctx.t('Multi-line text')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_394, _toDisplayString(_ctx.t('Password')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_395, _toDisplayString(_ctx.t('Numeric')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_396, _toDisplayString(_ctx.t('Date')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_397, _toDisplayString(_ctx.t('Year/Month')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_398, _toDisplayString(_ctx.t('Date and time')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_399, _toDisplayString(_ctx.t('Date and time (with seconds)')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_400, _toDisplayString(_ctx.t('Email')), 1 /* TEXT */),
                            _hoisted_401,
                            _createElementVNode("option", _hoisted_402, _toDisplayString(_ctx.t('Phone number')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_403, _toDisplayString(_ctx.t('Address (map link)')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_404, _toDisplayString(_ctx.t('Choices (dropdown)')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_405, _toDisplayString(_ctx.t('Choices (radio, single)')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_406, _toDisplayString(_ctx.t('Choices (checkboxes, multiple)')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_407, _toDisplayString(_ctx.t('Image (as-is / resize)')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_408, _toDisplayString(_ctx.t('Image (crop)')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_409, _toDisplayString(_ctx.t('File attachment (PDF/Word/Excel/ODF, notes)')), 1 /* TEXT */)
                          ], 8 /* PROPS */, _hoisted_391), [
                            [_vModelSelect, f.type]
                          ]),
                          _createElementVNode("div", _hoisted_410, [
                            _createElementVNode("button", {
                              type: "button",
                              class: "icon-btn row-step",
                              disabled: i===0,
                              "aria-label": _ctx.t('Move up'),
                              title: _ctx.t('Move up'),
                              onClick: $event => (_ctx.stepRow('field', i, -1, $event))
                            }, "▲", 8 /* PROPS */, _hoisted_411),
                            _createElementVNode("button", {
                              type: "button",
                              class: "icon-btn row-step",
                              disabled: i===_ctx.schemaFields.length-1,
                              "aria-label": _ctx.t('Move down'),
                              title: _ctx.t('Move down'),
                              onClick: $event => (_ctx.stepRow('field', i, 1, $event))
                            }, "▼", 8 /* PROPS */, _hoisted_412),
                            _createElementVNode("button", {
                              class: "icon-btn",
                              onClick: $event => (_ctx.removeSchemaField(i)),
                              title: _ctx.t('Delete')
                            }, "🗑", 8 /* PROPS */, _hoisted_413)
                          ]),
                          (f.type==='select'||f.type==='radio'||f.type==='checkbox')
                            ? _withDirectives((_openBlock(), _createElementBlock("textarea", {
                                key: 0,
                                "onUpdate:modelValue": $event => ((f.options) = $event),
                                placeholder: _ctx.t('Enter choices, one per line'),
                                style: {"grid-column":"1/-1","min-height":"56px"}
                              }, null, 8 /* PROPS */, _hoisted_414)), [
                                [_vModelText, f.options]
                              ])
                            : _createCommentVNode("v-if", true),
                          (f.type==='image')
                            ? (_openBlock(), _createElementBlock("div", _hoisted_415, [
                                _createElementVNode("label", _hoisted_416, [
                                  _withDirectives(_createElementVNode("input", {
                                    type: "checkbox",
                                    "onUpdate:modelValue": $event => ((f._orig) = $event)
                                  }, null, 8 /* PROPS */, _hoisted_417), [
                                    [_vModelCheckbox, f._orig]
                                  ]),
                                  _createTextVNode(" " + _toDisplayString(_ctx.t('Save at original size (no processing)')), 1 /* TEXT */)
                                ]),
                                (!f._orig)
                                  ? (_openBlock(), _createElementBlock("label", _hoisted_418, [
                                      _createTextVNode(_toDisplayString(_ctx.t('Max size')) + " ", 1 /* TEXT */),
                                      _withDirectives(_createElementVNode("input", {
                                        type: "number",
                                        min: "200",
                                        max: "6000",
                                        step: "100",
                                        "onUpdate:modelValue": $event => ((f._max) = $event)
                                      }, null, 8 /* PROPS */, _hoisted_419), [
                                        [
                                          _vModelText,
                                          f._max,
                                          void 0,
                                          { number: true }
                                        ]
                                      ]),
                                      _createTextVNode(" px")
                                    ]))
                                  : _createCommentVNode("v-if", true),
                                (!f._orig)
                                  ? (_openBlock(), _createElementBlock("label", _hoisted_420, [
                                      _createTextVNode(_toDisplayString(_ctx.t('Save format')) + " ", 1 /* TEXT */),
                                      _withDirectives(_createElementVNode("select", {
                                        "onUpdate:modelValue": $event => ((f._format) = $event)
                                      }, [
                                        _createElementVNode("option", _hoisted_422, _toDisplayString(_ctx.t('JPEG (lightweight)')), 1 /* TEXT */),
                                        _createElementVNode("option", _hoisted_423, _toDisplayString(_ctx.t('PNG (high quality, transparency)')), 1 /* TEXT */),
                                        _createElementVNode("option", _hoisted_424, _toDisplayString(_ctx.t('WebP (high compression)')), 1 /* TEXT */)
                                      ], 8 /* PROPS */, _hoisted_421), [
                                        [_vModelSelect, f._format]
                                      ])
                                    ]))
                                  : _createCommentVNode("v-if", true)
                              ]))
                            : (f.type==='image_crop')
                              ? (_openBlock(), _createElementBlock("div", _hoisted_425, [
                                  _createElementVNode("label", _hoisted_426, [
                                    _createTextVNode(_toDisplayString(_ctx.t('Ratio')) + " ", 1 /* TEXT */),
                                    _withDirectives(_createElementVNode("select", {
                                      "onUpdate:modelValue": $event => ((f._ratio) = $event)
                                    }, [
                                      _createElementVNode("option", _hoisted_428, _toDisplayString(_ctx.t('1:1 (square, portrait)')), 1 /* TEXT */),
                                      _createElementVNode("option", _hoisted_429, _toDisplayString(_ctx.t('3:4 (portrait)')), 1 /* TEXT */),
                                      _createElementVNode("option", _hoisted_430, _toDisplayString(_ctx.t('4:3 (landscape)')), 1 /* TEXT */),
                                      _createElementVNode("option", _hoisted_431, _toDisplayString(_ctx.t('16:9 (wide)')), 1 /* TEXT */),
                                      _createElementVNode("option", _hoisted_432, _toDisplayString(_ctx.t('Free')), 1 /* TEXT */)
                                    ], 8 /* PROPS */, _hoisted_427), [
                                      [_vModelSelect, f._ratio]
                                    ])
                                  ]),
                                  _createElementVNode("label", _hoisted_433, [
                                    _createTextVNode(_toDisplayString(_ctx.t('Output width')) + " ", 1 /* TEXT */),
                                    _withDirectives(_createElementVNode("input", {
                                      type: "number",
                                      min: "100",
                                      max: "4000",
                                      step: "50",
                                      "onUpdate:modelValue": $event => ((f._out) = $event)
                                    }, null, 8 /* PROPS */, _hoisted_434), [
                                      [
                                        _vModelText,
                                        f._out,
                                        void 0,
                                        { number: true }
                                      ]
                                    ]),
                                    _createTextVNode(" px")
                                  ]),
                                  _createElementVNode("label", _hoisted_435, [
                                    _createTextVNode(_toDisplayString(_ctx.t('Save format')) + " ", 1 /* TEXT */),
                                    _withDirectives(_createElementVNode("select", {
                                      "onUpdate:modelValue": $event => ((f._format) = $event)
                                    }, [
                                      _createElementVNode("option", _hoisted_437, _toDisplayString(_ctx.t('JPEG (lightweight)')), 1 /* TEXT */),
                                      _createElementVNode("option", _hoisted_438, _toDisplayString(_ctx.t('PNG (high quality, transparency)')), 1 /* TEXT */),
                                      _createElementVNode("option", _hoisted_439, _toDisplayString(_ctx.t('WebP (high compression)')), 1 /* TEXT */)
                                    ], 8 /* PROPS */, _hoisted_436), [
                                      [_vModelSelect, f._format]
                                    ])
                                  ])
                                ]))
                              : _createCommentVNode("v-if", true),
                          (_ctx.ruleTypes.includes(f.type))
                            ? (_openBlock(), _createElementBlock("div", _hoisted_440, [
                                _createElementVNode("label", _hoisted_441, [
                                  _createTextVNode(_toDisplayString(_ctx.t('Character type')) + " ", 1 /* TEXT */),
                                  _withDirectives(_createElementVNode("select", {
                                    "onUpdate:modelValue": $event => ((f._charset) = $event)
                                  }, [
                                    _createElementVNode("option", _hoisted_443, _toDisplayString(_ctx.t('No restriction')), 1 /* TEXT */),
                                    _createElementVNode("option", _hoisted_444, _toDisplayString(_ctx.t('Digits only (0-9)')), 1 /* TEXT */),
                                    _createElementVNode("option", _hoisted_445, _toDisplayString(_ctx.t('Alphanumeric')), 1 /* TEXT */),
                                    _createElementVNode("option", _hoisted_446, _toDisplayString(_ctx.t('Letters')), 1 /* TEXT */),
                                    _createElementVNode("option", _hoisted_447, _toDisplayString(_ctx.t('Hexadecimal')), 1 /* TEXT */),
                                    _createElementVNode("option", _hoisted_448, _toDisplayString(_ctx.t('ASCII (incl. symbols)')), 1 /* TEXT */),
                                    _createElementVNode("option", _hoisted_449, _toDisplayString(_ctx.t('Phone number (digits, +-() )')), 1 /* TEXT */),
                                    _createElementVNode("option", _hoisted_450, _toDisplayString(_ctx.t('Custom (regex)')), 1 /* TEXT */)
                                  ], 8 /* PROPS */, _hoisted_442), [
                                    [_vModelSelect, f._charset]
                                  ])
                                ]),
                                (f._charset==='custom')
                                  ? (_openBlock(), _createElementBlock("label", _hoisted_451, [
                                      _createTextVNode(_toDisplayString(_ctx.t('Pattern')) + " ", 1 /* TEXT */),
                                      _withDirectives(_createElementVNode("input", {
                                        "onUpdate:modelValue": $event => ((f._pattern) = $event),
                                        placeholder: _ctx.t('e.g. [0-9]{3}-[0-9]{4}'),
                                        style: {"min-width":"150px"}
                                      }, null, 8 /* PROPS */, _hoisted_452), [
                                        [_vModelText, f._pattern]
                                      ]),
                                      _createTextVNode(),
                                      _createElementVNode("button", {
                                        type: "button",
                                        class: "icon-btn",
                                        onClick: _withModifiers($event => (f._rxHelp = !f._rxHelp), ["prevent"]),
                                        title: _ctx.t('Pattern help')
                                      }, "?", 8 /* PROPS */, _hoisted_453)
                                    ]))
                                  : _createCommentVNode("v-if", true),
                                (f._charset==='custom' && _ctx.patternError(f._pattern))
                                  ? (_openBlock(), _createElementBlock("div", _hoisted_454, "⚠️ " + _toDisplayString(_ctx.t('This pattern cannot be used:')) + " " + _toDisplayString(_ctx.patternError(f._pattern)), 1 /* TEXT */))
                                  : _createCommentVNode("v-if", true),
                                (f._charset==='custom' && f._rxHelp)
                                  ? (_openBlock(), _createElementBlock("div", _hoisted_455, [
                                      _createElementVNode("table", _hoisted_456, [
                                        _createElementVNode("tr", null, [
                                          _createElementVNode("th", _hoisted_457, _toDisplayString(_ctx.t('Use')), 1 /* TEXT */),
                                          _createElementVNode("th", _hoisted_458, _toDisplayString(_ctx.t('Pattern')), 1 /* TEXT */),
                                          _createElementVNode("th", _hoisted_459, _toDisplayString(_ctx.t('Matches')), 1 /* TEXT */),
                                          _createElementVNode("th", _hoisted_460, _toDisplayString(_ctx.t('Does not match')), 1 /* TEXT */)
                                        ]),
                                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.patternExamples, (x) => {
                                          return (_openBlock(), _createElementBlock("tr", {
                                            key: x.p
                                          }, [
                                            _createElementVNode("td", null, _toDisplayString(_ctx.t(x.use)), 1 /* TEXT */),
                                            _createElementVNode("td", null, [
                                              _createElementVNode("code", {
                                                style: {"cursor":"pointer"},
                                                onClick: $event => (f._pattern = x.p),
                                                title: _ctx.t('Use this pattern')
                                              }, _toDisplayString(x.p), 9 /* TEXT, PROPS */, _hoisted_461)
                                            ]),
                                            _createElementVNode("td", null, [
                                              _createElementVNode("code", null, _toDisplayString(x.ok), 1 /* TEXT */)
                                            ]),
                                            _createElementVNode("td", null, [
                                              _createElementVNode("code", null, _toDisplayString(x.ng), 1 /* TEXT */)
                                            ])
                                          ]))
                                        }), 128 /* KEYED_FRAGMENT */))
                                      ]),
                                      _createElementVNode("ul", _hoisted_462, [
                                        _createElementVNode("li", null, _toDisplayString(_ctx.t('The whole value has to match (no need to write ^ or $).')), 1 /* TEXT */),
                                        _createElementVNode("li", null, _toDisplayString(_ctx.t('Upper and lower case are told apart; (?i) cannot be used.')), 1 /* TEXT */),
                                        _createElementVNode("li", null, _toDisplayString(_ctx.t('To allow "-" itself, put it last inside [ ].')), 1 /* TEXT */),
                                        _createElementVNode("li", null, _toDisplayString(_ctx.t('Patterns are JavaScript regular expressions.')), 1 /* TEXT */)
                                      ]),
                                      _createElementVNode("label", null, [
                                        _createTextVNode(_toDisplayString(_ctx.t('Try it')) + " ", 1 /* TEXT */),
                                        _withDirectives(_createElementVNode("input", {
                                          "onUpdate:modelValue": $event => ((f._rxTry) = $event),
                                          style: {"min-width":"150px"}
                                        }, null, 8 /* PROPS */, _hoisted_463), [
                                          [_vModelText, f._rxTry]
                                        ])
                                      ]),
                                      (f._rxTry !== undefined && f._rxTry !== '' && !_ctx.patternError(f._pattern))
                                        ? (_openBlock(), _createElementBlock("span", {
                                            key: 0,
                                            style: _normalizeStyle({color: _ctx.patternTry(f._pattern, f._rxTry) ? 'var(--success,#16a34a)' : 'var(--danger)'})
                                          }, _toDisplayString(_ctx.patternTry(f._pattern, f._rxTry) ? '✓ ' + _ctx.t('Matches') : '✗ ' + _ctx.t('Does not match')), 5 /* TEXT, STYLE */))
                                        : _createCommentVNode("v-if", true)
                                    ]))
                                  : _createCommentVNode("v-if", true),
                                _createElementVNode("label", _hoisted_464, [
                                  _createTextVNode(_toDisplayString(_ctx.t('Min')) + " ", 1 /* TEXT */),
                                  _withDirectives(_createElementVNode("input", {
                                    type: "number",
                                    min: "0",
                                    max: "9999",
                                    "onUpdate:modelValue": $event => ((f._rmin) = $event),
                                    style: {"width":"66px"}
                                  }, null, 8 /* PROPS */, _hoisted_465), [
                                    [
                                      _vModelText,
                                      f._rmin,
                                      void 0,
                                      { number: true }
                                    ]
                                  ]),
                                  _createTextVNode(" " + _toDisplayString(_ctx.t('chars')), 1 /* TEXT */)
                                ]),
                                _createElementVNode("label", _hoisted_466, [
                                  _createTextVNode(_toDisplayString(_ctx.t('Max')) + " ", 1 /* TEXT */),
                                  _withDirectives(_createElementVNode("input", {
                                    type: "number",
                                    min: "0",
                                    max: "99999",
                                    "onUpdate:modelValue": $event => ((f._rmax) = $event),
                                    style: {"width":"74px"}
                                  }, null, 8 /* PROPS */, _hoisted_467), [
                                    [
                                      _vModelText,
                                      f._rmax,
                                      void 0,
                                      { number: true }
                                    ]
                                  ]),
                                  _createTextVNode(" " + _toDisplayString(_ctx.t('chars')), 1 /* TEXT */)
                                ])
                              ]))
                            : _createCommentVNode("v-if", true),
                          _createElementVNode("div", _hoisted_468, [
                            _createElementVNode("label", null, [
                              _createElementVNode("input", {
                                type: "checkbox",
                                checked: f.is_title,
                                onChange: $event => (_ctx.setTitleField(i))
                              }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_469),
                              _createTextVNode(" " + _toDisplayString(_ctx.t('🏷️ Emphasis')), 1 /* TEXT */)
                            ]),
                            _createElementVNode("label", null, [
                              _withDirectives(_createElementVNode("input", {
                                type: "checkbox",
                                "onUpdate:modelValue": $event => ((f.required) = $event)
                              }, null, 8 /* PROPS */, _hoisted_470), [
                                [_vModelCheckbox, f.required]
                              ]),
                              _createTextVNode(" " + _toDisplayString(_ctx.t('Required')), 1 /* TEXT */)
                            ]),
                            _createElementVNode("label", null, [
                              _withDirectives(_createElementVNode("input", {
                                type: "checkbox",
                                "onUpdate:modelValue": $event => ((f.secret) = $event)
                              }, null, 8 /* PROPS */, _hoisted_471), [
                                [_vModelCheckbox, f.secret]
                              ]),
                              _createTextVNode(" " + _toDisplayString(_ctx.t('Secret (masked)')), 1 /* TEXT */)
                            ]),
                            (!f.is_title && !f.secret && f.type!=='image' && f.type!=='image_crop' && f.type!=='file' && !_ctx.concatSourceLabel(f))
                              ? (_openBlock(), _createElementBlock("span", _hoisted_472, [
                                  _createTextVNode(_toDisplayString(_ctx.t('Show in')) + ": ", 1 /* TEXT */),
                                  _createElementVNode("label", null, [
                                    _withDirectives(_createElementVNode("input", {
                                      type: "checkbox",
                                      "onUpdate:modelValue": $event => ((f.list_show) = $event)
                                    }, null, 8 /* PROPS */, _hoisted_473), [
                                      [_vModelCheckbox, f.list_show]
                                    ]),
                                    _createTextVNode(" " + _toDisplayString(_ctx.t('List')), 1 /* TEXT */)
                                  ]),
                                  _createElementVNode("label", null, [
                                    _withDirectives(_createElementVNode("input", {
                                      type: "checkbox",
                                      "onUpdate:modelValue": $event => ((f.table_show) = $event)
                                    }, null, 8 /* PROPS */, _hoisted_474), [
                                      [_vModelCheckbox, f.table_show]
                                    ]),
                                    _createTextVNode(" " + _toDisplayString(_ctx.t('Table')), 1 /* TEXT */)
                                  ]),
                                  _createElementVNode("label", null, [
                                    _withDirectives(_createElementVNode("input", {
                                      type: "checkbox",
                                      "onUpdate:modelValue": $event => ((f.card_show) = $event)
                                    }, null, 8 /* PROPS */, _hoisted_475), [
                                      [_vModelCheckbox, f.card_show]
                                    ]),
                                    _createTextVNode(" " + _toDisplayString(_ctx.t('Cards')), 1 /* TEXT */)
                                  ])
                                ]))
                              : _createCommentVNode("v-if", true),
                            (_ctx.concatSourceLabel(f))
                              ? (_openBlock(), _createElementBlock("span", _hoisted_476, "🔗 " + _toDisplayString(_ctx.t('Concatenated from')) + ": " + _toDisplayString(_ctx.concatSourceLabel(f)), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true),
                            _createElementVNode("label", null, [
                              _createTextVNode("🔗 " + _toDisplayString(_ctx.t('Concatenate with')) + " ", 1 /* TEXT */),
                              _createElementVNode("select", {
                                value: f._cnext||0,
                                onChange: $event => (f._cnext = Number($event.target.value))
                              }, [
                                _createElementVNode("option", _hoisted_478, _toDisplayString(_ctx.t('Do not concatenate')), 1 /* TEXT */),
                                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.concatTargets(f), (g) => {
                                  return (_openBlock(), _createElementBlock("option", {
                                    key: g._uid,
                                    value: g._uid
                                  }, _toDisplayString(g.label), 9 /* TEXT, PROPS */, _hoisted_479))
                                }), 128 /* KEYED_FRAGMENT */))
                              ], 40 /* PROPS, NEED_HYDRATION */, _hoisted_477)
                            ]),
                            (f._cnext)
                              ? (_openBlock(), _createElementBlock("label", _hoisted_480, [
                                  _createTextVNode(_toDisplayString(_ctx.t('Separator')) + " ", 1 /* TEXT */),
                                  _withDirectives(_createElementVNode("select", {
                                    "onUpdate:modelValue": $event => ((f._csep) = $event)
                                  }, [
                                    _createElementVNode("option", _hoisted_482, _toDisplayString(_ctx.t('None')), 1 /* TEXT */),
                                    _createElementVNode("option", _hoisted_483, _toDisplayString(_ctx.t('Half-width space')), 1 /* TEXT */),
                                    (_ctx.isCjkUi || f._csep==='fullspace')
                                      ? (_openBlock(), _createElementBlock("option", _hoisted_484, _toDisplayString(_ctx.t('Full-width space')), 1 /* TEXT */))
                                      : _createCommentVNode("v-if", true),
                                    _createElementVNode("option", _hoisted_485, _toDisplayString(_ctx.t('Custom symbol')), 1 /* TEXT */),
                                    _createElementVNode("option", _hoisted_486, _toDisplayString(_ctx.t('Half-width parentheses ( )')), 1 /* TEXT */),
                                    (_ctx.isCjkUi || f._csep==='parenfull')
                                      ? (_openBlock(), _createElementBlock("option", _hoisted_487, _toDisplayString(_ctx.t('Full-width parentheses （ ）')), 1 /* TEXT */))
                                      : _createCommentVNode("v-if", true)
                                  ], 8 /* PROPS */, _hoisted_481), [
                                    [_vModelSelect, f._csep]
                                  ]),
                                  (f._csep==='custom')
                                    ? _withDirectives((_openBlock(), _createElementBlock("input", {
                                        key: 0,
                                        "onUpdate:modelValue": $event => ((f._csepChar) = $event),
                                        maxlength: "4",
                                        placeholder: _ctx.t('e.g. / , -'),
                                        style: {"width":"70px","margin-left":"4px"}
                                      }, null, 8 /* PROPS */, _hoisted_488)), [
                                        [_vModelText, f._csepChar]
                                      ])
                                    : _createCommentVNode("v-if", true)
                                ]))
                              : _createCommentVNode("v-if", true),
                            (_ctx.schemaMode !== 'template')
                              ? (_openBlock(), _createElementBlock("span", {
                                  key: 3,
                                  class: "field-fill",
                                  title: _ctx.t('Records with data / total records')
                                }, _toDisplayString(_ctx.fieldFill(f)), 9 /* TEXT, PROPS */, _hoisted_489))
                              : _createCommentVNode("v-if", true)
                          ])
                        ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_388))
                      }), 128 /* KEYED_FRAGMENT */)),
                      _createElementVNode("button", {
                        class: "btn block",
                        onClick: _cache[115] || (_cache[115] = (...args) => (_ctx.addSchemaField && _ctx.addSchemaField(...args)))
                      }, _toDisplayString(_ctx.t('＋ Add field')), 1 /* TEXT */)
                    ], 544 /* NEED_HYDRATION, NEED_PATCH */),
                    _createElementVNode("div", _hoisted_490, [
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[117] || (_cache[117] = (...args) => (_ctx.closeSchemaEditor && _ctx.closeSchemaEditor(...args)))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      (_ctx.schemaMode==='template')
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            class: "btn primary",
                            onClick: _cache[118] || (_cache[118] = (...args) => (_ctx.saveTemplate && _ctx.saveTemplate(...args)))
                          }, _toDisplayString(_ctx.t('Save template')), 1 /* TEXT */))
                        : (_openBlock(), _createElementBlock("button", {
                            key: 1,
                            class: "btn primary",
                            onClick: _cache[119] || (_cache[119] = (...args) => (_ctx.saveSchema && _ctx.saveSchema(...args)))
                          }, _toDisplayString(_ctx.t('Save fields')), 1 /* TEXT */))
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Duplicate collection "),
            (_ctx.modal && _ctx.modal.type==='duplicate')
              ? (_openBlock(), _createElementBlock("div", _hoisted_491, [
                  _createElementVNode("div", _hoisted_492, [
                    _createElementVNode("div", _hoisted_493, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('📄 Duplicate collection')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[120] || (_cache[120] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_494, [
                      _createElementVNode("div", _hoisted_495, [
                        _createElementVNode("label", null, "🏷️ " + _toDisplayString(_ctx.t('New name')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          "onUpdate:modelValue": _cache[121] || (_cache[121] = $event => ((_ctx.dupForm.name) = $event))
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.dupForm.name]
                        ])
                      ]),
                      _createElementVNode("label", _hoisted_496, [
                        _withDirectives(_createElementVNode("input", {
                          type: "checkbox",
                          "onUpdate:modelValue": _cache[122] || (_cache[122] = $event => ((_ctx.dupForm.withRecords) = $event))
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelCheckbox, _ctx.dupForm.withRecords]
                        ]),
                        _createTextVNode(" " + _toDisplayString(_ctx.t('Also duplicate the records (data)')), 1 /* TEXT */)
                      ]),
                      _createElementVNode("div", _hoisted_497, _toDisplayString(_ctx.t('Unchecked: an empty copy with the same fields. Checked: also copies every record and its attachments.')), 1 /* TEXT */)
                    ]),
                    _createElementVNode("div", _hoisted_498, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        onClick: _cache[123] || (_cache[123] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn primary",
                        disabled: _ctx.dupForm.busy || !_ctx.dupForm.name.trim(),
                        onClick: _cache[124] || (_cache[124] = (...args) => (_ctx.commitDuplicate && _ctx.commitDuplicate(...args)))
                      }, _toDisplayString(_ctx.t('Duplicate')), 9 /* TEXT, PROPS */, _hoisted_499)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Reorder records (registration order) "),
            (_ctx.modal && _ctx.modal.type==='reorder')
              ? (_openBlock(), _createElementBlock("div", _hoisted_500, [
                  _createElementVNode("div", _hoisted_501, [
                    _createElementVNode("div", _hoisted_502, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('⇅ Edit the saved record order')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[125] || (_cache[125] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_503, [
                      _createElementVNode("p", _hoisted_504, _toDisplayString(_ctx.t('This rewrites the records’ saved registration order (not just the on-screen view). Sort by up to 5 fields, and/or drag rows by hand. The result is what you’ll see in “Registration order”.')), 1 /* TEXT */),
                      (_ctx.reorderFields.length)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_505, [
                            _createElementVNode("div", _hoisted_506, _toDisplayString(_ctx.t('Sort by fields (top = highest priority)')), 1 /* TEXT */),
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.reorder.keys, (k, ki) => {
                              return (_openBlock(), _createElementBlock("div", {
                                key: ki,
                                class: "reorder-keyrow"
                              }, [
                                _createElementVNode("span", _hoisted_507, _toDisplayString(ki + 1), 1 /* TEXT */),
                                _withDirectives(_createElementVNode("select", {
                                  "onUpdate:modelValue": $event => ((k.field) = $event),
                                  class: "reorder-keysel"
                                }, [
                                  _createElementVNode("option", _hoisted_509, _toDisplayString(_ctx.t('— none —')), 1 /* TEXT */),
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.reorderFields, (f) => {
                                    return (_openBlock(), _createElementBlock("option", {
                                      key: f.key,
                                      value: f.key
                                    }, _toDisplayString(f.label), 9 /* TEXT, PROPS */, _hoisted_510))
                                  }), 128 /* KEYED_FRAGMENT */))
                                ], 8 /* PROPS */, _hoisted_508), [
                                  [_vModelSelect, k.field]
                                ]),
                                _withDirectives(_createElementVNode("select", {
                                  "onUpdate:modelValue": $event => ((k.dir) = $event),
                                  class: "reorder-keydir"
                                }, [
                                  _createElementVNode("option", _hoisted_512, _toDisplayString(_ctx.t('Ascending')), 1 /* TEXT */),
                                  _createElementVNode("option", _hoisted_513, _toDisplayString(_ctx.t('Descending')), 1 /* TEXT */)
                                ], 8 /* PROPS */, _hoisted_511), [
                                  [_vModelSelect, k.dir]
                                ]),
                                (_ctx.reorder.keys.length>1)
                                  ? (_openBlock(), _createElementBlock("button", {
                                      key: 0,
                                      type: "button",
                                      class: "icon-btn",
                                      onClick: $event => (_ctx.removeReorderKey(ki)),
                                      title: _ctx.t('Remove')
                                    }, "✕", 8 /* PROPS */, _hoisted_514))
                                  : _createCommentVNode("v-if", true)
                              ]))
                            }), 128 /* KEYED_FRAGMENT */)),
                            _createElementVNode("div", _hoisted_515, [
                              (_ctx.reorder.keys.length<5)
                                ? (_openBlock(), _createElementBlock("button", {
                                    key: 0,
                                    type: "button",
                                    class: "btn sm ghost",
                                    onClick: _cache[126] || (_cache[126] = (...args) => (_ctx.addReorderKey && _ctx.addReorderKey(...args)))
                                  }, "＋ " + _toDisplayString(_ctx.t('Add a sort key')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                              _createElementVNode("button", {
                                type: "button",
                                class: "btn sm",
                                disabled: !_ctx.reorder.keys.some(k=>k.field),
                                onClick: _cache[127] || (_cache[127] = (...args) => (_ctx.applyReorderSort && _ctx.applyReorderSort(...args)))
                              }, "↕ " + _toDisplayString(_ctx.t('Sort now')), 9 /* TEXT, PROPS */, _hoisted_516)
                            ])
                          ]))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("div", _hoisted_517, _toDisplayString(_ctx.tn('Order preview ({n} records) — drag to fine-tune', _ctx.reorder.list.length, 'Order preview ({n} record) — drag to fine-tune')), 1 /* TEXT */),
                      _createElementVNode("div", _hoisted_518, [
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.reorder.list, (r, i) => {
                          return (_openBlock(), _createElementBlock("div", {
                            key: r.id,
                            class: _normalizeClass(["reorder-row", {dragover: _ctx.reorder.over===i, dragging: _ctx.reorder.from===i}]),
                            onDragover: _withModifiers($event => (_ctx.rDragOver(i)), ["prevent"]),
                            onDrop: _withModifiers($event => (_ctx.rDrop(i)), ["prevent"]),
                            onDragleave: $event => (_ctx.rDragLeave(i))
                          }, [
                            _createElementVNode("span", {
                              class: "drag-handle",
                              draggable: "true",
                              onDragstart: $event => (_ctx.rDragStart(i, $event)),
                              onDragend: _cache[128] || (_cache[128] = (...args) => (_ctx.rDragEnd && _ctx.rDragEnd(...args))),
                              title: _ctx.t('Drag to reorder')
                            }, "⠿", 40 /* PROPS, NEED_HYDRATION */, _hoisted_520),
                            _createElementVNode("span", _hoisted_521, _toDisplayString(i + 1), 1 /* TEXT */),
                            _createElementVNode("span", _hoisted_522, [
                              _createElementVNode("span", _hoisted_523, _toDisplayString(_ctx.reorderTitle(r)), 1 /* TEXT */),
                              (_ctx.reorderRowSummary(r))
                                ? (_openBlock(), _createElementBlock("span", _hoisted_524, _toDisplayString(_ctx.reorderRowSummary(r)), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true)
                            ]),
                            _createElementVNode("button", {
                              type: "button",
                              class: "icon-btn row-step",
                              disabled: i===0,
                              "aria-label": _ctx.t('Move up'),
                              title: _ctx.t('Move up'),
                              onClick: $event => (_ctx.stepRow('record', i, -1, $event))
                            }, "▲", 8 /* PROPS */, _hoisted_525),
                            _createElementVNode("button", {
                              type: "button",
                              class: "icon-btn row-step",
                              disabled: i===_ctx.reorder.list.length-1,
                              "aria-label": _ctx.t('Move down'),
                              title: _ctx.t('Move down'),
                              onClick: $event => (_ctx.stepRow('record', i, 1, $event))
                            }, "▼", 8 /* PROPS */, _hoisted_526)
                          ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_519))
                        }), 128 /* KEYED_FRAGMENT */))
                      ])
                    ]),
                    _createElementVNode("div", _hoisted_527, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        onClick: _cache[129] || (_cache[129] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn primary",
                        disabled: _ctx.reorder.busy,
                        onClick: _cache[130] || (_cache[130] = (...args) => (_ctx.saveReorder && _ctx.saveReorder(...args)))
                      }, _toDisplayString(_ctx.t('Save order')), 9 /* TEXT, PROPS */, _hoisted_528)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" A category: name, icon, note, secret (owner, 2026-11-07) "),
            (_ctx.modal && _ctx.modal.type==='catEdit')
              ? (_openBlock(), _createElementBlock("div", _hoisted_529, [
                  _createElementVNode("div", _hoisted_530, [
                    _createElementVNode("div", _hoisted_531, [
                      _createElementVNode("h3", null, "📂 " + _toDisplayString(_ctx.catForm.from ? _ctx.t('Edit category') : _ctx.t('New category')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[131] || (_cache[131] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_532, [
                      _createElementVNode("div", _hoisted_533, [
                        _createElementVNode("div", _hoisted_534, [
                          _createElementVNode("label", null, "🏷️ " + _toDisplayString(_ctx.t('Category name')), 1 /* TEXT */),
                          _withDirectives(_createElementVNode("input", {
                            "onUpdate:modelValue": _cache[132] || (_cache[132] = $event => ((_ctx.catForm.name) = $event)),
                            maxlength: "60",
                            onKeyup: _cache[133] || (_cache[133] = _withKeys((...args) => (_ctx.saveCategoryEdit && _ctx.saveCategoryEdit(...args)), ["enter"]))
                          }, null, 544 /* NEED_HYDRATION, NEED_PATCH */), [
                            [_vModelText, _ctx.catForm.name]
                          ])
                        ]),
                        _createElementVNode("div", _hoisted_535, [
                          _createElementVNode("label", null, "😀 " + _toDisplayString(_ctx.t('Icon')), 1 /* TEXT */),
                          _createElementVNode("div", _hoisted_536, [
                            _createElementVNode("button", {
                              type: "button",
                              class: _normalizeClass(["iconpick-cur", {open: _ctx.iconPickerOpen && _ctx.iconTarget==='catForm'}]),
                              onClick: _cache[134] || (_cache[134] = _withModifiers($event => (_ctx.openIconPicker('catForm')), ["stop"])),
                              title: _ctx.t('Click to choose an icon')
                            }, _toDisplayString(_ctx.catForm.icon || '📂'), 11 /* TEXT, CLASS, PROPS */, _hoisted_537),
                            _withDirectives(_createElementVNode("input", {
                              "onUpdate:modelValue": _cache[135] || (_cache[135] = $event => ((_ctx.catForm.icon) = $event)),
                              maxlength: "16",
                              placeholder: _ctx.t('Emoji')
                            }, null, 8 /* PROPS */, _hoisted_538), [
                              [_vModelText, _ctx.catForm.icon]
                            ])
                          ])
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_539, [
                        _createElementVNode("label", null, "📝 " + _toDisplayString(_ctx.t('Remarks')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("textarea", {
                          "onUpdate:modelValue": _cache[136] || (_cache[136] = $event => ((_ctx.catForm.note) = $event)),
                          maxlength: "1000",
                          placeholder: _ctx.t('What this category is for (shown on the home screen and when pointing at its heading)')
                        }, null, 8 /* PROPS */, _hoisted_540), [
                          [_vModelText, _ctx.catForm.note]
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_541, [
                        _createElementVNode("label", _hoisted_542, [
                          _withDirectives(_createElementVNode("input", {
                            type: "checkbox",
                            "onUpdate:modelValue": _cache[137] || (_cache[137] = $event => ((_ctx.catForm.secret) = $event)),
                            style: {"width":"18px","height":"18px"}
                          }, null, 512 /* NEED_PATCH */), [
                            [_vModelCheckbox, _ctx.catForm.secret]
                          ]),
                          _createElementVNode("span", null, "🕶️ " + _toDisplayString(_ctx.t('Make this category secret')), 1 /* TEXT */)
                        ]),
                        _createElementVNode("div", _hoisted_543, _toDisplayString(_ctx.t('When on, this category and its collections are hidden from the list. Use the “Secret toggle” button and enter its 6-digit key to show them for that session. The same key as a secret collection shows both.')), 1 /* TEXT */),
                        (_ctx.catForm.secret)
                          ? (_openBlock(), _createElementBlock("div", _hoisted_544, [
                              _createElementVNode("label", null, "🔢 " + _toDisplayString(_ctx.t('6-digit secret key')), 1 /* TEXT */),
                              _withDirectives(_createElementVNode("input", {
                                "onUpdate:modelValue": _cache[138] || (_cache[138] = $event => ((_ctx.catForm.pin) = $event)),
                                inputmode: "numeric",
                                autocomplete: "off",
                                autocorrect: "off",
                                spellcheck: "false",
                                "data-1p-ignore": "",
                                "data-lpignore": "true",
                                maxlength: "6",
                                onInput: _cache[139] || (_cache[139] = $event => (_ctx.catForm.pin = (_ctx.catForm.pin || '').replace(/\\D/g, '').slice(0, 6))),
                                placeholder: _ctx.catForm.hadSecret ? _ctx.t('Enter a new 6-digit key (leave blank to keep the current one)') : _ctx.t('Set a 6-digit key (numbers only)')
                              }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_545), [
                                [_vModelText, _ctx.catForm.pin]
                              ])
                            ]))
                          : _createCommentVNode("v-if", true)
                      ]),
                      (_ctx.catForm.err)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_546, _toDisplayString(_ctx.catForm.err), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_547, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        onClick: _cache[140] || (_cache[140] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn primary",
                        disabled: _ctx.catForm.busy,
                        onClick: _cache[141] || (_cache[141] = (...args) => (_ctx.saveCategoryEdit && _ctx.saveCategoryEdit(...args)))
                      }, _toDisplayString(_ctx.t('Save')), 9 /* TEXT, PROPS */, _hoisted_548)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" The category of a collection in the list (owner, 2026-11-07) "),
            (_ctx.modal && _ctx.modal.type==='category')
              ? (_openBlock(), _createElementBlock("div", {
                  key: 11,
                  class: "modal-mask",
                  onClick: _cache[148] || (_cache[148] = _withModifiers($event => (_ctx.modal=null), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_549, [
                    _createElementVNode("div", _hoisted_550, [
                      _createElementVNode("h3", null, "📂 " + _toDisplayString(_ctx.t('Category')) + " — " + _toDisplayString(_ctx.modal.name), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[142] || (_cache[142] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_551, [
                      _createElementVNode("div", _hoisted_552, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Category name')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          "onUpdate:modelValue": _cache[143] || (_cache[143] = $event => ((_ctx.modal.cat) = $event)),
                          list: "rb-cat-names",
                          maxlength: "60",
                          placeholder: _ctx.t('Uncategorized'),
                          onKeyup: _cache[144] || (_cache[144] = _withKeys((...args) => (_ctx.saveCategoryModal && _ctx.saveCategoryModal(...args)), ["enter"])),
                          autofocus: ""
                        }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_553), [
                          [_vModelText, _ctx.modal.cat]
                        ]),
                        _createElementVNode("div", _hoisted_554, _toDisplayString(_ctx.t('Choose a category below or type a new name. Leave it blank for Uncategorized.')), 1 /* TEXT */)
                      ]),
                      _createElementVNode("div", _hoisted_555, [
                        _createElementVNode("button", {
                          type: "button",
                          class: _normalizeClass(["btn sm", {primary: !_ctx.modal.cat}]),
                          onClick: _cache[145] || (_cache[145] = $event => (_ctx.modal.cat = ''))
                        }, "📥 " + _toDisplayString(_ctx.t('Uncategorized')), 3 /* TEXT, CLASS */),
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.categoryNames, (n) => {
                          return (_openBlock(), _createElementBlock("button", {
                            key: n,
                            type: "button",
                            class: _normalizeClass(["btn sm", {primary: _ctx.modal.cat === n}]),
                            onClick: $event => (_ctx.modal.cat = n)
                          }, "📂 " + _toDisplayString(n), 11 /* TEXT, CLASS, PROPS */, _hoisted_556))
                        }), 128 /* KEYED_FRAGMENT */))
                      ])
                    ]),
                    _createElementVNode("div", _hoisted_557, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        onClick: _cache[146] || (_cache[146] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn primary",
                        onClick: _cache[147] || (_cache[147] = (...args) => (_ctx.saveCategoryModal && _ctx.saveCategoryModal(...args)))
                      }, _toDisplayString(_ctx.t('Save')), 1 /* TEXT */)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Collection settings "),
            (_ctx.modal && _ctx.modal.type==='collSettings')
              ? (_openBlock(), _createElementBlock("div", _hoisted_558, [
                  _createElementVNode("div", _hoisted_559, [
                    _createElementVNode("div", _hoisted_560, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('⚙️ Collection settings')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[149] || (_cache[149] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_561, [
                      (!_ctx.isOwner)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_562, _toDisplayString(_ctx.shareAccessNote), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.collTabs.length > 1)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_563, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.collTabs, (s) => {
                              return (_openBlock(), _createElementBlock("button", {
                                key: s.id,
                                type: "button",
                                class: _normalizeClass(["set-tab", {active: _ctx.collTab === s.id}]),
                                role: "tab",
                                "aria-selected": _ctx.collTab === s.id ? 'true' : 'false',
                                title: _ctx.t(s.label),
                                onClick: $event => (_ctx.collTab = s.id)
                              }, [
                                _createElementVNode("span", _hoisted_565, _toDisplayString(s.icon), 1 /* TEXT */),
                                _createTextVNode(_toDisplayString(_ctx.t(s.label)), 1 /* TEXT */)
                              ], 10 /* CLASS, PROPS */, _hoisted_564))
                            }), 128 /* KEYED_FRAGMENT */))
                          ]))
                        : _createCommentVNode("v-if", true),
                      (_ctx.canSettings)
                        ? _withDirectives((_openBlock(), _createElementBlock("section", _hoisted_566, [
                            _createElementVNode("div", _hoisted_567, [
                              _createElementVNode("label", null, "🏷️ " + _toDisplayString(_ctx.t('Name')), 1 /* TEXT */),
                              _withDirectives(_createElementVNode("input", {
                                "onUpdate:modelValue": _cache[150] || (_cache[150] = $event => ((_ctx.collForm.name) = $event))
                              }, null, 512 /* NEED_PATCH */), [
                                [_vModelText, _ctx.collForm.name]
                              ])
                            ]),
                            _createElementVNode("div", _hoisted_568, [
                              _createElementVNode("label", null, "📂 " + _toDisplayString(_ctx.t('Category')), 1 /* TEXT */),
                              _withDirectives(_createElementVNode("input", {
                                "onUpdate:modelValue": _cache[151] || (_cache[151] = $event => ((_ctx.collCat) = $event)),
                                list: "rb-cat-names",
                                maxlength: "60",
                                placeholder: _ctx.t('Uncategorized')
                              }, null, 8 /* PROPS */, _hoisted_569), [
                                [_vModelText, _ctx.collCat]
                              ]),
                              _createElementVNode("div", _hoisted_570, [
                                _createElementVNode("button", {
                                  type: "button",
                                  class: _normalizeClass(["btn sm", {primary: !_ctx.collCat}]),
                                  onClick: _cache[152] || (_cache[152] = $event => (_ctx.collCat = ''))
                                }, "📥 " + _toDisplayString(_ctx.t('Uncategorized')), 3 /* TEXT, CLASS */),
                                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.categoryNames, (n) => {
                                  return (_openBlock(), _createElementBlock("button", {
                                    key: n,
                                    type: "button",
                                    class: _normalizeClass(["btn sm", {primary: _ctx.collCat === n}]),
                                    onClick: $event => (_ctx.collCat = n)
                                  }, "📂 " + _toDisplayString(n), 11 /* TEXT, CLASS, PROPS */, _hoisted_571))
                                }), 128 /* KEYED_FRAGMENT */))
                              ]),
                              _createElementVNode("div", _hoisted_572, _toDisplayString(_ctx.t('Choose a category above or type a new name. Leave it blank for Uncategorized. The list on the left shows the collections by category.')), 1 /* TEXT */)
                            ]),
                            _createElementVNode("div", _hoisted_573, [
                              _createElementVNode("label", null, "📝 " + _toDisplayString(_ctx.t('Description')), 1 /* TEXT */),
                              _withDirectives(_createElementVNode("textarea", {
                                "onUpdate:modelValue": _cache[153] || (_cache[153] = $event => ((_ctx.collForm.description) = $event)),
                                placeholder: _ctx.t('Description of this collection (shown on the home screen card)')
                              }, null, 8 /* PROPS */, _hoisted_574), [
                                [_vModelText, _ctx.collForm.description]
                              ])
                            ]),
                            _createElementVNode("div", _hoisted_575, [
                              _createElementVNode("div", _hoisted_576, [
                                _createElementVNode("label", null, "🎨 " + _toDisplayString(_ctx.t('Color')), 1 /* TEXT */),
                                _withDirectives(_createElementVNode("input", {
                                  type: "color",
                                  "onUpdate:modelValue": _cache[154] || (_cache[154] = $event => ((_ctx.collForm.color) = $event)),
                                  style: {"height":"44px","padding":"4px","width":"100%"}
                                }, null, 512 /* NEED_PATCH */), [
                                  [_vModelText, _ctx.collForm.color]
                                ])
                              ]),
                              _createElementVNode("div", _hoisted_577, [
                                _createElementVNode("label", null, "😀 " + _toDisplayString(_ctx.t('Icon')), 1 /* TEXT */),
                                _createElementVNode("div", _hoisted_578, [
                                  _createElementVNode("button", {
                                    type: "button",
                                    class: _normalizeClass(["iconpick-cur", {open: _ctx.iconPickerOpen && _ctx.iconTarget==='collForm'}]),
                                    onClick: _cache[155] || (_cache[155] = _withModifiers($event => (_ctx.openIconPicker('collForm')), ["stop"])),
                                    title: _ctx.t('Click to choose an icon')
                                  }, _toDisplayString(_ctx.collForm.icon || '🗂️'), 11 /* TEXT, CLASS, PROPS */, _hoisted_579),
                                  _withDirectives(_createElementVNode("input", {
                                    "onUpdate:modelValue": _cache[156] || (_cache[156] = $event => ((_ctx.collForm.icon) = $event)),
                                    maxlength: "16",
                                    placeholder: _ctx.t('Emoji')
                                  }, null, 8 /* PROPS */, _hoisted_580), [
                                    [_vModelText, _ctx.collForm.icon]
                                  ])
                                ])
                              ])
                            ]),
                            _createElementVNode("div", _hoisted_581, [
                              _createElementVNode("label", null, "📁 " + _toDisplayString(_ctx.t('Attachment folder (this collection)')), 1 /* TEXT */),
                              _createElementVNode("div", _hoisted_582, [
                                _withDirectives(_createElementVNode("input", {
                                  "onUpdate:modelValue": _cache[157] || (_cache[157] = $event => ((_ctx.collForm.files_folder) = $event)),
                                  placeholder: _ctx.t('e.g. RegiBase/Cards'),
                                  spellcheck: "false",
                                  autocorrect: "off",
                                  autocapitalize: "off",
                                  style: {"flex":"1","min-width":"0"}
                                }, null, 8 /* PROPS */, _hoisted_583), [
                                  [_vModelText, _ctx.collForm.files_folder]
                                ]),
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm",
                                  onClick: _cache[158] || (_cache[158] = $event => (_ctx.openFolderPicker()))
                                }, "📁 " + _toDisplayString(_ctx.t('Browse…')), 1 /* TEXT */)
                              ]),
                              _createElementVNode("div", _hoisted_584, _toDisplayString(_ctx.t('Folder (under Files) where this collection’s images and files are saved. Type a path or use Browse. Default: RegiBase/collection name. If left blank, editing a record warns you to set it.')), 1 /* TEXT */)
                            ]),
                            _createElementVNode("div", _hoisted_585, [
                              _createElementVNode("label", null, "🌐 " + _toDisplayString(_ctx.t('Map service (this collection)')), 1 /* TEXT */),
                              _withDirectives(_createElementVNode("select", {
                                "onUpdate:modelValue": _cache[159] || (_cache[159] = $event => ((_ctx.collForm.map_provider) = $event))
                              }, [
                                _createElementVNode("option", _hoisted_586, _toDisplayString(_ctx.t('Default (Google Maps)')), 1 /* TEXT */),
                                _createElementVNode("option", _hoisted_587, _toDisplayString(_ctx.t('Google Maps')), 1 /* TEXT */),
                                _createElementVNode("option", _hoisted_588, _toDisplayString(_ctx.t('Yahoo! Maps (Japan)')), 1 /* TEXT */),
                                _createElementVNode("option", _hoisted_589, _toDisplayString(_ctx.t('OpenStreetMap')), 1 /* TEXT */),
                                _createElementVNode("option", _hoisted_590, _toDisplayString(_ctx.t('Apple Maps')), 1 /* TEXT */),
                                _createElementVNode("option", _hoisted_591, _toDisplayString(_ctx.t('Bing Maps')), 1 /* TEXT */)
                              ], 512 /* NEED_PATCH */), [
                                [_vModelSelect, _ctx.collForm.map_provider]
                              ])
                            ])
                          ], 512 /* NEED_PATCH */)), [
                            [_vShow, _ctx.collTab === 'basic']
                          ])
                        : _createCommentVNode("v-if", true),
                      (_ctx.isOwner)
                        ? _withDirectives((_openBlock(), _createElementBlock("section", _hoisted_592, [
                            (_ctx.isOwner)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_593, [
                                  _createElementVNode("label", _hoisted_594, [
                                    _withDirectives(_createElementVNode("input", {
                                      type: "checkbox",
                                      "onUpdate:modelValue": _cache[160] || (_cache[160] = $event => ((_ctx.collForm.locked) = $event)),
                                      style: {"width":"18px","height":"18px"}
                                    }, null, 512 /* NEED_PATCH */), [
                                      [_vModelCheckbox, _ctx.collForm.locked]
                                    ]),
                                    _createElementVNode("span", null, "🔒 " + _toDisplayString(_ctx.t('Edit lock (view only)')), 1 /* TEXT */)
                                  ]),
                                  _createElementVNode("div", _hoisted_595, _toDisplayString(_ctx.t('When on, this collection is view-only: records and fields cannot be added, edited or deleted. A 🔒 mark appears in the collection list. Turn it off here to edit again.')), 1 /* TEXT */)
                                ]))
                              : _createCommentVNode("v-if", true),
                            (_ctx.isOwner)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_596, [
                                  _createElementVNode("label", _hoisted_597, [
                                    _withDirectives(_createElementVNode("input", {
                                      type: "checkbox",
                                      "onUpdate:modelValue": _cache[161] || (_cache[161] = $event => ((_ctx.collForm.secret) = $event)),
                                      style: {"width":"18px","height":"18px"}
                                    }, null, 512 /* NEED_PATCH */), [
                                      [_vModelCheckbox, _ctx.collForm.secret]
                                    ]),
                                    _createElementVNode("span", null, "🕶️ " + _toDisplayString(_ctx.t('Make this collection secret')), 1 /* TEXT */)
                                  ]),
                                  _createElementVNode("div", _hoisted_598, _toDisplayString(_ctx.t('When on, this collection is hidden from the list. Use the “Secret toggle” button under “＋ New collection”, enter its 6-digit key, and it appears again for that session only.')), 1 /* TEXT */),
                                  (_ctx.collForm.secret)
                                    ? (_openBlock(), _createElementBlock("div", _hoisted_599, [
                                        _createElementVNode("label", null, "🔢 " + _toDisplayString(_ctx.t('6-digit secret key')), 1 /* TEXT */),
                                        _withDirectives(_createElementVNode("input", {
                                          "onUpdate:modelValue": _cache[162] || (_cache[162] = $event => ((_ctx.collForm.secret_pin) = $event)),
                                          inputmode: "numeric",
                                          autocomplete: "off",
                                          autocorrect: "off",
                                          spellcheck: "false",
                                          "data-1p-ignore": "",
                                          "data-lpignore": "true",
                                          maxlength: "6",
                                          onInput: _cache[163] || (_cache[163] = $event => (_ctx.collForm.secret_pin = (_ctx.collForm.secret_pin || '').replace(/\\D/g, '').slice(0, 6))),
                                          placeholder: _ctx.current.secret ? _ctx.t('Enter a new 6-digit key (leave blank to keep the current one)') : _ctx.t('Set a 6-digit key (numbers only)')
                                        }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_600), [
                                          [_vModelText, _ctx.collForm.secret_pin]
                                        ])
                                      ]))
                                    : _createCommentVNode("v-if", true)
                                ]))
                              : _createCommentVNode("v-if", true)
                          ], 512 /* NEED_PATCH */)), [
                            [_vShow, _ctx.collTab === 'protect']
                          ])
                        : _createCommentVNode("v-if", true),
                      (_ctx.isOwner)
                        ? _withDirectives((_openBlock(), _createElementBlock("section", _hoisted_601, [
                            _createElementVNode("div", _hoisted_602, _toDisplayString(_ctx.t('Share this collection with other users, or review and change existing shares.')), 1 /* TEXT */),
                            _createElementVNode("div", _hoisted_603, [
                              (_ctx.sharePanel.shares.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_604, [
                                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.sharePanel.shares, (s) => {
                                      return (_openBlock(), _createElementBlock("div", {
                                        key: (s.recipient_type||'user') + ':' + s.recipient_uid,
                                        class: "share-row"
                                      }, [
                                        _createElementVNode("span", _hoisted_605, _toDisplayString(s.recipient_type === 'group' ? '👥' : '👤') + " " + _toDisplayString(s.recipient_name || s.recipient_uid), 1 /* TEXT */),
                                        _createElementVNode("select", {
                                          class: "share-perm",
                                          value: s.perm,
                                          onChange: $event => (_ctx.changeSharePerm(s, $event.target.value))
                                        }, [
                                          _createElementVNode("option", _hoisted_607, _toDisplayString(_ctx.t('View')), 1 /* TEXT */),
                                          _createElementVNode("option", _hoisted_608, _toDisplayString(_ctx.t('Edit')), 1 /* TEXT */),
                                          _createElementVNode("option", _hoisted_609, _toDisplayString(_ctx.t('Delete')), 1 /* TEXT */)
                                        ], 40 /* PROPS, NEED_HYDRATION */, _hoisted_606),
                                        (s.has_password)
                                          ? (_openBlock(), _createElementBlock("span", {
                                              key: 0,
                                              class: "share-flag",
                                              title: _ctx.t('Password protected')
                                            }, "🔑", 8 /* PROPS */, _hoisted_610))
                                          : _createCommentVNode("v-if", true),
                                        (s.shares_secrets)
                                          ? (_openBlock(), _createElementBlock("span", {
                                              key: 1,
                                              class: "share-flag",
                                              title: _ctx.t('Secret fields shared')
                                            }, "🔓", 8 /* PROPS */, _hoisted_611))
                                          : _createCommentVNode("v-if", true),
                                        _createElementVNode("input", {
                                          type: "date",
                                          class: "share-exp",
                                          value: s.expires_at || '',
                                          onChange: $event => (_ctx.changeShareExpiry(s, $event.target.value)),
                                          title: _ctx.t('Last day of the share (blank = no end)')
                                        }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_612),
                                        (s.expired)
                                          ? (_openBlock(), _createElementBlock("span", {
                                              key: 2,
                                              class: "share-flag",
                                              style: {"color":"var(--danger)"},
                                              title: _ctx.t('This share has ended; its key has been erased.')
                                            }, "⏰ " + _toDisplayString(_ctx.t('Ended')), 9 /* TEXT, PROPS */, _hoisted_613))
                                          : _createCommentVNode("v-if", true),
                                        (s.paused)
                                          ? (_openBlock(), _createElementBlock("span", {
                                              key: 3,
                                              class: "share-flag",
                                              style: {"color":"var(--danger)"},
                                              title: _ctx.t('The sharing settings of the administrator no longer allow this share. It works again when they allow it.')
                                            }, "⏸ " + _toDisplayString(_ctx.t('Paused')), 9 /* TEXT, PROPS */, _hoisted_614))
                                          : _createCommentVNode("v-if", true),
                                        _createElementVNode("button", {
                                          type: "button",
                                          class: "icon-btn",
                                          onClick: $event => (_ctx.renewSharePassword(s)),
                                          title: _ctx.t('Make a new share password')
                                        }, "🔄", 8 /* PROPS */, _hoisted_615),
                                        _createElementVNode("button", {
                                          type: "button",
                                          class: "icon-btn",
                                          onClick: $event => (_ctx.removeShare(s)),
                                          title: _ctx.t('Remove share')
                                        }, "🗑", 8 /* PROPS */, _hoisted_616)
                                      ]))
                                    }), 128 /* KEYED_FRAGMENT */))
                                  ]))
                                : _createCommentVNode("v-if", true),
                              _createElementVNode("div", _hoisted_617, [
                                _createElementVNode("div", _hoisted_618, [
                                  (!_ctx.sharePanel.recipient)
                                    ? (_openBlock(), _createElementBlock("div", _hoisted_619, [
                                        _withDirectives(_createElementVNode("input", {
                                          "onUpdate:modelValue": _cache[164] || (_cache[164] = $event => ((_ctx.sharePanel.q) = $event)),
                                          onInput: _cache[165] || (_cache[165] = (...args) => (_ctx.searchShareUsers && _ctx.searchShareUsers(...args))),
                                          placeholder: _ctx.t('Search users or groups to share with…'),
                                          autocomplete: "off"
                                        }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_620), [
                                          [_vModelText, _ctx.sharePanel.q]
                                        ]),
                                        (_ctx.sharePanel.q.trim() && _ctx.sharePanel.searched === _ctx.sharePanel.q.trim() && !_ctx.sharePanel.searching && !_ctx.sharePanel.results.length)
                                          ? (_openBlock(), _createElementBlock("div", _hoisted_621, _toDisplayString(_ctx.t('No one found. If the administrator lets people be found only by their full user name, type the whole name.')), 1 /* TEXT */))
                                          : _createCommentVNode("v-if", true),
                                        (_ctx.sharePanel.results.length)
                                          ? (_openBlock(), _createElementBlock("div", _hoisted_622, [
                                              (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.sharePanel.results, (u) => {
                                                return (_openBlock(), _createElementBlock("button", {
                                                  type: "button",
                                                  key: (u.type||'user') + ':' + u.uid,
                                                  class: "share-result",
                                                  onClick: $event => (_ctx.pickShareUser(u))
                                                }, [
                                                  _createTextVNode(_toDisplayString(u.type === 'group' ? '👥' : '👤') + " " + _toDisplayString(u.name) + " ", 1 /* TEXT */),
                                                  _createElementVNode("span", _hoisted_624, "(" + _toDisplayString(u.uid) + ")", 1 /* TEXT */)
                                                ], 8 /* PROPS */, _hoisted_623))
                                              }), 128 /* KEYED_FRAGMENT */))
                                            ]))
                                          : _createCommentVNode("v-if", true)
                                      ]))
                                    : (_openBlock(), _createElementBlock("div", _hoisted_625, [
                                        _createElementVNode("span", _hoisted_626, [
                                          _createTextVNode(_toDisplayString(_ctx.sharePanel.recipientType === 'group' ? '👥' : '👤') + " " + _toDisplayString(_ctx.sharePanel.recipientName) + " ", 1 /* TEXT */),
                                          _createElementVNode("span", _hoisted_627, "(" + _toDisplayString(_ctx.sharePanel.recipient) + ")", 1 /* TEXT */)
                                        ]),
                                        _createElementVNode("button", {
                                          type: "button",
                                          class: "icon-btn",
                                          onClick: _cache[166] || (_cache[166] = (...args) => (_ctx.clearShareRecipient && _ctx.clearShareRecipient(...args)))
                                        }, "✕")
                                      ])),
                                  _createElementVNode("div", {
                                    class: _normalizeClass(["perm-wrap", {open: _ctx.permOpen}]),
                                    title: _ctx.t('Permission'),
                                    onClick: _cache[168] || (_cache[168] = _withModifiers($event => (_ctx.permOpen = !_ctx.permOpen), ["stop"]))
                                  }, [
                                    _createElementVNode("span", _hoisted_629, _toDisplayString(_ctx.permLabel), 1 /* TEXT */),
                                    _hoisted_630,
                                    (_ctx.permOpen)
                                      ? (_openBlock(), _createElementBlock("div", {
                                          key: 0,
                                          class: "perm-menu",
                                          onClick: _cache[167] || (_cache[167] = _withModifiers(() => {}, ["stop"]))
                                        }, [
                                          (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.permOptions, (o) => {
                                            return (_openBlock(), _createElementBlock("button", {
                                              type: "button",
                                              key: o.v,
                                              class: _normalizeClass(["perm-opt", {sel: _ctx.sharePanel.perm === o.v}]),
                                              onClick: $event => {_ctx.sharePanel.perm = o.v; _ctx.permOpen = false}
                                            }, _toDisplayString(o.label), 11 /* TEXT, CLASS, PROPS */, _hoisted_631))
                                          }), 128 /* KEYED_FRAGMENT */))
                                        ]))
                                      : _createCommentVNode("v-if", true)
                                  ], 10 /* CLASS, PROPS */, _hoisted_628),
                                  (_ctx.permOpen)
                                    ? (_openBlock(), _createElementBlock("div", {
                                        key: 2,
                                        class: "perm-backdrop",
                                        onClick: _cache[169] || (_cache[169] = $event => (_ctx.permOpen = false))
                                      }))
                                    : _createCommentVNode("v-if", true)
                                ]),
                                _createElementVNode("div", _hoisted_632, [
                                  _createElementVNode("div", _hoisted_633, [
                                    _createElementVNode("span", _hoisted_634, _toDisplayString(_ctx.t('Share password')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_635, [
                                      _withDirectives(_createElementVNode("input", {
                                        "onUpdate:modelValue": _cache[170] || (_cache[170] = $event => ((_ctx.sharePanel.password) = $event)),
                                        type: "text",
                                        placeholder: _ctx.t('Blank = no password'),
                                        autocomplete: "off",
                                        "data-1p-ignore": "",
                                        "data-lpignore": "true"
                                      }, null, 8 /* PROPS */, _hoisted_636), [
                                        [_vModelText, _ctx.sharePanel.password]
                                      ]),
                                      _createElementVNode("button", {
                                        type: "button",
                                        class: "icon-btn",
                                        onClick: _cache[171] || (_cache[171] = _withModifiers($event => (_ctx.openPwGen('share')), ["stop"])),
                                        title: _ctx.t('Generate a password')
                                      }, "🎲", 8 /* PROPS */, _hoisted_637)
                                    ])
                                  ]),
                                  _createElementVNode("div", _hoisted_638, [
                                    _createElementVNode("span", _hoisted_639, _toDisplayString(_ctx.t('Last day of the share')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_640, [
                                      _withDirectives(_createElementVNode("input", {
                                        "onUpdate:modelValue": _cache[172] || (_cache[172] = $event => ((_ctx.sharePanel.expires) = $event)),
                                        type: "date",
                                        title: _ctx.t('Last day of the share (blank = no end)')
                                      }, null, 8 /* PROPS */, _hoisted_641), [
                                        [_vModelText, _ctx.sharePanel.expires]
                                      ])
                                    ])
                                  ]),
                                  (_ctx.collectionHasSecret && _ctx.enc.enabled)
                                    ? (_openBlock(), _createElementBlock("div", _hoisted_642, [
                                        _createElementVNode("label", _hoisted_643, [
                                          _withDirectives(_createElementVNode("input", {
                                            type: "checkbox",
                                            "onUpdate:modelValue": _cache[173] || (_cache[173] = $event => ((_ctx.sharePanel.shareSecrets) = $event))
                                          }, null, 512 /* NEED_PATCH */), [
                                            [_vModelCheckbox, _ctx.sharePanel.shareSecrets]
                                          ]),
                                          _createTextVNode(" " + _toDisplayString(_ctx.t('Show secret fields to the recipient')), 1 /* TEXT */)
                                        ]),
                                        _createElementVNode("div", _hoisted_644, _toDisplayString(_ctx.t('A key of this collection’s own is made and protected with the share password. Your master key is never handed over.')), 1 /* TEXT */)
                                      ]))
                                    : _createCommentVNode("v-if", true)
                                ]),
                                (_ctx.sharePanel.notice)
                                  ? (_openBlock(), _createElementBlock("div", _hoisted_645, _toDisplayString(_ctx.sharePanel.notice), 1 /* TEXT */))
                                  : _createCommentVNode("v-if", true),
                                (_ctx.sharePanel.err)
                                  ? (_openBlock(), _createElementBlock("div", _hoisted_646, _toDisplayString(_ctx.sharePanel.err), 1 /* TEXT */))
                                  : _createCommentVNode("v-if", true),
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm primary",
                                  disabled: !_ctx.sharePanel.recipient || _ctx.sharePanel.busy,
                                  onClick: _cache[174] || (_cache[174] = (...args) => (_ctx.addShare && _ctx.addShare(...args)))
                                }, _toDisplayString(_ctx.t('Share')), 9 /* TEXT, PROPS */, _hoisted_647)
                              ])
                            ])
                          ], 512 /* NEED_PATCH */)), [
                            [_vShow, _ctx.collTab === 'share']
                          ])
                        : _createCommentVNode("v-if", true),
                      _withDirectives(_createElementVNode("section", null, [
                        (_ctx.isOwner)
                          ? (_openBlock(), _createElementBlock("div", _hoisted_648, [
                              _createElementVNode("label", null, "📄 " + _toDisplayString(_ctx.t('Duplicate / template')), 1 /* TEXT */),
                              _createElementVNode("div", _hoisted_649, [
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm",
                                  onClick: _cache[175] || (_cache[175] = (...args) => (_ctx.openDuplicate && _ctx.openDuplicate(...args)))
                                }, _toDisplayString(_ctx.t('📄 Duplicate collection')), 1 /* TEXT */),
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm",
                                  onClick: _cache[176] || (_cache[176] = (...args) => (_ctx.saveAsTemplate && _ctx.saveAsTemplate(...args)))
                                }, _toDisplayString(_ctx.t('⭐ Save as template')), 1 /* TEXT */)
                              ]),
                              _createElementVNode("div", _hoisted_650, _toDisplayString(_ctx.t('Duplicate copies the fields (optionally the records). Save as template adds it to the New collection picker.')), 1 /* TEXT */)
                            ]))
                          : _createCommentVNode("v-if", true),
                        (_ctx.pwRefreshable)
                          ? (_openBlock(), _createElementBlock("div", _hoisted_651, [
                              _createElementVNode("label", null, "🔄 " + _toDisplayString(_ctx.t('KeePass file')), 1 /* TEXT */),
                              _createElementVNode("div", _hoisted_652, [
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm",
                                  onClick: _cache[177] || (_cache[177] = $event => (_ctx.openPwRefresh('refresh')))
                                }, _toDisplayString(_ctx.t('🔄 Refresh from KeePass file')), 1 /* TEXT */),
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm",
                                  onClick: _cache[178] || (_cache[178] = $event => (_ctx.openPwRefresh('sync')))
                                }, _toDisplayString(_ctx.t('🔁 Sync with KeePass file')), 1 /* TEXT */),
                                (_ctx.kdbxPath)
                                  ? (_openBlock(), _createElementBlock("span", _hoisted_653, "📂 " + _toDisplayString(_ctx.kdbxPath), 1 /* TEXT */))
                                  : _createCommentVNode("v-if", true)
                              ]),
                              _createElementVNode("div", _hoisted_654, _toDisplayString(_ctx.t('Refresh brings the changes made in KeePass into this collection and writes nothing to the KeePass file. Sync goes both ways: the changes made in RegiBase are written to the KeePass file too.')), 1 /* TEXT */)
                            ]))
                          : _createCommentVNode("v-if", true),
                        _createElementVNode("div", _hoisted_655, [
                          _createElementVNode("label", null, "📤 " + _toDisplayString(_ctx.t('Export (all records in this collection)')), 1 /* TEXT */),
                          _createElementVNode("div", _hoisted_656, [
                            _createElementVNode("button", {
                              type: "button",
                              class: "btn sm",
                              onClick: _cache[179] || (_cache[179] = $event => (_ctx.exportCollection('csv')))
                            }, _toDisplayString(_ctx.t('⬇ Export as CSV')), 1 /* TEXT */),
                            _createElementVNode("button", {
                              type: "button",
                              class: "btn sm",
                              onClick: _cache[180] || (_cache[180] = $event => (_ctx.exportCollection('json')))
                            }, _toDisplayString(_ctx.t('⬇ Export as JSON')), 1 /* TEXT */),
                            _createElementVNode("button", {
                              type: "button",
                              class: "btn sm",
                              onClick: _cache[181] || (_cache[181] = (...args) => (_ctx.openPwExport && _ctx.openPwExport(...args)))
                            }, _toDisplayString(_ctx.t('🔑 Export as KeePass (.kdbx)')), 1 /* TEXT */),
                            _createElementVNode("button", {
                              type: "button",
                              class: "btn sm",
                              disabled: _ctx.tablesExportBusy || !_ctx.apps.tables,
                              title: _ctx.apps.tables ? '' : _ctx.t('The Tables app is not enabled'),
                              onClick: _cache[182] || (_cache[182] = (...args) => (_ctx.exportToTables && _ctx.exportToTables(...args)))
                            }, _toDisplayString(_ctx.t('📊 Export to Tables')), 9 /* TEXT, PROPS */, _hoisted_657)
                          ]),
                          _createElementVNode("div", _hoisted_658, _toDisplayString(_ctx.t('JSON includes field definitions and can be re-imported into RegiBase directly.')), 1 /* TEXT */),
                          _createElementVNode("div", _hoisted_659, _toDisplayString(_ctx.t('Export to Tables creates a new table. Secret and attachment fields are skipped.')), 1 /* TEXT */),
                          _createElementVNode("div", _hoisted_660, _toDisplayString(_ctx.t('The KeePass file holds the secret fields too, opened with a master password you choose. It is made in your browser.')), 1 /* TEXT */)
                        ]),
                        _createElementVNode("div", _hoisted_661, [
                          _createElementVNode("label", null, "🕐 " + _toDisplayString(_ctx.t('Snapshots (change history)')), 1 /* TEXT */),
                          _createElementVNode("div", _hoisted_662, [
                            _createElementVNode("button", {
                              type: "button",
                              class: "btn sm",
                              onClick: _cache[183] || (_cache[183] = (...args) => (_ctx.openHistory && _ctx.openHistory(...args)))
                            }, "↶ " + _toDisplayString(_ctx.t('Open snapshots')), 1 /* TEXT */),
                            (_ctx.history.length)
                              ? (_openBlock(), _createElementBlock("span", _hoisted_663, _toDisplayString(_ctx.tn('{n} snapshots', _ctx.history.length, '{n} snapshot')), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true)
                          ]),
                          _createElementVNode("div", _hoisted_664, [
                            _createElementVNode("button", {
                              type: "button",
                              class: "btn sm",
                              onClick: _cache[184] || (_cache[184] = (...args) => (_ctx.openSessVersions && _ctx.openSessVersions(...args)))
                            }, "🗂 " + _toDisplayString(_ctx.t('Open versions')), 1 /* TEXT */),
                            (_ctx.sessVers.list.length)
                              ? (_openBlock(), _createElementBlock("span", _hoisted_665, _toDisplayString(_ctx.tn('{n} versions', _ctx.sessVers.list.length, '{n} version')), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true)
                          ]),
                          _createElementVNode("div", _hoisted_666, _toDisplayString(_ctx.t('Every change and deletion in this collection is kept as a snapshot, with no limit. A version begins when a record is first changed or deleted, and holds everything done until the browser is closed or you sign out. Putting the collection back to before a version clears its snapshots.')), 1 /* TEXT */)
                        ]),
                        _createElementVNode("div", _hoisted_667, [
                          _createElementVNode("label", null, "🎲 " + _toDisplayString(_ctx.t('Password generator defaults')), 1 /* TEXT */),
                          _createElementVNode("div", _hoisted_668, [
                            _createElementVNode("button", {
                              type: "button",
                              class: "btn sm",
                              onClick: _cache[185] || (_cache[185] = $event => (_ctx.openPwGenDefaults()))
                            }, _toDisplayString(_ctx.t('Set default values')), 1 /* TEXT */)
                          ]),
                          _createElementVNode("div", _hoisted_669, _toDisplayString(_ctx.t('The length, character types and options used when you open the 🎲 generator. Applies to every collection.')), 1 /* TEXT */)
                        ])
                      ], 512 /* NEED_PATCH */), [
                        [_vShow, _ctx.collTab === 'data']
                      ])
                    ]),
                    _createElementVNode("div", _hoisted_670, [
                      (_ctx.isOwner)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            class: "btn danger foot-left",
                            onClick: _cache[186] || (_cache[186] = (...args) => (_ctx.deleteCollection && _ctx.deleteCollection(...args)))
                          }, _toDisplayString(_ctx.t('Delete collection')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        onClick: _cache[187] || (_cache[187] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      (_ctx.canSettings)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 1,
                            class: "btn primary",
                            onClick: _cache[188] || (_cache[188] = (...args) => (_ctx.saveCollSettings && _ctx.saveCollSettings(...args)))
                          }, _toDisplayString(_ctx.t('Save')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Dedicated dialog: on title change, ask whether to rename the save folder too.\n       Floats above the collection-settings modal (cropper-mask z-index). "),
            (_ctx.folderAsk.open)
              ? (_openBlock(), _createElementBlock("div", {
                  key: 13,
                  class: "modal-mask cropper-mask",
                  onClick: _cache[192] || (_cache[192] = _withModifiers($event => (!_ctx.folderAsk.busy && _ctx.cancelFolderAsk()), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_671, [
                    _createElementVNode("div", _hoisted_672, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('📁 Rename save folder')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        disabled: _ctx.folderAsk.busy,
                        onClick: _cache[189] || (_cache[189] = (...args) => (_ctx.cancelFolderAsk && _ctx.cancelFolderAsk(...args)))
                      }, "✕", 8 /* PROPS */, _hoisted_673)
                    ]),
                    _createElementVNode("div", _hoisted_674, [
                      _createElementVNode("p", _hoisted_675, _toDisplayString(_ctx.t('Rename the save folder too? Your data is kept.')), 1 /* TEXT */),
                      _createElementVNode("div", _hoisted_676, [
                        _createElementVNode("div", _hoisted_677, _toDisplayString(_ctx.folderAsk.from), 1 /* TEXT */),
                        _hoisted_678,
                        _createElementVNode("div", _hoisted_679, _toDisplayString(_ctx.folderAsk.to), 1 /* TEXT */)
                      ])
                    ]),
                    _createElementVNode("div", _hoisted_680, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        disabled: _ctx.folderAsk.busy,
                        onClick: _cache[190] || (_cache[190] = $event => (_ctx.commitCollSettings(false)))
                      }, _toDisplayString(_ctx.t('Keep the folder name')), 9 /* TEXT, PROPS */, _hoisted_681),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn primary",
                        disabled: _ctx.folderAsk.busy,
                        onClick: _cache[191] || (_cache[191] = $event => (_ctx.commitCollSettings(true)))
                      }, _toDisplayString(_ctx.t('Rename the folder')), 9 /* TEXT, PROPS */, _hoisted_682)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Secret collections: 2FA-style 6-digit key prompt "),
            (_ctx.modal && _ctx.modal.type==='secretReveal')
              ? (_openBlock(), _createElementBlock("div", {
                  key: 14,
                  class: "modal-mask",
                  onClick: _cache[198] || (_cache[198] = _withModifiers($event => (_ctx.modal=null), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_683, [
                    _createElementVNode("div", _hoisted_684, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('🕶️ Secret toggle')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[193] || (_cache[193] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_685, [
                      _createElementVNode("p", _hoisted_686, _toDisplayString(_ctx.t('Enter the 6-digit secret key to show its collections.')), 1 /* TEXT */),
                      _createElementVNode("div", _hoisted_687, [
                        (_openBlock(), _createElementBlock(_Fragment, null, _renderList(6, (n, i) => {
                          return _createElementVNode("input", {
                            key: i,
                            ref_for: true,
                            ref: "cells",
                            class: "secret-cell",
                            type: "password",
                            inputmode: "numeric",
                            autocomplete: "off",
                            autocorrect: "off",
                            spellcheck: "false",
                            "data-1p-ignore": "",
                            "data-lpignore": "true",
                            maxlength: "1",
                            value: _ctx.secretForm.cells[i],
                            onFocus: _cache[194] || (_cache[194] = $event => ($event.target.select())),
                            onInput: $event => (_ctx.onSecretCellInput(i, $event)),
                            onKeydown: $event => (_ctx.onSecretCellKey(i, $event)),
                            onPaste: _cache[195] || (_cache[195] = (...args) => (_ctx.onSecretPaste && _ctx.onSecretPaste(...args)))
                          }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_688)
                        }), 64 /* STABLE_FRAGMENT */))
                      ]),
                      (_ctx.secretForm.err)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_689, _toDisplayString(_ctx.secretForm.err), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_690, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        onClick: _cache[196] || (_cache[196] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn primary",
                        disabled: _ctx.secretForm.busy || _ctx.secretForm.pin.length !== 6,
                        onClick: _cache[197] || (_cache[197] = (...args) => (_ctx.submitSecretReveal && _ctx.submitSecretReveal(...args)))
                      }, _toDisplayString(_ctx.secretForm.busy ? _ctx.t('Checking…') : _ctx.t('Reveal')), 9 /* TEXT, PROPS */, _hoisted_691)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Shared collection unlock (share password) "),
            (_ctx.shareUnlock.open)
              ? (_openBlock(), _createElementBlock("div", {
                  key: 15,
                  class: "modal-mask",
                  onClick: _cache[204] || (_cache[204] = _withModifiers((...args) => (_ctx.cancelShareUnlock && _ctx.cancelShareUnlock(...args)), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_692, [
                    _createElementVNode("div", _hoisted_693, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('🔒 Enter share password')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[199] || (_cache[199] = (...args) => (_ctx.cancelShareUnlock && _ctx.cancelShareUnlock(...args)))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_694, [
                      _createElementVNode("p", _hoisted_695, _toDisplayString(_ctx.t('“{name}” is password-protected.', {name: _ctx.shareUnlock.name})), 1 /* TEXT */),
                      _createElementVNode("div", _hoisted_696, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Share password')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          "onUpdate:modelValue": _cache[200] || (_cache[200] = $event => ((_ctx.shareUnlock.password) = $event)),
                          type: "password",
                          onKeyup: _cache[201] || (_cache[201] = _withKeys((...args) => (_ctx.doShareUnlock && _ctx.doShareUnlock(...args)), ["enter"])),
                          autocomplete: "off",
                          "data-1p-ignore": "",
                          "data-lpignore": "true"
                        }, null, 544 /* NEED_HYDRATION, NEED_PATCH */), [
                          [_vModelText, _ctx.shareUnlock.password]
                        ])
                      ]),
                      (_ctx.shareUnlock.err)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_697, _toDisplayString(_ctx.shareUnlock.err), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_698, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        onClick: _cache[202] || (_cache[202] = (...args) => (_ctx.cancelShareUnlock && _ctx.cancelShareUnlock(...args)))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn primary",
                        disabled: _ctx.shareUnlock.busy,
                        onClick: _cache[203] || (_cache[203] = (...args) => (_ctx.doShareUnlock && _ctx.doShareUnlock(...args)))
                      }, _toDisplayString(_ctx.t('Unlock')), 9 /* TEXT, PROPS */, _hoisted_699)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Passwords in: KeePass (.kdbx) and other password managers. Read in the browser only (js/pwmanager.js). "),
            (_ctx.modal && _ctx.modal.type==='pwimport')
              ? (_openBlock(), _createElementBlock("div", _hoisted_700, [
                  _createElementVNode("div", _hoisted_701, [
                    _createElementVNode("div", _hoisted_702, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('🔑 Import passwords')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[205] || (_cache[205] = (...args) => (_ctx.closePwImport && _ctx.closePwImport(...args)))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_703, [
                      (_ctx.pw.step===1)
                        ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                            _createElementVNode("p", _hoisted_704, _toDisplayString(_ctx.t('Bring in a KeePass file or the export of another password manager. The file is read in your browser: its password and what is inside are never sent to the server, and the passwords are encrypted with your RegiBase key before they are saved.')), 1 /* TEXT */),
                            _createElementVNode("div", _hoisted_705, [
                              _createElementVNode("button", {
                                type: "button",
                                class: "btn sm",
                                disabled: _ctx.pw.busy,
                                onClick: _cache[206] || (_cache[206] = $event => (_ctx.openFilePicker(null, 'pw')))
                              }, _toDisplayString(_ctx.t('📂 Choose from Nextcloud')), 9 /* TEXT, PROPS */, _hoisted_706),
                              _createElementVNode("label", _hoisted_707, [
                                _createElementVNode("input", {
                                  type: "file",
                                  accept: ".kdbx,.csv,.json,.txt",
                                  onChange: _cache[207] || (_cache[207] = (...args) => (_ctx.onPwFile && _ctx.onPwFile(...args)))
                                }, null, 32 /* NEED_HYDRATION */),
                                _createElementVNode("span", _hoisted_708, _toDisplayString(_ctx.t('📄 Choose file')), 1 /* TEXT */),
                                _createElementVNode("span", _hoisted_709, _toDisplayString(_ctx.pw.ncPath ? '📂 ' + _ctx.pw.ncPath : (_ctx.pw.fileName || _ctx.t('No file selected'))), 1 /* TEXT */)
                              ])
                            ]),
                            (_ctx.pw.ncPath && _ctx.pw.isKdbx)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_710, _toDisplayString(_ctx.t('The file stays in your Nextcloud. RegiBase remembers where it is, so the collection can be refreshed from it later.')), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true),
                            _createElementVNode("div", _hoisted_711, _toDisplayString(_ctx.t('KeePass (.kdbx), KeePassXC, Bitwarden, LastPass, 1Password, Dashlane, Proton Pass, Chrome, Edge, Firefox, Passwords (Nextcloud): a .kdbx file, or the CSV / JSON file the program exports.')), 1 /* TEXT */),
                            (_ctx.pw.isKdbx)
                              ? (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                                  _createElementVNode("div", _hoisted_712, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('KeePass master password')), 1 /* TEXT */),
                                    _withDirectives(_createElementVNode("input", {
                                      type: "password",
                                      "onUpdate:modelValue": _cache[208] || (_cache[208] = $event => ((_ctx.pw.password) = $event)),
                                      autocomplete: "off",
                                      onKeydown: _cache[209] || (_cache[209] = _withKeys((...args) => (_ctx.readPw && _ctx.readPw(...args)), ["enter"]))
                                    }, null, 544 /* NEED_HYDRATION, NEED_PATCH */), [
                                      [_vModelText, _ctx.pw.password]
                                    ])
                                  ]),
                                  _createElementVNode("div", _hoisted_713, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('Key file (only if the database has one)')), 1 /* TEXT */),
                                    _createElementVNode("label", _hoisted_714, [
                                      _createElementVNode("input", {
                                        type: "file",
                                        onChange: _cache[210] || (_cache[210] = (...args) => (_ctx.onPwKeyFile && _ctx.onPwKeyFile(...args)))
                                      }, null, 32 /* NEED_HYDRATION */),
                                      _createElementVNode("span", _hoisted_715, _toDisplayString(_ctx.t('📄 Choose file')), 1 /* TEXT */),
                                      _createElementVNode("span", _hoisted_716, _toDisplayString(_ctx.pw.keyFileName || _ctx.t('No file selected')), 1 /* TEXT */)
                                    ])
                                  ])
                                ], 64 /* STABLE_FRAGMENT */))
                              : _createCommentVNode("v-if", true),
                            (_ctx.pw.busy)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_717, _toDisplayString(_ctx.t('Opening the file…')), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true),
                            (_ctx.pw.err)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_718, _toDisplayString(_ctx.pw.err), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true)
                          ], 64 /* STABLE_FRAGMENT */))
                        : (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                            _createElementVNode("div", _hoisted_719, [
                              _createElementVNode("span", _hoisted_720, _toDisplayString(_ctx.t('Detected format:')) + " " + _toDisplayString(_ctx.pw.result.label), 1 /* TEXT */),
                              _createTextVNode(),
                              _createElementVNode("span", _hoisted_721, _toDisplayString(_ctx.tn('{n} entries', _ctx.pw.result.entries.length, '{n} entry')), 1 /* TEXT */),
                              _createTextVNode(),
                              (_ctx.pw.groups)
                                ? (_openBlock(), _createElementBlock("span", _hoisted_722, _toDisplayString(_ctx.tn('{n} groups', _ctx.pw.groups, '{n} group')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true)
                            ]),
                            (_ctx.pw.notes.length)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_723, [
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pw.notes, (n, i) => {
                                    return (_openBlock(), _createElementBlock("div", { key: i }, "• " + _toDisplayString(n), 1 /* TEXT */))
                                  }), 128 /* KEYED_FRAGMENT */))
                                ]))
                              : _createCommentVNode("v-if", true),
                            _createElementVNode("div", _hoisted_724, [
                              _createElementVNode("label", null, _toDisplayString(_ctx.t('Collection name')), 1 /* TEXT */),
                              _withDirectives(_createElementVNode("input", {
                                "onUpdate:modelValue": _cache[211] || (_cache[211] = $event => ((_ctx.pw.collName) = $event)),
                                maxlength: "120"
                              }, null, 512 /* NEED_PATCH */), [
                                [_vModelText, _ctx.pw.collName]
                              ])
                            ]),
                            (_ctx.enc.enabled && !_ctx.enc.unlocked)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_725, _toDisplayString(_ctx.t('The master key is locked. Unlock it first, so the passwords can be encrypted.')), 1 /* TEXT */))
                              : (!_ctx.enc.enabled)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_726, _toDisplayString(_ctx.t('No master key is set in RegiBase, so the passwords are saved without one. Set a master key in the settings to have them encrypted.')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                            (_ctx.pw.busy)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_727, [
                                  _createElementVNode("div", _hoisted_728, [
                                    _createElementVNode("div", {
                                      style: _normalizeStyle({width: (_ctx.pw.total ? Math.round(_ctx.pw.progress * 100 / _ctx.pw.total) : 0) + '%', height: '100%', background: 'var(--primary)'})
                                    }, null, 4 /* STYLE */)
                                  ]),
                                  _createElementVNode("div", _hoisted_729, _toDisplayString(_ctx.pw.progress) + " / " + _toDisplayString(_ctx.pw.total), 1 /* TEXT */)
                                ]))
                              : _createCommentVNode("v-if", true),
                            (_ctx.pw.err)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_730, _toDisplayString(_ctx.pw.err), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true)
                          ], 64 /* STABLE_FRAGMENT */))
                    ]),
                    _createElementVNode("div", _hoisted_731, [
                      (_ctx.pw.step===2)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            type: "button",
                            class: "btn",
                            disabled: _ctx.pw.busy,
                            onClick: _cache[212] || (_cache[212] = $event => {_ctx.pw.step=1; _ctx.pw.err=''})
                          }, _toDisplayString(_ctx.t('← Back')), 9 /* TEXT, PROPS */, _hoisted_732))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        disabled: _ctx.pw.busy && _ctx.pw.step===2,
                        onClick: _cache[213] || (_cache[213] = (...args) => (_ctx.closePwImport && _ctx.closePwImport(...args)))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_733),
                      (_ctx.pw.step===1)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 1,
                            type: "button",
                            class: "btn primary",
                            disabled: _ctx.pw.busy || !_ctx.pw.file || (_ctx.pw.isKdbx && !_ctx.pw.password && !_ctx.pw.keyFile),
                            onClick: _cache[214] || (_cache[214] = (...args) => (_ctx.readPw && _ctx.readPw(...args)))
                          }, _toDisplayString(_ctx.t('Open')), 9 /* TEXT, PROPS */, _hoisted_734))
                        : (_openBlock(), _createElementBlock("button", {
                            key: 2,
                            type: "button",
                            class: "btn primary",
                            disabled: _ctx.pw.busy || !_ctx.pw.result.entries.length || (_ctx.enc.enabled && !_ctx.enc.unlocked),
                            onClick: _cache[215] || (_cache[215] = (...args) => (_ctx.commitPwImport && _ctx.commitPwImport(...args)))
                          }, _toDisplayString(_ctx.tn('Import {n} entries', _ctx.pw.result.entries.length, 'Import {n} entry')), 9 /* TEXT, PROPS */, _hoisted_735))
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Refresh a collection from its KeePass file. KeePass is the master; the file is only read. "),
            (_ctx.modal && _ctx.modal.type==='pwrefresh')
              ? (_openBlock(), _createElementBlock("div", _hoisted_736, [
                  _createElementVNode("div", _hoisted_737, [
                    _createElementVNode("div", _hoisted_738, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.pwr.mode==='sync' ? _ctx.t('🔁 Sync with KeePass file') : _ctx.t('🔄 Refresh from KeePass file')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[216] || (_cache[216] = (...args) => (_ctx.closePwRefresh && _ctx.closePwRefresh(...args)))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_739, [
                      (_ctx.pwr.step===1)
                        ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                            (_ctx.pwr.mode!=='sync')
                              ? (_openBlock(), _createElementBlock("p", _hoisted_740, _toDisplayString(_ctx.t('The changes made in KeePass are brought into this collection. Entries are found by their KeePass ID, so a renamed or moved entry is updated, not added again. Nothing is written to the KeePass file, and the file and its password are used in your browser only.')), 1 /* TEXT */))
                              : (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                                  _createElementVNode("p", _hoisted_741, _toDisplayString(_ctx.t('The changes made since the last sync go both ways, the way KeePass’s own “Synchronize” works: a change made on one side goes to the other, and an entry changed on both sides is shown so you can choose which side wins. Entries are found by their KeePass ID.')), 1 /* TEXT */),
                                  _createElementVNode("p", _hoisted_742, _toDisplayString(_ctx.t('The KeePass file in Nextcloud is written to: KeePass keeps the old version of each changed entry in its history, and Nextcloud keeps the previous version of the file. If another device changes the file in the meantime, nothing is overwritten. The file and its password are used in your browser only.')), 1 /* TEXT */)
                                ], 64 /* STABLE_FRAGMENT */)),
                            _createElementVNode("div", _hoisted_743, [
                              _createElementVNode("button", {
                                type: "button",
                                class: "btn sm",
                                disabled: _ctx.pwr.busy,
                                onClick: _cache[217] || (_cache[217] = $event => (_ctx.openFilePicker(null, 'pwr')))
                              }, _toDisplayString(_ctx.t('📂 Choose from Nextcloud')), 9 /* TEXT, PROPS */, _hoisted_744),
                              (_ctx.pwr.mode!=='sync')
                                ? (_openBlock(), _createElementBlock("label", _hoisted_745, [
                                    _createElementVNode("input", {
                                      type: "file",
                                      accept: ".kdbx,.csv,.json,.txt",
                                      onChange: _cache[218] || (_cache[218] = (...args) => (_ctx.onPwrFile && _ctx.onPwrFile(...args)))
                                    }, null, 32 /* NEED_HYDRATION */),
                                    _createElementVNode("span", _hoisted_746, _toDisplayString(_ctx.t('📄 Choose file')), 1 /* TEXT */),
                                    _createElementVNode("span", _hoisted_747, _toDisplayString(_ctx.pwr.ncPath ? '📂 ' + _ctx.pwr.ncPath : (_ctx.pwr.fileName || _ctx.t('No file selected'))), 1 /* TEXT */)
                                  ]))
                                : (_openBlock(), _createElementBlock("span", _hoisted_748, _toDisplayString(_ctx.pwr.ncPath ? '📂 ' + _ctx.pwr.ncPath : _ctx.t('No file selected')), 1 /* TEXT */))
                            ]),
                            (_ctx.pwr.mode==='sync' && _ctx.pwr.ncPath && !_ctx.pwr.isKdbx)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_749, _toDisplayString(_ctx.t('Only a KeePass file (.kdbx) can be synced.')), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true),
                            (_ctx.pwr.isKdbx)
                              ? (_openBlock(), _createElementBlock(_Fragment, { key: 3 }, [
                                  _createElementVNode("div", _hoisted_750, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('KeePass master password')), 1 /* TEXT */),
                                    _withDirectives(_createElementVNode("input", {
                                      type: "password",
                                      "onUpdate:modelValue": _cache[219] || (_cache[219] = $event => ((_ctx.pwr.password) = $event)),
                                      autocomplete: "off",
                                      onKeydown: _cache[220] || (_cache[220] = _withKeys((...args) => (_ctx.readPwr && _ctx.readPwr(...args)), ["enter"]))
                                    }, null, 544 /* NEED_HYDRATION, NEED_PATCH */), [
                                      [_vModelText, _ctx.pwr.password]
                                    ])
                                  ]),
                                  _createElementVNode("div", _hoisted_751, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('Key file (only if the database has one)')), 1 /* TEXT */),
                                    _createElementVNode("label", _hoisted_752, [
                                      _createElementVNode("input", {
                                        type: "file",
                                        onChange: _cache[221] || (_cache[221] = (...args) => (_ctx.onPwrKeyFile && _ctx.onPwrKeyFile(...args)))
                                      }, null, 32 /* NEED_HYDRATION */),
                                      _createElementVNode("span", _hoisted_753, _toDisplayString(_ctx.t('📄 Choose file')), 1 /* TEXT */),
                                      _createElementVNode("span", _hoisted_754, _toDisplayString(_ctx.pwr.keyFileName || _ctx.t('No file selected')), 1 /* TEXT */)
                                    ])
                                  ])
                                ], 64 /* STABLE_FRAGMENT */))
                              : _createCommentVNode("v-if", true),
                            (_ctx.pwr.busy)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_755, _toDisplayString(_ctx.t('Opening the file…')), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true)
                          ], 64 /* STABLE_FRAGMENT */))
                        : (_ctx.pwr.mode==='sync')
                          ? (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                              _createElementVNode("div", _hoisted_756, [
                                _createElementVNode("span", _hoisted_757, "→ RegiBase: " + _toDisplayString(_ctx.pwsCount.toRb), 1 /* TEXT */),
                                _createElementVNode("span", _hoisted_758, "→ KeePass: " + _toDisplayString(_ctx.pwsCount.toKp), 1 /* TEXT */),
                                (_ctx.pwr.plan.conflicts.length)
                                  ? (_openBlock(), _createElementBlock("span", _hoisted_759, "⚠ " + _toDisplayString(_ctx.tn('{n} changed on both sides', _ctx.pwr.plan.conflicts.length, '{n} changed on both sides')), 1 /* TEXT */))
                                  : _createCommentVNode("v-if", true),
                                _createElementVNode("span", _hoisted_760, "＝ " + _toDisplayString(_ctx.tn('{n} unchanged', _ctx.pwr.plan.same, '{n} unchanged')), 1 /* TEXT */)
                              ]),
                              (_ctx.pwr.notes.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_761, [
                                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.notes, (n, i) => {
                                      return (_openBlock(), _createElementBlock("div", { key: i }, "• " + _toDisplayString(n), 1 /* TEXT */))
                                    }), 128 /* KEYED_FRAGMENT */))
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (!_ctx.pwsHasChanges)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_762, _toDisplayString(_ctx.t('This collection and the KeePass file are already in step.')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwsCount.toRb)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_763, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('From KeePass to RegiBase')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_764, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.plan.toRb.filter((x) => !x.idOnly).slice(0, 200), (u) => {
                                        return (_openBlock(), _createElementBlock("div", {
                                          key: 'r' + u.id
                                        }, [
                                          _createTextVNode("✎ " + _toDisplayString(u.title) + " ", 1 /* TEXT */),
                                          _createElementVNode("span", _hoisted_765, "— " + _toDisplayString(u.changed.join(', ')), 1 /* TEXT */)
                                        ]))
                                      }), 128 /* KEYED_FRAGMENT */)),
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.plan.addRb.slice(0, 200), (a, i) => {
                                        return (_openBlock(), _createElementBlock("div", {
                                          key: 'ra' + i
                                        }, "＋ " + _toDisplayString(a.title), 1 /* TEXT */))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ])
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwsCount.toKp)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_766, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('From RegiBase to KeePass')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_767, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.plan.toKp.slice(0, 200), (u) => {
                                        return (_openBlock(), _createElementBlock("div", {
                                          key: 'k' + u.id
                                        }, [
                                          _createTextVNode("✎ " + _toDisplayString(u.title) + " ", 1 /* TEXT */),
                                          _createElementVNode("span", _hoisted_768, "— " + _toDisplayString(u.changed.join(', ')), 1 /* TEXT */)
                                        ]))
                                      }), 128 /* KEYED_FRAGMENT */)),
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.plan.addKp.slice(0, 200), (a) => {
                                        return (_openBlock(), _createElementBlock("div", {
                                          key: 'ka' + a.id
                                        }, "＋ " + _toDisplayString(a.title), 1 /* TEXT */))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ])
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwr.plan.conflicts.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_769, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('Changed on both sides')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_770, _toDisplayString(_ctx.t('Choose the side whose values win. A value that only one side has is kept either way. The newer side is chosen to begin with.')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_771, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.plan.conflicts.slice(0, 200), (c) => {
                                        return (_openBlock(), _createElementBlock("div", {
                                          key: 'c' + c.id,
                                          class: "pws-row",
                                          style: {"display":"flex","gap":"10px","align-items":"center","flex-wrap":"wrap","padding":"3px 0","border-bottom":"1px solid var(--border)"}
                                        }, [
                                          _createElementVNode("span", _hoisted_772, [
                                            _createTextVNode("⚠ " + _toDisplayString(c.title) + " ", 1 /* TEXT */),
                                            _createElementVNode("span", _hoisted_773, "— " + _toDisplayString(c.changed.join(', ')), 1 /* TEXT */),
                                            (c.first)
                                              ? (_openBlock(), _createElementBlock("span", _hoisted_774, _toDisplayString(_ctx.t('(not synced before)')), 1 /* TEXT */))
                                              : _createCommentVNode("v-if", true)
                                          ]),
                                          _createElementVNode("label", _hoisted_775, [
                                            _withDirectives(_createElementVNode("input", {
                                              type: "radio",
                                              name: 'pws' + c.id,
                                              value: "kp",
                                              "onUpdate:modelValue": $event => ((_ctx.pwr.winners[c.id]) = $event)
                                            }, null, 8 /* PROPS */, _hoisted_776), [
                                              [_vModelRadio, _ctx.pwr.winners[c.id]]
                                            ]),
                                            _createTextVNode(" KeePass "),
                                            _createElementVNode("span", _hoisted_777, _toDisplayString(_ctx.fmtPwsTime(c.kpTime)), 1 /* TEXT */)
                                          ]),
                                          _createElementVNode("label", _hoisted_778, [
                                            _withDirectives(_createElementVNode("input", {
                                              type: "radio",
                                              name: 'pws' + c.id,
                                              value: "rb",
                                              "onUpdate:modelValue": $event => ((_ctx.pwr.winners[c.id]) = $event)
                                            }, null, 8 /* PROPS */, _hoisted_779), [
                                              [_vModelRadio, _ctx.pwr.winners[c.id]]
                                            ]),
                                            _createTextVNode(" RegiBase "),
                                            _createElementVNode("span", _hoisted_780, _toDisplayString(_ctx.fmtPwsTime(c.rbTime)), 1 /* TEXT */)
                                          ])
                                        ]))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ])
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwr.plan.deletedKp.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_781, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('Deleted in KeePass')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_782, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.plan.deletedKp.slice(0, 200), (g) => {
                                        return (_openBlock(), _createElementBlock("div", {
                                          key: 'dk' + g.id
                                        }, "－ " + _toDisplayString(g.title), 1 /* TEXT */))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ]),
                                    _createElementVNode("label", _hoisted_783, [
                                      _withDirectives(_createElementVNode("input", {
                                        type: "checkbox",
                                        "onUpdate:modelValue": _cache[222] || (_cache[222] = $event => ((_ctx.pwr.delKp) = $event))
                                      }, null, 512 /* NEED_PATCH */), [
                                        [_vModelCheckbox, _ctx.pwr.delKp]
                                      ]),
                                      _createTextVNode(" " + _toDisplayString(_ctx.tn('Delete these {n} records from RegiBase too', _ctx.pwr.plan.deletedKp.length, 'Delete this record from RegiBase too')), 1 /* TEXT */)
                                    ])
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwr.plan.deletedRb.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_784, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('Deleted in RegiBase')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_785, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.plan.deletedRb.slice(0, 200), (g) => {
                                        return (_openBlock(), _createElementBlock("div", {
                                          key: 'dr' + g.uuid
                                        }, "－ " + _toDisplayString(g.title), 1 /* TEXT */))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ]),
                                    _createElementVNode("label", _hoisted_786, [
                                      _withDirectives(_createElementVNode("input", {
                                        type: "checkbox",
                                        "onUpdate:modelValue": _cache[223] || (_cache[223] = $event => ((_ctx.pwr.delRb) = $event))
                                      }, null, 512 /* NEED_PATCH */), [
                                        [_vModelCheckbox, _ctx.pwr.delRb]
                                      ]),
                                      _createTextVNode(" " + _toDisplayString(_ctx.tn('Move these {n} entries to the KeePass recycle bin too', _ctx.pwr.plan.deletedRb.length, 'Move this entry to the KeePass recycle bin too')), 1 /* TEXT */)
                                    ])
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwr.plan.deletedKp.length || _ctx.pwr.plan.deletedRb.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_787, _toDisplayString(_ctx.t('Left unticked, they stay on the other side and are shown again at the next sync.')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                              (_ctx.enc.enabled && !_ctx.enc.unlocked)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_788, _toDisplayString(_ctx.t('The master key is locked. Unlock it first, so the passwords can be encrypted.')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwr.busy)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_789, [
                                    _createElementVNode("div", _hoisted_790, [
                                      _createElementVNode("div", {
                                        style: _normalizeStyle({width: (_ctx.pwr.total ? Math.round(_ctx.pwr.progress * 100 / _ctx.pwr.total) : 0) + '%', height: '100%', background: 'var(--primary)'})
                                      }, null, 4 /* STYLE */)
                                    ]),
                                    _createElementVNode("div", _hoisted_791, _toDisplayString(_ctx.pwr.progress) + " / " + _toDisplayString(_ctx.pwr.total), 1 /* TEXT */)
                                  ]))
                                : _createCommentVNode("v-if", true)
                            ], 64 /* STABLE_FRAGMENT */))
                          : (_openBlock(), _createElementBlock(_Fragment, { key: 2 }, [
                              _createElementVNode("div", _hoisted_792, [
                                _createElementVNode("span", _hoisted_793, "＋ " + _toDisplayString(_ctx.tn('{n} new', _ctx.pwr.plan.add.length, '{n} new')), 1 /* TEXT */),
                                _createElementVNode("span", _hoisted_794, "✎ " + _toDisplayString(_ctx.tn('{n} changed', _ctx.pwr.plan.update.length, '{n} changed')), 1 /* TEXT */),
                                _createElementVNode("span", _hoisted_795, "＝ " + _toDisplayString(_ctx.tn('{n} unchanged', _ctx.pwr.plan.same, '{n} unchanged')), 1 /* TEXT */),
                                (_ctx.pwr.plan.gone.length)
                                  ? (_openBlock(), _createElementBlock("span", _hoisted_796, "－ " + _toDisplayString(_ctx.tn('{n} no longer in KeePass', _ctx.pwr.plan.gone.length, '{n} no longer in KeePass')), 1 /* TEXT */))
                                  : _createCommentVNode("v-if", true)
                              ]),
                              (_ctx.pwr.notes.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_797, [
                                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.notes, (n, i) => {
                                      return (_openBlock(), _createElementBlock("div", { key: i }, "• " + _toDisplayString(n), 1 /* TEXT */))
                                    }), 128 /* KEYED_FRAGMENT */))
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (!_ctx.pwr.plan.add.length && !_ctx.pwr.plan.update.length && !_ctx.pwr.plan.gone.length && !_ctx.pwr.plan.fields)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_798, _toDisplayString(_ctx.t('This collection is already the same as the KeePass file.')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwr.plan.update.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_799, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('Changed')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_800, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.plan.update.slice(0, 200), (u) => {
                                        return (_openBlock(), _createElementBlock("div", {
                                          key: u.id
                                        }, [
                                          _createTextVNode("✎ " + _toDisplayString(u.title) + " ", 1 /* TEXT */),
                                          _createElementVNode("span", _hoisted_801, "— " + _toDisplayString(u.changed.join(', ')), 1 /* TEXT */)
                                        ]))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ])
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwr.plan.add.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_802, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('New')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_803, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.plan.add.slice(0, 200), (a, i) => {
                                        return (_openBlock(), _createElementBlock("div", { key: i }, "＋ " + _toDisplayString(_ctx.pwrTitle(a)), 1 /* TEXT */))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ])
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwr.plan.gone.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_804, [
                                    _createElementVNode("label", null, _toDisplayString(_ctx.t('No longer in KeePass')), 1 /* TEXT */),
                                    _createElementVNode("div", _hoisted_805, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwr.plan.gone.slice(0, 200), (g) => {
                                        return (_openBlock(), _createElementBlock("div", {
                                          key: g.id
                                        }, "－ " + _toDisplayString(g.title), 1 /* TEXT */))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ]),
                                    _createElementVNode("label", _hoisted_806, [
                                      _withDirectives(_createElementVNode("input", {
                                        type: "checkbox",
                                        "onUpdate:modelValue": _cache[224] || (_cache[224] = $event => ((_ctx.pwr.delGone) = $event))
                                      }, null, 512 /* NEED_PATCH */), [
                                        [_vModelCheckbox, _ctx.pwr.delGone]
                                      ]),
                                      _createTextVNode(" " + _toDisplayString(_ctx.tn('Delete these {n} records from RegiBase too', _ctx.pwr.plan.gone.length, 'Delete this record from RegiBase too')), 1 /* TEXT */)
                                    ]),
                                    _createElementVNode("div", _hoisted_807, _toDisplayString(_ctx.t('Left unticked, they stay in RegiBase. A deletion can be undone with Undo.')), 1 /* TEXT */)
                                  ]))
                                : _createCommentVNode("v-if", true),
                              (_ctx.enc.enabled && !_ctx.enc.unlocked)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_808, _toDisplayString(_ctx.t('The master key is locked. Unlock it first, so the passwords can be encrypted.')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                              (_ctx.pwr.busy)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_809, [
                                    _createElementVNode("div", _hoisted_810, [
                                      _createElementVNode("div", {
                                        style: _normalizeStyle({width: (_ctx.pwr.total ? Math.round(_ctx.pwr.progress * 100 / _ctx.pwr.total) : 0) + '%', height: '100%', background: 'var(--primary)'})
                                      }, null, 4 /* STYLE */)
                                    ]),
                                    _createElementVNode("div", _hoisted_811, _toDisplayString(_ctx.pwr.progress) + " / " + _toDisplayString(_ctx.pwr.total), 1 /* TEXT */)
                                  ]))
                                : _createCommentVNode("v-if", true)
                            ], 64 /* STABLE_FRAGMENT */)),
                      (_ctx.pwr.err)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_812, _toDisplayString(_ctx.pwr.err), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_813, [
                      (_ctx.pwr.step===2)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            type: "button",
                            class: "btn",
                            disabled: _ctx.pwr.busy,
                            onClick: _cache[225] || (_cache[225] = $event => {_ctx.pwr.step=1; _ctx.pwr.err=''})
                          }, _toDisplayString(_ctx.t('← Back')), 9 /* TEXT, PROPS */, _hoisted_814))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        disabled: _ctx.pwr.busy && _ctx.pwr.step===2,
                        onClick: _cache[226] || (_cache[226] = (...args) => (_ctx.closePwRefresh && _ctx.closePwRefresh(...args)))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_815),
                      (_ctx.pwr.step===1)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 1,
                            type: "button",
                            class: "btn primary",
                            disabled: _ctx.pwr.busy || (!_ctx.pwr.file && !_ctx.pwr.ncPath) || (_ctx.pwr.isKdbx && !_ctx.pwr.password && !_ctx.pwr.keyFile) || (_ctx.pwr.mode==='sync' && (!_ctx.pwr.ncPath || !_ctx.pwr.isKdbx)),
                            onClick: _cache[227] || (_cache[227] = (...args) => (_ctx.readPwr && _ctx.readPwr(...args)))
                          }, _toDisplayString(_ctx.t('Compare')), 9 /* TEXT, PROPS */, _hoisted_816))
                        : (_ctx.pwr.mode==='sync')
                          ? (_openBlock(), _createElementBlock("button", {
                              key: 2,
                              type: "button",
                              class: "btn primary",
                              disabled: _ctx.pwr.busy || !_ctx.pwsHasWork || (_ctx.enc.enabled && !_ctx.enc.unlocked),
                              onClick: _cache[228] || (_cache[228] = (...args) => (_ctx.commitPws && _ctx.commitPws(...args)))
                            }, _toDisplayString(_ctx.t('Sync now')), 9 /* TEXT, PROPS */, _hoisted_817))
                          : (_openBlock(), _createElementBlock("button", {
                              key: 3,
                              type: "button",
                              class: "btn primary",
                              disabled: _ctx.pwr.busy || !_ctx.pwrHasWork || (_ctx.enc.enabled && !_ctx.enc.unlocked),
                              onClick: _cache[229] || (_cache[229] = (...args) => (_ctx.commitPwr && _ctx.commitPwr(...args)))
                            }, _toDisplayString(_ctx.t('Apply the changes')), 9 /* TEXT, PROPS */, _hoisted_818))
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Passwords out: a KeePass (.kdbx) file of this collection, made in the browser. "),
            (_ctx.modal && _ctx.modal.type==='pwexport')
              ? (_openBlock(), _createElementBlock("div", _hoisted_819, [
                  _createElementVNode("div", _hoisted_820, [
                    _createElementVNode("div", _hoisted_821, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('🔑 Export as KeePass (.kdbx)')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[230] || (_cache[230] = (...args) => (_ctx.closePwExport && _ctx.closePwExport(...args)))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_822, [
                      _createElementVNode("p", _hoisted_823, _toDisplayString(_ctx.t('The file is made in your browser and holds every record of this collection, the secret fields too, readable. It is locked with the master password you choose here, and opens in KeePass 2 and KeePassXC.')), 1 /* TEXT */),
                      _createElementVNode("div", _hoisted_824, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Master password for the KeePass file')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[231] || (_cache[231] = $event => ((_ctx.pwx.password) = $event)),
                          autocomplete: "new-password"
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.pwx.password]
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_825, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Type it again')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[232] || (_cache[232] = $event => ((_ctx.pwx.password2) = $event)),
                          autocomplete: "new-password",
                          onKeydown: _cache[233] || (_cache[233] = _withKeys((...args) => (_ctx.commitPwExport && _ctx.commitPwExport(...args)), ["enter"]))
                        }, null, 544 /* NEED_HYDRATION, NEED_PATCH */), [
                          [_vModelText, _ctx.pwx.password2]
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_826, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Strength')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("select", {
                          "onUpdate:modelValue": _cache[234] || (_cache[234] = $event => ((_ctx.pwx.level) = $event))
                        }, [
                          _createElementVNode("option", _hoisted_827, _toDisplayString(_ctx.t('Standard (64 MiB, about a second)')), 1 /* TEXT */),
                          _createElementVNode("option", _hoisted_828, _toDisplayString(_ctx.t('Strong (256 MiB, several seconds)')), 1 /* TEXT */)
                        ], 512 /* NEED_PATCH */), [
                          [_vModelSelect, _ctx.pwx.level]
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_829, _toDisplayString(_ctx.t('This password cannot be recovered. Keep the file safe: anyone who knows the password can read everything in it.')), 1 /* TEXT */),
                      (_ctx.pwx.busy)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_830, _toDisplayString(_ctx.t('Making the file…')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.pwx.err)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_831, _toDisplayString(_ctx.pwx.err), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_832, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        disabled: _ctx.pwx.busy,
                        onClick: _cache[235] || (_cache[235] = (...args) => (_ctx.closePwExport && _ctx.closePwExport(...args)))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_833),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn primary",
                        disabled: _ctx.pwx.busy || !_ctx.pwx.password,
                        onClick: _cache[236] || (_cache[236] = (...args) => (_ctx.commitPwExport && _ctx.commitPwExport(...args)))
                      }, _toDisplayString(_ctx.t('Make the file')), 9 /* TEXT, PROPS */, _hoisted_834)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Data Import (CSV / JSON) "),
            (_ctx.modal && _ctx.modal.type==='import')
              ? (_openBlock(), _createElementBlock("div", _hoisted_835, [
                  _createElementVNode("div", _hoisted_836, [
                    _createElementVNode("div", _hoisted_837, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('📥 Import (CSV / JSON)')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[237] || (_cache[237] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_838, [
                      (_ctx.importStep===1)
                        ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                            _createElementVNode("p", _hoisted_839, [
                              _createTextVNode(_toDisplayString(_ctx.t('Choose a CSV or JSON file, or paste its contents, and fields (the input form) are created automatically and all rows imported.')), 1 /* TEXT */),
                              _hoisted_840,
                              _createTextVNode(_toDisplayString(_ctx.t('e.g. Google Password Manager CSV export / an array of objects in JSON / RegiBase JSON export.')), 1 /* TEXT */)
                            ]),
                            _createElementVNode("label", _hoisted_841, [
                              _createElementVNode("input", {
                                type: "file",
                                accept: ".csv,.json,.txt",
                                onChange: _cache[238] || (_cache[238] = (...args) => (_ctx.onImportFile && _ctx.onImportFile(...args)))
                              }, null, 32 /* NEED_HYDRATION */),
                              _createElementVNode("span", _hoisted_842, _toDisplayString(_ctx.t('📄 Choose file')), 1 /* TEXT */),
                              _createElementVNode("span", _hoisted_843, _toDisplayString(_ctx.importFileName || _ctx.t('No file selected')), 1 /* TEXT */)
                            ]),
                            _createElementVNode("div", _hoisted_844, _toDisplayString(_ctx.t('Or paste the contents (CSV / JSON):')), 1 /* TEXT */),
                            _withDirectives(_createElementVNode("textarea", {
                              "onUpdate:modelValue": _cache[239] || (_cache[239] = $event => ((_ctx.importCsv) = $event)),
                              placeholder: _ctx.importExamplePh,
                              style: {"width":"100%","min-height":"150px","padding":"11px 12px","border-radius":"10px","border":"1px solid var(--border)","background":"var(--surface-2)","color":"var(--text)"}
                            }, null, 8 /* PROPS */, _hoisted_845), [
                              [_vModelText, _ctx.importCsv]
                            ])
                          ], 64 /* STABLE_FRAGMENT */))
                        : (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                            _createElementVNode("div", _hoisted_846, [
                              _createElementVNode("span", _hoisted_847, _toDisplayString(_ctx.t('Detected format:')) + " " + _toDisplayString(_ctx.importAnalysis.formatLabel), 1 /* TEXT */),
                              _createTextVNode(),
                              _createElementVNode("span", _hoisted_848, _toDisplayString(_ctx.tn('{n} items', _ctx.importAnalysis.rowCount, '{n} item')), 1 /* TEXT */)
                            ]),
                            _createElementVNode("div", _hoisted_849, [
                              _createElementVNode("label", null, _toDisplayString(_ctx.t('Collection name')), 1 /* TEXT */),
                              _withDirectives(_createElementVNode("input", {
                                "onUpdate:modelValue": _cache[240] || (_cache[240] = $event => ((_ctx.importColl.name) = $event))
                              }, null, 512 /* NEED_PATCH */), [
                                [_vModelText, _ctx.importColl.name]
                              ])
                            ]),
                            _createElementVNode("div", _hoisted_850, [
                              _createElementVNode("label", null, _toDisplayString(_ctx.t('Icon (emoji)')), 1 /* TEXT */),
                              _createElementVNode("div", _hoisted_851, [
                                _createElementVNode("button", {
                                  type: "button",
                                  class: _normalizeClass(["iconpick-cur", {open: _ctx.iconPickerOpen && _ctx.iconTarget==='importColl'}]),
                                  onClick: _cache[241] || (_cache[241] = _withModifiers($event => (_ctx.openIconPicker('importColl')), ["stop"])),
                                  title: _ctx.t('Click to choose an icon')
                                }, _toDisplayString(_ctx.importColl.icon || '📥'), 11 /* TEXT, CLASS, PROPS */, _hoisted_852),
                                _withDirectives(_createElementVNode("input", {
                                  "onUpdate:modelValue": _cache[242] || (_cache[242] = $event => ((_ctx.importColl.icon) = $event)),
                                  maxlength: "16",
                                  placeholder: _ctx.t('Emoji')
                                }, null, 8 /* PROPS */, _hoisted_853), [
                                  [_vModelText, _ctx.importColl.icon]
                                ])
                              ])
                            ]),
                            _createElementVNode("p", _hoisted_854, _toDisplayString(_ctx.t('Field settings for each column (🏷️ = emphasis / Secret = masked):')), 1 /* TEXT */),
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.importCols, (c, i) => {
                              return (_openBlock(), _createElementBlock("div", {
                                key: i,
                                class: "schema-row"
                              }, [
                                _withDirectives(_createElementVNode("input", {
                                  "onUpdate:modelValue": $event => ((c.label) = $event),
                                  placeholder: _ctx.t('Display name')
                                }, null, 8 /* PROPS */, _hoisted_855), [
                                  [_vModelText, c.label]
                                ]),
                                _withDirectives(_createElementVNode("select", {
                                  "onUpdate:modelValue": $event => ((c.type) = $event)
                                }, [
                                  _createElementVNode("option", _hoisted_857, _toDisplayString(_ctx.t('Text')), 1 /* TEXT */),
                                  _createElementVNode("option", _hoisted_858, _toDisplayString(_ctx.t('Multi-line text')), 1 /* TEXT */),
                                  _createElementVNode("option", _hoisted_859, _toDisplayString(_ctx.t('Password')), 1 /* TEXT */),
                                  _hoisted_860,
                                  _createElementVNode("option", _hoisted_861, _toDisplayString(_ctx.t('Email')), 1 /* TEXT */),
                                  _createElementVNode("option", _hoisted_862, _toDisplayString(_ctx.t('Phone number')), 1 /* TEXT */),
                                  _createElementVNode("option", _hoisted_863, _toDisplayString(_ctx.t('Address (map link)')), 1 /* TEXT */),
                                  _createElementVNode("option", _hoisted_864, _toDisplayString(_ctx.t('Date')), 1 /* TEXT */),
                                  _createElementVNode("option", _hoisted_865, _toDisplayString(_ctx.t('Numeric')), 1 /* TEXT */),
                                  _createElementVNode("option", _hoisted_866, _toDisplayString(_ctx.t('Image')), 1 /* TEXT */)
                                ], 8 /* PROPS */, _hoisted_856), [
                                  [_vModelSelect, c.type]
                                ]),
                                _createElementVNode("span", {
                                  class: "chip",
                                  title: _ctx.t('CSV column:')+' '+c.header
                                }, _toDisplayString(c.header), 9 /* TEXT, PROPS */, _hoisted_867),
                                _createElementVNode("div", _hoisted_868, [
                                  _createElementVNode("label", null, [
                                    _createElementVNode("input", {
                                      type: "radio",
                                      checked: c.is_title,
                                      onChange: $event => (_ctx.setImportTitle(i))
                                    }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_869),
                                    _createTextVNode(" " + _toDisplayString(_ctx.t('🏷️ Emphasis')), 1 /* TEXT */)
                                  ]),
                                  _createElementVNode("label", null, [
                                    _withDirectives(_createElementVNode("input", {
                                      type: "checkbox",
                                      "onUpdate:modelValue": $event => ((c.secret) = $event)
                                    }, null, 8 /* PROPS */, _hoisted_870), [
                                      [_vModelCheckbox, c.secret]
                                    ]),
                                    _createTextVNode(" " + _toDisplayString(_ctx.t('Secret')), 1 /* TEXT */)
                                  ])
                                ])
                              ]))
                            }), 128 /* KEYED_FRAGMENT */))
                          ], 64 /* STABLE_FRAGMENT */))
                    ]),
                    _createElementVNode("div", _hoisted_871, [
                      (_ctx.importStep===2)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            type: "button",
                            class: "btn",
                            onClick: _cache[243] || (_cache[243] = $event => (_ctx.importStep=1))
                          }, _toDisplayString(_ctx.t('← Back')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        onClick: _cache[244] || (_cache[244] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      (_ctx.importStep===1)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 1,
                            type: "button",
                            class: "btn primary",
                            onClick: _cache[245] || (_cache[245] = (...args) => (_ctx.analyzeImport && _ctx.analyzeImport(...args)))
                          }, _toDisplayString(_ctx.t('Analyze')), 1 /* TEXT */))
                        : (_openBlock(), _createElementBlock("button", {
                            key: 2,
                            type: "button",
                            class: "btn primary",
                            disabled: _ctx.importBusy,
                            onClick: _cache[246] || (_cache[246] = (...args) => (_ctx.commitImport && _ctx.commitImport(...args)))
                          }, _toDisplayString(_ctx.tn('Import {n} items', _ctx.importAnalysis.rowCount, 'Import {n} item')), 9 /* TEXT, PROPS */, _hoisted_872))
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" 連絡先（Contacts）からインポート "),
            (_ctx.modal && _ctx.modal.type==='contactsImport')
              ? (_openBlock(), _createElementBlock("div", _hoisted_873, [
                  _createElementVNode("div", _hoisted_874, [
                    _createElementVNode("div", _hoisted_875, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('📇 Import from Contacts')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        disabled: _ctx.contactsImport.busy,
                        onClick: _cache[247] || (_cache[247] = $event => (_ctx.modal=null))
                      }, "✕", 8 /* PROPS */, _hoisted_876)
                    ]),
                    _createElementVNode("div", _hoisted_877, [
                      (_ctx.contactsImport.loading)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_878, [
                            _createElementVNode("p", null, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */)
                          ]))
                        : (!_ctx.contactsImport.enabled || !_ctx.contactsImport.books.length)
                          ? (_openBlock(), _createElementBlock("div", _hoisted_879, [
                              _createElementVNode("p", null, _toDisplayString(_ctx.t('No contacts found')), 1 /* TEXT */)
                            ]))
                          : (_openBlock(), _createElementBlock(_Fragment, { key: 2 }, [
                              _createElementVNode("p", _hoisted_880, _toDisplayString(_ctx.t('Import contacts as a new collection. Contacts is not modified.')), 1 /* TEXT */),
                              _createElementVNode("div", _hoisted_881, [
                                _createElementVNode("label", null, _toDisplayString(_ctx.t('Address book')), 1 /* TEXT */),
                                _withDirectives(_createElementVNode("select", {
                                  "onUpdate:modelValue": _cache[248] || (_cache[248] = $event => ((_ctx.contactsImport.selected) = $event))
                                }, [
                                  _createElementVNode("option", _hoisted_882, _toDisplayString(_ctx.t('All')) + _toDisplayString(_ctx.paren(_ctx.tn('{n} items', _ctx.contactsTotal, '{n} item'))), 1 /* TEXT */),
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.contactsImport.books, (b) => {
                                    return (_openBlock(), _createElementBlock("option", {
                                      key: b.key,
                                      value: b.key
                                    }, _toDisplayString(b.name) + _toDisplayString(_ctx.paren(_ctx.tn('{n} items', b.count, '{n} item'))), 9 /* TEXT, PROPS */, _hoisted_883))
                                  }), 128 /* KEYED_FRAGMENT */))
                                ], 512 /* NEED_PATCH */), [
                                  [_vModelSelect, _ctx.contactsImport.selected]
                                ])
                              ]),
                              _createElementVNode("div", _hoisted_884, [
                                _createElementVNode("label", null, _toDisplayString(_ctx.t('Collection name')), 1 /* TEXT */),
                                _withDirectives(_createElementVNode("input", {
                                  "onUpdate:modelValue": _cache[249] || (_cache[249] = $event => ((_ctx.contactsImport.name) = $event)),
                                  placeholder: _ctx.t('Contacts')
                                }, null, 8 /* PROPS */, _hoisted_885), [
                                  [_vModelText, _ctx.contactsImport.name]
                                ])
                              ]),
                              _createElementVNode("div", _hoisted_886, [
                                _createElementVNode("label", null, _toDisplayString(_ctx.t('Icon (emoji)')), 1 /* TEXT */),
                                _createElementVNode("div", _hoisted_887, [
                                  _createElementVNode("button", {
                                    type: "button",
                                    class: _normalizeClass(["iconpick-cur", {open: _ctx.iconPickerOpen && _ctx.iconTarget==='contactsImport'}]),
                                    onClick: _cache[250] || (_cache[250] = _withModifiers($event => (_ctx.openIconPicker('contactsImport')), ["stop"])),
                                    title: _ctx.t('Click to choose an icon')
                                  }, _toDisplayString(_ctx.contactsImport.icon || '👤'), 11 /* TEXT, CLASS, PROPS */, _hoisted_888),
                                  _withDirectives(_createElementVNode("input", {
                                    "onUpdate:modelValue": _cache[251] || (_cache[251] = $event => ((_ctx.contactsImport.icon) = $event)),
                                    maxlength: "16",
                                    placeholder: _ctx.t('Emoji')
                                  }, null, 8 /* PROPS */, _hoisted_889), [
                                    [_vModelText, _ctx.contactsImport.icon]
                                  ])
                                ])
                              ]),
                              (_ctx.contactsImport.err)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_890, _toDisplayString(_ctx.contactsImport.err), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true)
                            ], 64 /* STABLE_FRAGMENT */))
                    ]),
                    _createElementVNode("div", _hoisted_891, [
                      _createElementVNode("button", {
                        class: "btn",
                        disabled: _ctx.contactsImport.busy,
                        onClick: _cache[252] || (_cache[252] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_892),
                      (_ctx.contactsImport.enabled && _ctx.contactsImport.books.length)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            class: "btn primary",
                            disabled: _ctx.contactsImport.busy,
                            onClick: _cache[253] || (_cache[253] = (...args) => (_ctx.commitContactsImport && _ctx.commitContactsImport(...args)))
                          }, _toDisplayString(_ctx.t('Import')), 9 /* TEXT, PROPS */, _hoisted_893))
                        : _createCommentVNode("v-if", true)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Tables からインポート "),
            (_ctx.modal && _ctx.modal.type==='tablesImport')
              ? (_openBlock(), _createElementBlock("div", _hoisted_894, [
                  _createElementVNode("div", _hoisted_895, [
                    _createElementVNode("div", _hoisted_896, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('📊 Import from Tables')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        disabled: _ctx.tablesImport.busy,
                        onClick: _cache[254] || (_cache[254] = $event => (_ctx.modal=null))
                      }, "✕", 8 /* PROPS */, _hoisted_897)
                    ]),
                    _createElementVNode("div", _hoisted_898, [
                      (_ctx.tablesImport.loading)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_899, [
                            _createElementVNode("p", null, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */)
                          ]))
                        : (!_ctx.tablesImport.available)
                          ? (_openBlock(), _createElementBlock("div", _hoisted_900, [
                              _createElementVNode("p", null, _toDisplayString(_ctx.t('The Tables app is not enabled')), 1 /* TEXT */)
                            ]))
                          : (!_ctx.tablesImport.tables.length)
                            ? (_openBlock(), _createElementBlock("div", _hoisted_901, [
                                _createElementVNode("p", null, _toDisplayString(_ctx.t('No tables found')), 1 /* TEXT */)
                              ]))
                            : (_openBlock(), _createElementBlock(_Fragment, { key: 3 }, [
                                _createElementVNode("p", _hoisted_902, _toDisplayString(_ctx.t('Import a table as a new collection. Tables is not modified.')), 1 /* TEXT */),
                                _createElementVNode("div", _hoisted_903, [
                                  _createElementVNode("label", null, _toDisplayString(_ctx.t('Source table')), 1 /* TEXT */),
                                  _withDirectives(_createElementVNode("select", {
                                    "onUpdate:modelValue": _cache[255] || (_cache[255] = $event => ((_ctx.tablesImport.selected) = $event))
                                  }, [
                                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.tablesImport.tables, (tb) => {
                                      return (_openBlock(), _createElementBlock("option", {
                                        key: tb.id,
                                        value: tb.id
                                      }, _toDisplayString((tb.emoji ? tb.emoji + ' ' : '') + tb.title) + "（" + _toDisplayString(_ctx.tn('{n} columns', tb.columns, '{n} column')) + "）", 9 /* TEXT, PROPS */, _hoisted_904))
                                    }), 128 /* KEYED_FRAGMENT */))
                                  ], 512 /* NEED_PATCH */), [
                                    [_vModelSelect, _ctx.tablesImport.selected]
                                  ])
                                ]),
                                _createElementVNode("div", _hoisted_905, [
                                  _createElementVNode("label", null, _toDisplayString(_ctx.t('Collection name')), 1 /* TEXT */),
                                  _withDirectives(_createElementVNode("input", {
                                    "onUpdate:modelValue": _cache[256] || (_cache[256] = $event => ((_ctx.tablesImport.name) = $event)),
                                    placeholder: _ctx.tablesSelectedTitle
                                  }, null, 8 /* PROPS */, _hoisted_906), [
                                    [_vModelText, _ctx.tablesImport.name]
                                  ])
                                ]),
                                _createElementVNode("div", _hoisted_907, [
                                  _createElementVNode("label", null, _toDisplayString(_ctx.t('Icon (emoji)')), 1 /* TEXT */),
                                  _createElementVNode("div", _hoisted_908, [
                                    _createElementVNode("button", {
                                      type: "button",
                                      class: _normalizeClass(["iconpick-cur", {open: _ctx.iconPickerOpen && _ctx.iconTarget==='tablesImport'}]),
                                      onClick: _cache[257] || (_cache[257] = _withModifiers($event => (_ctx.openIconPicker('tablesImport')), ["stop"])),
                                      title: _ctx.t('Click to choose an icon')
                                    }, _toDisplayString(_ctx.tablesImport.icon || '📊'), 11 /* TEXT, CLASS, PROPS */, _hoisted_909),
                                    _withDirectives(_createElementVNode("input", {
                                      "onUpdate:modelValue": _cache[258] || (_cache[258] = $event => ((_ctx.tablesImport.icon) = $event)),
                                      maxlength: "16",
                                      placeholder: _ctx.t('Emoji')
                                    }, null, 8 /* PROPS */, _hoisted_910), [
                                      [_vModelText, _ctx.tablesImport.icon]
                                    ])
                                  ])
                                ]),
                                (_ctx.tablesImport.err)
                                  ? (_openBlock(), _createElementBlock("div", _hoisted_911, _toDisplayString(_ctx.tablesImport.err), 1 /* TEXT */))
                                  : _createCommentVNode("v-if", true)
                              ], 64 /* STABLE_FRAGMENT */))
                    ]),
                    _createElementVNode("div", _hoisted_912, [
                      _createElementVNode("button", {
                        class: "btn",
                        disabled: _ctx.tablesImport.busy,
                        onClick: _cache[259] || (_cache[259] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_913),
                      (_ctx.tablesImport.available && _ctx.tablesImport.tables.length)
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            class: "btn primary",
                            disabled: _ctx.tablesImport.busy || !_ctx.tablesImport.selected,
                            onClick: _cache[260] || (_cache[260] = (...args) => (_ctx.commitTablesImport && _ctx.commitTablesImport(...args)))
                          }, _toDisplayString(_ctx.t('Import')), 9 /* TEXT, PROPS */, _hoisted_914))
                        : _createCommentVNode("v-if", true)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" 移動 / 複製 "),
            (_ctx.modal && _ctx.modal.type==='transfer')
              ? (_openBlock(), _createElementBlock("div", _hoisted_915, [
                  _createElementVNode("div", _hoisted_916, [
                    _createElementVNode("div", _hoisted_917, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('↔ Move / Copy')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[261] || (_cache[261] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_918, [
                      _createElementVNode("div", _hoisted_919, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Target')), 1 /* TEXT */),
                        _createElementVNode("div", _hoisted_920, _toDisplayString(_ctx.tn('{n} records', _ctx.xfer.recordIds.length, '{n} record')), 1 /* TEXT */)
                      ]),
                      _createElementVNode("div", _hoisted_921, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Action')), 1 /* TEXT */),
                        _createElementVNode("div", _hoisted_922, [
                          _createElementVNode("label", null, [
                            _withDirectives(_createElementVNode("input", {
                              type: "radio",
                              value: "copy",
                              "onUpdate:modelValue": _cache[262] || (_cache[262] = $event => ((_ctx.xfer.mode) = $event))
                            }, null, 512 /* NEED_PATCH */), [
                              [_vModelRadio, _ctx.xfer.mode]
                            ]),
                            _createTextVNode(" " + _toDisplayString(_ctx.t('Copy (keep original)')), 1 /* TEXT */)
                          ]),
                          _createElementVNode("label", null, [
                            _withDirectives(_createElementVNode("input", {
                              type: "radio",
                              value: "move",
                              "onUpdate:modelValue": _cache[263] || (_cache[263] = $event => ((_ctx.xfer.mode) = $event))
                            }, null, 512 /* NEED_PATCH */), [
                              [_vModelRadio, _ctx.xfer.mode]
                            ]),
                            _createTextVNode(" " + _toDisplayString(_ctx.t('Move (delete from original)')), 1 /* TEXT */)
                          ])
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_923, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Destination collection')), 1 /* TEXT */),
                        _createElementVNode("select", {
                          value: _ctx.xfer.targetId,
                          onChange: _cache[264] || (_cache[264] = $event => (_ctx.onTransferTarget($event.target.value)))
                        }, [
                          _createElementVNode("option", _hoisted_925, _toDisplayString(_ctx.t('— Select —')), 1 /* TEXT */),
                          _createElementVNode("option", _hoisted_926, _toDisplayString(_ctx.t('＋ Create a new collection…')), 1 /* TEXT */),
                          (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.otherCollections, (c) => {
                            return (_openBlock(), _createElementBlock("option", {
                              key: c.id,
                              value: c.id
                            }, _toDisplayString(c.icon) + " " + _toDisplayString(c.name), 9 /* TEXT, PROPS */, _hoisted_927))
                          }), 128 /* KEYED_FRAGMENT */))
                        ], 40 /* PROPS, NEED_HYDRATION */, _hoisted_924)
                      ]),
                      (_ctx.xfer.targetId==='__newcoll__')
                        ? (_openBlock(), _createElementBlock("div", _hoisted_928, [
                            _createElementVNode("label", null, _toDisplayString(_ctx.t('New collection name')), 1 /* TEXT */),
                            _withDirectives(_createElementVNode("input", {
                              "onUpdate:modelValue": _cache[265] || (_cache[265] = $event => ((_ctx.xfer.newName) = $event)),
                              placeholder: _ctx.t('Collection name')
                            }, null, 8 /* PROPS */, _hoisted_929), [
                              [_vModelText, _ctx.xfer.newName]
                            ]),
                            _createElementVNode("div", _hoisted_930, _toDisplayString(_ctx.newCollDesc()), 1 /* TEXT */)
                          ]))
                        : _createCommentVNode("v-if", true),
                      (_ctx.xfer.target)
                        ? (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                            _createElementVNode("p", _hoisted_931, _toDisplayString(_ctx.t('Field mapping (source → destination). Auto-matched by label. Choose “Add as new field” to create that field in the destination. “Do not import” discards it.')), 1 /* TEXT */),
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.current.fields, (sf) => {
                              return (_openBlock(), _createElementBlock("div", {
                                key: sf.key,
                                class: "map-row"
                              }, [
                                _createElementVNode("span", {
                                  class: "map-src",
                                  title: sf.label
                                }, [
                                  _createElementVNode("span", _hoisted_933, _toDisplayString(sf.label), 1 /* TEXT */),
                                  (_ctx.xferSample(sf))
                                    ? (_openBlock(), _createElementBlock("span", _hoisted_934, _toDisplayString(_ctx.xferSample(sf)), 1 /* TEXT */))
                                    : (_openBlock(), _createElementBlock("span", _hoisted_935, _toDisplayString(_ctx.t('(empty)')), 1 /* TEXT */))
                                ], 8 /* PROPS */, _hoisted_932),
                                _hoisted_936,
                                _withDirectives(_createElementVNode("select", {
                                  "onUpdate:modelValue": $event => ((_ctx.xfer.mapping[sf.key]) = $event),
                                  class: _normalizeClass({isnew: _ctx.xfer.mapping[sf.key]==='__new__'})
                                }, [
                                  _createElementVNode("option", _hoisted_938, _toDisplayString(_ctx.t('(do not import)')), 1 /* TEXT */),
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.xfer.target.fields, (tf) => {
                                    return (_openBlock(), _createElementBlock("option", {
                                      key: tf.key,
                                      value: tf.key
                                    }, _toDisplayString(tf.label), 9 /* TEXT, PROPS */, _hoisted_939))
                                  }), 128 /* KEYED_FRAGMENT */)),
                                  _createElementVNode("option", _hoisted_940, _toDisplayString(_ctx.t('＋ Add as new field ({label})', {label: sf.label})), 1 /* TEXT */)
                                ], 10 /* CLASS, PROPS */, _hoisted_937), [
                                  [_vModelSelect, _ctx.xfer.mapping[sf.key]]
                                ])
                              ]))
                            }), 128 /* KEYED_FRAGMENT */)),
                            _createElementVNode("div", _hoisted_941, [
                              _createElementVNode("label", null, _toDisplayString(_ctx.t('Where to keep non-imported fields (prevents data loss, optional)')), 1 /* TEXT */),
                              _withDirectives(_createElementVNode("select", {
                                "onUpdate:modelValue": _cache[266] || (_cache[266] = $event => ((_ctx.xfer.appendTo) = $event))
                              }, [
                                _createElementVNode("option", _hoisted_942, _toDisplayString(_ctx.t('Do not append (discard)')), 1 /* TEXT */),
                                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.targetTextareas, (tf) => {
                                  return (_openBlock(), _createElementBlock("option", {
                                    key: tf.key,
                                    value: tf.key
                                  }, _toDisplayString(_ctx.t('Append to “{label}” as “field: value”', {label: tf.label})), 9 /* TEXT, PROPS */, _hoisted_943))
                                }), 128 /* KEYED_FRAGMENT */))
                              ], 512 /* NEED_PATCH */), [
                                [_vModelSelect, _ctx.xfer.appendTo]
                              ])
                            ])
                          ], 64 /* STABLE_FRAGMENT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_944, [
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[267] || (_cache[267] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn primary",
                        disabled: _ctx.xfer.busy || !(_ctx.xfer.target || (_ctx.xfer.targetId==='__newcoll__' && _ctx.xfer.newName && _ctx.xfer.newName.trim())),
                        onClick: _cache[268] || (_cache[268] = (...args) => (_ctx.commitTransfer && _ctx.commitTransfer(...args)))
                      }, _toDisplayString(_ctx.transferLabel()), 9 /* TEXT, PROPS */, _hoisted_945)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" settings: the dialog looks the same in every Base-series app (the owner, 2026-10-04).\n       NetBase's is the reference -- a head that says whose settings these are, tabs with an icon\n       each, one heading per tab, the theme as three pictured cards, and a quiet line of help under\n       each control. "),
            (_ctx.modal && _ctx.modal.type==='settings')
              ? (_openBlock(), _createElementBlock("div", _hoisted_946, [
                  _createElementVNode("div", _hoisted_947, [
                    _createElementVNode("div", _hoisted_948, [
                      _hoisted_949,
                      _createElementVNode("div", null, [
                        _createElementVNode("strong", null, _toDisplayString(_ctx.t('Settings')), 1 /* TEXT */),
                        _createElementVNode("div", _hoisted_950, _toDisplayString(_ctx.t('Applies to RegiBase only, for your account.')), 1 /* TEXT */)
                      ]),
                      _createElementVNode("button", {
                        type: "button",
                        class: "set-close",
                        title: _ctx.t('Close'),
                        "aria-label": _ctx.t('Close'),
                        onClick: _cache[269] || (_cache[269] = $event => (_ctx.modal=null))
                      }, _hoisted_953, 8 /* PROPS */, _hoisted_951)
                    ]),
                    _createElementVNode("div", _hoisted_954, [
                      _createElementVNode("div", _hoisted_955, [
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.settingsTabs, (s) => {
                          return (_openBlock(), _createElementBlock("button", {
                            key: s.id,
                            type: "button",
                            class: _normalizeClass(["set-tab", {active: _ctx.settingsTab === s.id}]),
                            role: "tab",
                            "aria-selected": _ctx.settingsTab === s.id ? 'true' : 'false',
                            title: _ctx.t(s.label),
                            onClick: $event => (_ctx.settingsTab = s.id)
                          }, [
                            _createElementVNode("span", _hoisted_957, _toDisplayString(s.icon), 1 /* TEXT */),
                            _createTextVNode(_toDisplayString(_ctx.t(s.label)), 1 /* TEXT */)
                          ], 10 /* CLASS, PROPS */, _hoisted_956))
                        }), 128 /* KEYED_FRAGMENT */))
                      ]),
                      _withDirectives(_createElementVNode("section", _hoisted_958, [
                        _createElementVNode("h3", null, [
                          _hoisted_959,
                          _createTextVNode(_toDisplayString(_ctx.t('Appearance and language')), 1 /* TEXT */)
                        ]),
                        _createElementVNode("div", _hoisted_960, [
                          (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.themeOptions, (opt) => {
                            return (_openBlock(), _createElementBlock("button", {
                              key: opt.id,
                              type: "button",
                              class: _normalizeClass(["theme-pick", {active: _ctx.settingsForm.theme === opt.id}]),
                              onClick: $event => {_ctx.settingsForm.theme = opt.id; _ctx.previewTheme()}
                            }, [
                              _createElementVNode("span", {
                                class: _normalizeClass(["swatch", opt.id])
                              }, _hoisted_965, 2 /* CLASS */),
                              _createElementVNode("strong", null, _toDisplayString(_ctx.t(opt.label)), 1 /* TEXT */),
                              _createElementVNode("span", _hoisted_966, _toDisplayString(_ctx.t(opt.hint)), 1 /* TEXT */),
                              (_ctx.settingsForm.theme === opt.id)
                                ? (_openBlock(), _createElementBlock("span", _hoisted_967, "✓"))
                                : _createCommentVNode("v-if", true)
                            ], 10 /* CLASS, PROPS */, _hoisted_961))
                          }), 128 /* KEYED_FRAGMENT */))
                        ]),
                        _createElementVNode("p", _hoisted_968, _toDisplayString(_ctx.t('Saved to your account, so it follows you to every browser you sign in from.')), 1 /* TEXT */),
                        _createElementVNode("h4", null, _toDisplayString(_ctx.t('Language')), 1 /* TEXT */),
                        _createElementVNode("label", _hoisted_969, [
                          _withDirectives(_createElementVNode("select", {
                            "onUpdate:modelValue": _cache[270] || (_cache[270] = $event => ((_ctx.settingsForm.language) = $event))
                          }, [
                            _createElementVNode("option", _hoisted_970, _toDisplayString(_ctx.t('Follow Nextcloud')), 1 /* TEXT */),
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.languages, (lg) => {
                              return (_openBlock(), _createElementBlock("option", {
                                key: lg.code,
                                value: lg.code
                              }, _toDisplayString(lg.name), 9 /* TEXT, PROPS */, _hoisted_971))
                            }), 128 /* KEYED_FRAGMENT */))
                          ], 512 /* NEED_PATCH */), [
                            [_vModelSelect, _ctx.settingsForm.language]
                          ])
                        ]),
                        _createElementVNode("p", _hoisted_972, _toDisplayString(_ctx.t('RegiBase can speak a different language from the rest of Nextcloud.')), 1 /* TEXT */),
                        _createElementVNode("p", _hoisted_973, _toDisplayString(_ctx.t('The display language switches when you press “Save”.')), 1 /* TEXT */),
                        _createElementVNode("h4", null, _toDisplayString(_ctx.t('Moved and duplicated records')), 1 /* TEXT */),
                        _createElementVNode("label", _hoisted_974, [
                          _withDirectives(_createElementVNode("select", {
                            "onUpdate:modelValue": _cache[271] || (_cache[271] = $event => ((_ctx.settingsForm.record_placement) = $event)),
                            "aria-label": _ctx.t('Moved and duplicated records')
                          }, [
                            _createElementVNode("option", _hoisted_976, _toDisplayString(_ctx.t('At the front of the list')), 1 /* TEXT */),
                            _createElementVNode("option", _hoisted_977, _toDisplayString(_ctx.t('At the back of the list')), 1 /* TEXT */)
                          ], 8 /* PROPS */, _hoisted_975), [
                            [_vModelSelect, _ctx.settingsForm.record_placement]
                          ])
                        ]),
                        _createElementVNode("p", _hoisted_978, _toDisplayString(_ctx.t('Where a record goes in the collection it is moved or duplicated into. In a list sorted by name it is held there until you leave the collection.')), 1 /* TEXT */),
                        (_ctx.ai.show)
                          ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                              _createElementVNode("h4", null, "🤖 " + _toDisplayString(_ctx.t('Width of the AI assistant')), 1 /* TEXT */),
                              _createElementVNode("div", _hoisted_979, [
                                _createElementVNode("span", _hoisted_980, [
                                  _withDirectives(_createElementVNode("input", {
                                    type: "number",
                                    step: "1",
                                    min: _ctx.settingsForm.aiWidthU === '%' ? 15 : 240,
                                    max: _ctx.settingsForm.aiWidthU === '%' ? 60 : 1200,
                                    "onUpdate:modelValue": _cache[272] || (_cache[272] = $event => ((_ctx.settingsForm.aiWidthW) = $event)),
                                    "aria-label": _ctx.t('Width of the AI assistant')
                                  }, null, 8 /* PROPS */, _hoisted_981), [
                                    [
                                      _vModelText,
                                      _ctx.settingsForm.aiWidthW,
                                      void 0,
                                      { number: true }
                                    ]
                                  ]),
                                  _withDirectives(_createElementVNode("select", {
                                    "onUpdate:modelValue": _cache[273] || (_cache[273] = $event => ((_ctx.settingsForm.aiWidthU) = $event)),
                                    "aria-label": _ctx.t('Width of the AI assistant')
                                  }, _hoisted_985, 8 /* PROPS */, _hoisted_982), [
                                    [_vModelSelect, _ctx.settingsForm.aiWidthU]
                                  ])
                                ])
                              ]),
                              _createElementVNode("p", _hoisted_986, _toDisplayString(_ctx.t('In pixels (240 to 1200), or as a percentage of the width of the window (15 to 60).')), 1 /* TEXT */)
                            ], 64 /* STABLE_FRAGMENT */))
                          : _createCommentVNode("v-if", true)
                      ], 512 /* NEED_PATCH */), [
                        [_vShow, _ctx.settingsTab === 'look']
                      ]),
                      _withDirectives(_createElementVNode("section", _hoisted_987, [
                        _createElementVNode("h3", null, [
                          _hoisted_988,
                          _createTextVNode(_toDisplayString(_ctx.t('Files and encryption')), 1 /* TEXT */)
                        ]),
                        _createElementVNode("h4", null, _toDisplayString(_ctx.t('Base folder for attachments')), 1 /* TEXT */),
                        _createElementVNode("div", _hoisted_989, [
                          _withDirectives(_createElementVNode("input", {
                            "onUpdate:modelValue": _cache[274] || (_cache[274] = $event => ((_ctx.settingsForm.files_folder) = $event)),
                            class: "grow",
                            placeholder: _ctx.t('e.g. RegiBase'),
                            spellcheck: "false",
                            autocorrect: "off",
                            autocapitalize: "off",
                            "aria-label": _ctx.t('Base folder for attachments')
                          }, null, 8 /* PROPS */, _hoisted_990), [
                            [_vModelText, _ctx.settingsForm.files_folder]
                          ]),
                          _createElementVNode("button", {
                            type: "button",
                            class: "btn sm",
                            onClick: _cache[275] || (_cache[275] = $event => (_ctx.openFolderPicker('settings')))
                          }, "📁 " + _toDisplayString(_ctx.t('Browse…')), 1 /* TEXT */)
                        ]),
                        _createElementVNode("p", _hoisted_991, _toDisplayString(_ctx.t('The default parent folder (under Files) for new collections’ attachments; each new collection saves into “this folder / collection name”. Default: RegiBase.')), 1 /* TEXT */),
                        _createElementVNode("h4", null, _toDisplayString(_ctx.t('🔒 Encryption (secret fields) — optional')), 1 /* TEXT */),
                        (_ctx.enc.enabled)
                          ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                              _createElementVNode("p", _hoisted_992, [
                                _createElementVNode("b", _hoisted_993, _toDisplayString(_ctx.t('Enabled')), 1 /* TEXT */),
                                _createTextVNode(_toDisplayString(_ctx.t(': Secret fields such as passwords are encrypted with the master key you entered on this device.')), 1 /* TEXT */),
                                (_ctx.hasRemembered())
                                  ? (_openBlock(), _createElementBlock("span", _hoisted_994, _toDisplayString(_ctx.t('(remembered on this device)')), 1 /* TEXT */))
                                  : _createCommentVNode("v-if", true)
                              ]),
                              _createElementVNode("div", _hoisted_995, [
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm",
                                  onClick: _cache[276] || (_cache[276] = (...args) => (_ctx.openEncChange && _ctx.openEncChange(...args)))
                                }, _toDisplayString(_ctx.t('Set master key')), 1 /* TEXT */),
                                _createElementVNode("span", _hoisted_996, _toDisplayString(_ctx.t('Sets or changes the master key and re-encrypts all secret fields.')), 1 /* TEXT */)
                              ]),
                              _createElementVNode("div", _hoisted_997, [
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm danger",
                                  onClick: _cache[277] || (_cache[277] = (...args) => (_ctx.openEncRemove && _ctx.openEncRemove(...args)))
                                }, _toDisplayString(_ctx.t('Remove master key')), 1 /* TEXT */),
                                _createElementVNode("span", _hoisted_998, _toDisplayString(_ctx.t('Decrypts all secret fields back to plain text and turns off encryption.')), 1 /* TEXT */)
                              ]),
                              _createElementVNode("div", _hoisted_999, [
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm",
                                  onClick: _cache[278] || (_cache[278] = (...args) => (_ctx.lockNow && _ctx.lockNow(...args)))
                                }, _toDisplayString(_ctx.t('Sign out')), 1 /* TEXT */),
                                _createElementVNode("span", _hoisted_1000, _toDisplayString(_ctx.t('Forgets the master key on this device (locks secret fields).')), 1 /* TEXT */)
                              ])
                            ], 64 /* STABLE_FRAGMENT */))
                          : (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                              _createElementVNode("p", _hoisted_1001, [
                                _createElementVNode("b", null, _toDisplayString(_ctx.t('Disabled (default)')), 1 /* TEXT */),
                                _createTextVNode(_toDisplayString(_ctx.t(': Secret fields are stored in plain text. If you enable it, secret fields are encrypted with your master key and become unreadable even to the server and the administrator.')), 1 /* TEXT */)
                              ]),
                              _createElementVNode("div", _hoisted_1002, [
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm primary",
                                  onClick: _cache[279] || (_cache[279] = (...args) => (_ctx.openEncSetup && _ctx.openEncSetup(...args)))
                                }, _toDisplayString(_ctx.t('Set master key')), 1 /* TEXT */)
                              ])
                            ], 64 /* STABLE_FRAGMENT */))
                      ], 512 /* NEED_PATCH */), [
                        [_vShow, _ctx.settingsTab === 'files']
                      ]),
                      _withDirectives(_createElementVNode("section", _hoisted_1003, [
                        _createElementVNode("h3", null, [
                          _hoisted_1004,
                          _createTextVNode(_toDisplayString(_ctx.t('Backup / Restore')), 1 /* TEXT */)
                        ]),
                        _createElementVNode("p", _hoisted_1005, _toDisplayString(_ctx.t('Save all collections, records, settings and attachments to a ZIP encrypted with your login password.')), 1 /* TEXT */),
                        _createElementVNode("div", _hoisted_1006, [
                          _createElementVNode("button", {
                            type: "button",
                            class: "btn sm",
                            onClick: _cache[280] || (_cache[280] = (...args) => (_ctx.openBackup && _ctx.openBackup(...args)))
                          }, _toDisplayString(_ctx.t('🔒 Download all data')), 1 /* TEXT */),
                          _createElementVNode("button", {
                            type: "button",
                            class: "btn sm",
                            onClick: _cache[281] || (_cache[281] = (...args) => (_ctx.openRestore && _ctx.openRestore(...args)))
                          }, _toDisplayString(_ctx.t('♻ Restore from backup')), 1 /* TEXT */)
                        ])
                      ], 512 /* NEED_PATCH */), [
                        [_vShow, _ctx.settingsTab === 'backup']
                      ])
                    ]),
                    _createElementVNode("div", _hoisted_1007, [
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[282] || (_cache[282] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn primary",
                        onClick: _cache[283] || (_cache[283] = (...args) => (_ctx.saveSettings && _ctx.saveSettings(...args)))
                      }, _toDisplayString(_ctx.t('Save')), 1 /* TEXT */)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" 作成時：保存フォルダ名が他コレクションと衝突（そのまま使う／連番を付ける） "),
            (_ctx.modal && _ctx.modal.type==='folderConflict')
              ? (_openBlock(), _createElementBlock("div", {
                  key: 24,
                  class: "modal-mask",
                  onClick: _cache[288] || (_cache[288] = _withModifiers($event => (_ctx.cancelFolderConflict()), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_1008, [
                    _createElementVNode("div", _hoisted_1009, [
                      _createElementVNode("h3", null, "📁 " + _toDisplayString(_ctx.t('Folder name already in use')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[284] || (_cache[284] = $event => (_ctx.cancelFolderConflict()))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_1010, [
                      _createElementVNode("p", _hoisted_1011, _toDisplayString(_ctx.t('Another collection already uses a folder with this name. Use the same folder? Choosing No creates it with a number added.')), 1 /* TEXT */),
                      (_ctx.pendingCreate)
                        ? (_openBlock(), _createElementBlock("p", _hoisted_1012, "📁 " + _toDisplayString(_ctx.pendingCreate.folder), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_1013, [
                      _createElementVNode("button", {
                        class: "btn",
                        disabled: _ctx.busy,
                        onClick: _cache[285] || (_cache[285] = $event => (_ctx.cancelFolderConflict()))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_1014),
                      _createElementVNode("button", {
                        class: "btn",
                        disabled: _ctx.busy,
                        onClick: _cache[286] || (_cache[286] = $event => (_ctx.resolveFolderConflict(false)))
                      }, _toDisplayString(_ctx.t('No')), 9 /* TEXT, PROPS */, _hoisted_1015),
                      _createElementVNode("button", {
                        class: "btn primary",
                        disabled: _ctx.busy,
                        onClick: _cache[287] || (_cache[287] = $event => (_ctx.resolveFolderConflict(true)))
                      }, _toDisplayString(_ctx.t('Yes')), 9 /* TEXT, PROPS */, _hoisted_1016)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" コレクション削除の確認（保存フォルダも消すか尋ねる／既定は消さない） "),
            (_ctx.modal && _ctx.modal.type==='delColl' && _ctx.current)
              ? (_openBlock(), _createElementBlock("div", {
                  key: 25,
                  class: "modal-mask",
                  onClick: _cache[293] || (_cache[293] = _withModifiers($event => (!_ctx.modal.busy && (_ctx.modal=null)), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_1017, [
                    _createElementVNode("div", _hoisted_1018, [
                      _createElementVNode("h3", null, "🗑 " + _toDisplayString(_ctx.t('Delete collection')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        disabled: _ctx.modal.busy,
                        onClick: _cache[289] || (_cache[289] = $event => (_ctx.modal=null))
                      }, "✕", 8 /* PROPS */, _hoisted_1019)
                    ]),
                    _createElementVNode("div", _hoisted_1020, [
                      _createElementVNode("p", _hoisted_1021, _toDisplayString(_ctx.t('Delete the collection “{name}” and all its records. Are you sure?', { name: _ctx.current.name })), 1 /* TEXT */),
                      (_ctx.current.files_folder)
                        ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                            (!_ctx.current.folder_shared)
                              ? (_openBlock(), _createElementBlock("label", _hoisted_1022, [
                                  _withDirectives(_createElementVNode("input", {
                                    type: "checkbox",
                                    "onUpdate:modelValue": _cache[290] || (_cache[290] = $event => ((_ctx.modal.deleteFolder) = $event))
                                  }, null, 512 /* NEED_PATCH */), [
                                    [_vModelCheckbox, _ctx.modal.deleteFolder]
                                  ]),
                                  _createElementVNode("span", null, [
                                    _createTextVNode(_toDisplayString(_ctx.t('Also delete this collection’s save folder')), 1 /* TEXT */),
                                    _hoisted_1023,
                                    _createElementVNode("span", _hoisted_1024, "📁 " + _toDisplayString(_ctx.current.files_folder), 1 /* TEXT */)
                                  ])
                                ]))
                              : (_openBlock(), _createElementBlock("p", _hoisted_1025, [
                                  _createTextVNode("📁 " + _toDisplayString(_ctx.current.files_folder), 1 /* TEXT */),
                                  _hoisted_1026,
                                  _createTextVNode(_toDisplayString(_ctx.t('The save folder is used by another collection, so it is not deleted. Delete it manually if you need to.')), 1 /* TEXT */)
                                ]))
                          ], 64 /* STABLE_FRAGMENT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.modal.deleteFolder && _ctx.modal.folderHasData)
                        ? (_openBlock(), _createElementBlock("p", _hoisted_1027, _toDisplayString(_ctx.t('The saved data will be moved to the trash.')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_1028, [
                      _createElementVNode("button", {
                        class: "btn",
                        disabled: _ctx.modal.busy,
                        onClick: _cache[291] || (_cache[291] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_1029),
                      _createElementVNode("button", {
                        class: "btn danger",
                        disabled: _ctx.modal.busy,
                        onClick: _cache[292] || (_cache[292] = (...args) => (_ctx.doDeleteCollection && _ctx.doDeleteCollection(...args)))
                      }, _toDisplayString(_ctx.t('Delete')), 9 /* TEXT, PROPS */, _hoisted_1030)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" スナップショット（コレクション単位の変更履歴） "),
            _createCommentVNode(" Versions of a collection, by session (owner, 2026-09-29) "),
            (_ctx.sessVers.open)
              ? (_openBlock(), _createElementBlock("div", {
                  key: 26,
                  class: "modal-mask",
                  onClick: _cache[295] || (_cache[295] = _withModifiers($event => (_ctx.sessVers.open=false), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_1031, [
                    _createElementVNode("div", _hoisted_1032, [
                      _createElementVNode("h3", null, [
                        _createTextVNode("🗂 " + _toDisplayString(_ctx.t('Versions')), 1 /* TEXT */),
                        (_ctx.current)
                          ? (_openBlock(), _createElementBlock("span", _hoisted_1033, " — " + _toDisplayString(_ctx.current.icon) + " " + _toDisplayString(_ctx.current.name), 1 /* TEXT */))
                          : _createCommentVNode("v-if", true)
                      ]),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[294] || (_cache[294] = $event => (_ctx.sessVers.open=false))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_1034, [
                      (!_ctx.sessVers.list.length)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1035, [
                            _createElementVNode("p", null, _toDisplayString(_ctx.t('No versions yet. One begins when a record is changed or deleted.')), 1 /* TEXT */)
                          ]))
                        : (_openBlock(), _createElementBlock("div", _hoisted_1036, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.sessVers.list, (v) => {
                              return (_openBlock(), _createElementBlock("div", {
                                key: v.id,
                                class: "hist-row"
                              }, [
                                _createElementVNode("span", _hoisted_1037, _toDisplayString(_ctx.fmtHistTime(v.started_at)) + " – " + _toDisplayString(_ctx.fmtHistTime(v.updated_at)), 1 /* TEXT */),
                                _createElementVNode("span", _hoisted_1038, [
                                  _createTextVNode(_toDisplayString(_ctx.t('Changed {c} · deleted {d} · added {a}', { c: v.changed, d: v.deleted, a: v.added })), 1 /* TEXT */),
                                  (v.fields)
                                    ? (_openBlock(), _createElementBlock("span", _hoisted_1039, " · " + _toDisplayString(_ctx.t('Fields changed')), 1 /* TEXT */))
                                    : _createCommentVNode("v-if", true),
                                  _createTextVNode(),
                                  (v.current)
                                    ? (_openBlock(), _createElementBlock("span", _hoisted_1040, _toDisplayString(_ctx.t('This session')), 1 /* TEXT */))
                                    : _createCommentVNode("v-if", true)
                                ]),
                                _createElementVNode("button", {
                                  class: "btn xs",
                                  disabled: _ctx.busy,
                                  onClick: $event => (_ctx.restoreSessVersion(v))
                                }, "↶ " + _toDisplayString(_ctx.t('Back to before this')), 9 /* TEXT, PROPS */, _hoisted_1041)
                              ]))
                            }), 128 /* KEYED_FRAGMENT */))
                          ]))
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            (_ctx.modal && _ctx.modal.type==='history')
              ? (_openBlock(), _createElementBlock("div", {
                  key: 27,
                  class: "modal-mask",
                  onClick: _cache[299] || (_cache[299] = _withModifiers($event => (_ctx.modal=null), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_1042, [
                    _createElementVNode("div", _hoisted_1043, [
                      _createElementVNode("h3", null, [
                        _createTextVNode("🕐 " + _toDisplayString(_ctx.t('Snapshots')), 1 /* TEXT */),
                        (_ctx.current)
                          ? (_openBlock(), _createElementBlock("span", _hoisted_1044, " — " + _toDisplayString(_ctx.current.icon) + " " + _toDisplayString(_ctx.current.name), 1 /* TEXT */))
                          : _createCommentVNode("v-if", true)
                      ]),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[296] || (_cache[296] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_1045, [
                      _createElementVNode("div", _hoisted_1046, [
                        _createElementVNode("button", {
                          class: "btn sm",
                          disabled: !_ctx.undoTop || _ctx.busy,
                          onClick: _cache[297] || (_cache[297] = (...args) => (_ctx.doUndo && _ctx.doUndo(...args)))
                        }, "↶ " + _toDisplayString(_ctx.t('Undo last change')), 9 /* TEXT, PROPS */, _hoisted_1047),
                        _hoisted_1048,
                        (_ctx.history.length)
                          ? (_openBlock(), _createElementBlock("button", {
                              key: 0,
                              class: "btn sm danger",
                              onClick: _cache[298] || (_cache[298] = (...args) => (_ctx.clearHistoryConfirm && _ctx.clearHistoryConfirm(...args)))
                            }, _toDisplayString(_ctx.t('Clear snapshots')), 1 /* TEXT */))
                          : _createCommentVNode("v-if", true)
                      ]),
                      _createElementVNode("div", _hoisted_1049, _toDisplayString(_ctx.t('Newest first. “Restore to here” undoes that change and every change above it.')), 1 /* TEXT */),
                      (!_ctx.history.length)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1050, [
                            _createElementVNode("p", null, _toDisplayString(_ctx.t('No snapshots recorded yet.')), 1 /* TEXT */)
                          ]))
                        : (_openBlock(), _createElementBlock("div", _hoisted_1051, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.historyGroups, (g) => {
                              return (_openBlock(), _createElementBlock("div", {
                                key: g.key,
                                class: _normalizeClass(["hist-row hist-snap", {done: g.undone}]),
                                title: _ctx.snapDetail(g.head)
                              }, [
                                _createElementVNode("span", _hoisted_1053, _toDisplayString(_ctx.snapIcon(g.head.op)), 1 /* TEXT */),
                                _createElementVNode("div", _hoisted_1054, [
                                  _createElementVNode("div", _hoisted_1055, [
                                    _createElementVNode("span", _hoisted_1056, _toDisplayString(_ctx.snapOpLabel(g.head.op)), 1 /* TEXT */),
                                    _createElementVNode("span", _hoisted_1057, _toDisplayString(_ctx.snapTarget(g)), 1 /* TEXT */),
                                    _createElementVNode("span", _hoisted_1058, _toDisplayString(_ctx.fmtHistTime(g.head.created_at)), 1 /* TEXT */)
                                  ]),
                                  (_ctx.snapLines(g).length)
                                    ? (_openBlock(), _createElementBlock("ul", _hoisted_1059, [
                                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.snapLines(g), (ln, i) => {
                                          return (_openBlock(), _createElementBlock("li", {
                                            key: i,
                                            class: _normalizeClass(ln.cls)
                                          }, _toDisplayString(ln.text), 3 /* TEXT, CLASS */))
                                        }), 128 /* KEYED_FRAGMENT */))
                                      ]))
                                    : _createCommentVNode("v-if", true)
                                ]),
                                (g.undone)
                                  ? (_openBlock(), _createElementBlock("span", _hoisted_1060, _toDisplayString(_ctx.t('undone')), 1 /* TEXT */))
                                  : (_openBlock(), _createElementBlock("button", {
                                      key: 1,
                                      class: "btn xs",
                                      disabled: _ctx.busy,
                                      onClick: $event => (_ctx.restoreTo(g.last)),
                                      title: _ctx.t('Undo this change and everything newer')
                                    }, "↶ " + _toDisplayString(_ctx.t('Restore to here')), 9 /* TEXT, PROPS */, _hoisted_1061))
                              ], 10 /* CLASS, PROPS */, _hoisted_1052))
                            }), 128 /* KEYED_FRAGMENT */))
                          ]))
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" 全データのバックアップ "),
            (_ctx.modal && _ctx.modal.type==='backup')
              ? (_openBlock(), _createElementBlock("div", _hoisted_1062, [
                  _createElementVNode("div", _hoisted_1063, [
                    _createElementVNode("div", _hoisted_1064, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('🔒 Download all data')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        disabled: _ctx.backupForm.busy,
                        onClick: _cache[300] || (_cache[300] = $event => (_ctx.modal=null))
                      }, "✕", 8 /* PROPS */, _hoisted_1065)
                    ]),
                    _createElementVNode("form", {
                      class: "modal-body",
                      onSubmit: _cache[305] || (_cache[305] = _withModifiers((...args) => (_ctx.doBackup && _ctx.doBackup(...args)), ["prevent"]))
                    }, [
                      (!_ctx.backupForm.own)
                        ? (_openBlock(), _createElementBlock("p", _hoisted_1066, _toDisplayString(_ctx.t('Enter your login password. The archive (ZIP) is encrypted with the same password.')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("div", _hoisted_1067, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Login password')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[301] || (_cache[301] = $event => ((_ctx.backupForm.password) = $event)),
                          autocomplete: "current-password",
                          autofocus: ""
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.backupForm.password]
                        ])
                      ]),
                      _createElementVNode("label", _hoisted_1068, [
                        _withDirectives(_createElementVNode("input", {
                          type: "checkbox",
                          "onUpdate:modelValue": _cache[302] || (_cache[302] = $event => ((_ctx.backupForm.own) = $event))
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelCheckbox, _ctx.backupForm.own]
                        ]),
                        _createTextVNode(" " + _toDisplayString(_ctx.t('Give the archive a password of its own')), 1 /* TEXT */)
                      ]),
                      (_ctx.backupForm.own)
                        ? (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                            _createElementVNode("div", _hoisted_1069, [
                              _createElementVNode("label", null, _toDisplayString(_ctx.t('Archive password')), 1 /* TEXT */),
                              _withDirectives(_createElementVNode("input", {
                                type: "password",
                                "onUpdate:modelValue": _cache[303] || (_cache[303] = $event => ((_ctx.backupForm.archive) = $event)),
                                autocomplete: "new-password"
                              }, null, 512 /* NEED_PATCH */), [
                                [_vModelText, _ctx.backupForm.archive]
                              ])
                            ]),
                            _createElementVNode("div", _hoisted_1070, [
                              _createElementVNode("label", null, _toDisplayString(_ctx.t('Archive password (again)')), 1 /* TEXT */),
                              _withDirectives(_createElementVNode("input", {
                                type: "password",
                                "onUpdate:modelValue": _cache[304] || (_cache[304] = $event => ((_ctx.backupForm.archive2) = $event)),
                                autocomplete: "new-password"
                              }, null, 512 /* NEED_PATCH */), [
                                [_vModelText, _ctx.backupForm.archive2]
                              ])
                            ]),
                            _createElementVNode("p", _hoisted_1071, _toDisplayString(_ctx.t('Keep this password safe: the archive cannot be opened without it.')), 1 /* TEXT */)
                          ], 64 /* STABLE_FRAGMENT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.backupForm.err)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1072, _toDisplayString(_ctx.backupForm.err), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.backupForm.busy)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1073, _toDisplayString(_ctx.t('Creating…')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ], 32 /* NEED_HYDRATION */),
                    _createElementVNode("div", _hoisted_1074, [
                      _createElementVNode("button", {
                        class: "btn",
                        disabled: _ctx.backupForm.busy,
                        onClick: _cache[306] || (_cache[306] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_1075),
                      _createElementVNode("button", {
                        class: "btn primary",
                        disabled: _ctx.backupForm.busy,
                        onClick: _cache[307] || (_cache[307] = (...args) => (_ctx.doBackup && _ctx.doBackup(...args)))
                      }, _toDisplayString(_ctx.t('Download')), 9 /* TEXT, PROPS */, _hoisted_1076)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" バックアップから復元 "),
            (_ctx.modal && _ctx.modal.type==='restore')
              ? (_openBlock(), _createElementBlock("div", _hoisted_1077, [
                  _createElementVNode("div", _hoisted_1078, [
                    _createElementVNode("div", _hoisted_1079, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('♻ Restore from backup')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        disabled: _ctx.restoreForm.busy,
                        onClick: _cache[308] || (_cache[308] = $event => (_ctx.modal=null))
                      }, "✕", 8 /* PROPS */, _hoisted_1080)
                    ]),
                    _createElementVNode("div", _hoisted_1081, [
                      _createElementVNode("label", _hoisted_1082, [
                        _createElementVNode("input", {
                          type: "file",
                          accept: ".zip",
                          onChange: _cache[309] || (_cache[309] = (...args) => (_ctx.onRestoreFile && _ctx.onRestoreFile(...args)))
                        }, null, 32 /* NEED_HYDRATION */),
                        _createElementVNode("span", _hoisted_1083, _toDisplayString(_ctx.t('📄 Choose file')), 1 /* TEXT */),
                        _createElementVNode("span", _hoisted_1084, _toDisplayString(_ctx.restoreForm.fileName || _ctx.t('Backup file (.zip)')), 1 /* TEXT */)
                      ]),
                      _createElementVNode("div", _hoisted_1085, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Login password')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[310] || (_cache[310] = $event => ((_ctx.restoreForm.password) = $event)),
                          autocomplete: "current-password"
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.restoreForm.password]
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_1086, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Archive password (if it has one of its own)')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[311] || (_cache[311] = $event => ((_ctx.restoreForm.archive) = $event)),
                          autocomplete: "off"
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.restoreForm.archive]
                        ]),
                        _createElementVNode("div", _hoisted_1087, _toDisplayString(_ctx.t('Leave empty if the archive was made with your login password.')), 1 /* TEXT */)
                      ]),
                      _createElementVNode("div", _hoisted_1088, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Restore method')), 1 /* TEXT */),
                        _createElementVNode("div", _hoisted_1089, [
                          _createElementVNode("label", null, [
                            _withDirectives(_createElementVNode("input", {
                              type: "radio",
                              value: "overwrite",
                              "onUpdate:modelValue": _cache[312] || (_cache[312] = $event => ((_ctx.restoreForm.mode) = $event))
                            }, null, 512 /* NEED_PATCH */), [
                              [_vModelRadio, _ctx.restoreForm.mode]
                            ]),
                            _createTextVNode(" " + _toDisplayString(_ctx.t('Overwrite (delete and replace existing data)')), 1 /* TEXT */)
                          ]),
                          _createElementVNode("label", null, [
                            _withDirectives(_createElementVNode("input", {
                              type: "radio",
                              value: "merge",
                              "onUpdate:modelValue": _cache[313] || (_cache[313] = $event => ((_ctx.restoreForm.mode) = $event))
                            }, null, 512 /* NEED_PATCH */), [
                              [_vModelRadio, _ctx.restoreForm.mode]
                            ]),
                            _createTextVNode(" " + _toDisplayString(_ctx.t('Merge (import only non-duplicate records)')), 1 /* TEXT */)
                          ]),
                          _createElementVNode("label", null, [
                            _withDirectives(_createElementVNode("input", {
                              type: "radio",
                              value: "add",
                              "onUpdate:modelValue": _cache[314] || (_cache[314] = $event => ((_ctx.restoreForm.mode) = $event))
                            }, null, 512 /* NEED_PATCH */), [
                              [_vModelRadio, _ctx.restoreForm.mode]
                            ]),
                            _createTextVNode(" " + _toDisplayString(_ctx.t('Add (as new collections)')), 1 /* TEXT */)
                          ])
                        ])
                      ]),
                      (_ctx.restoreForm.mode==='overwrite')
                        ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                            _createElementVNode("p", _hoisted_1090, _toDisplayString(_ctx.t('⚠️ Overwriting replaces ALL existing data (collections, records, settings).')), 1 /* TEXT */),
                            _createElementVNode("label", _hoisted_1091, [
                              _withDirectives(_createElementVNode("input", {
                                type: "checkbox",
                                "onUpdate:modelValue": _cache[315] || (_cache[315] = $event => ((_ctx.restoreForm.confirm) = $event))
                              }, null, 512 /* NEED_PATCH */), [
                                [_vModelCheckbox, _ctx.restoreForm.confirm]
                              ]),
                              _createTextVNode(" " + _toDisplayString(_ctx.t('I understand the above and confirm the restore')), 1 /* TEXT */)
                            ])
                          ], 64 /* STABLE_FRAGMENT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.restoreForm.err)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1092, _toDisplayString(_ctx.restoreForm.err), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.restoreForm.busy)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1093, _toDisplayString(_ctx.t('Restoring…')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_1094, [
                      _createElementVNode("button", {
                        class: "btn",
                        disabled: _ctx.restoreForm.busy,
                        onClick: _cache[316] || (_cache[316] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_1095),
                      _createElementVNode("button", {
                        class: _normalizeClass(["btn", _ctx.restoreForm.mode==='overwrite' ? 'danger' : 'primary']),
                        disabled: _ctx.restoreForm.busy || (_ctx.restoreForm.mode==='overwrite' && !_ctx.restoreForm.confirm),
                        onClick: _cache[317] || (_cache[317] = (...args) => (_ctx.doRestore && _ctx.doRestore(...args)))
                      }, _toDisplayString(_ctx.t('Restore')), 11 /* TEXT, CLASS, PROPS */, _hoisted_1096)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" 暗号化を有効にする "),
            (_ctx.modal && _ctx.modal.type==='encSetup')
              ? (_openBlock(), _createElementBlock("div", _hoisted_1097, [
                  _createElementVNode("div", _hoisted_1098, [
                    _createElementVNode("div", _hoisted_1099, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('🔒 Enable encryption')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        disabled: _ctx.encForm.busy,
                        onClick: _cache[318] || (_cache[318] = $event => (_ctx.modal=null))
                      }, "✕", 8 /* PROPS */, _hoisted_1100)
                    ]),
                    _createElementVNode("div", _hoisted_1101, [
                      _createElementVNode("p", _hoisted_1102, [
                        _createTextVNode(_toDisplayString(_ctx.t('Secret fields (passwords, PINs, card numbers, etc.) are encrypted with the ')), 1 /* TEXT */),
                        _createElementVNode("b", null, _toDisplayString(_ctx.t('Master key')), 1 /* TEXT */),
                        _createTextVNode(_toDisplayString(_ctx.t(' you enter on this device. The master key is never given to the server or the administrator. Names, URLs, etc. are not encrypted (for search and sorting).')), 1 /* TEXT */)
                      ]),
                      _createElementVNode("p", _hoisted_1103, [
                        _createTextVNode("⚠️ " + _toDisplayString(_ctx.t('If you forget the master key, your encrypted secret fields ')), 1 /* TEXT */),
                        _createElementVNode("b", null, _toDisplayString(_ctx.t('can never be recovered')), 1 /* TEXT */),
                        _createTextVNode(_toDisplayString(_ctx.t('. Be sure to keep it somewhere safe.')), 1 /* TEXT */)
                      ]),
                      _createElementVNode("div", _hoisted_1104, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Master key (8+ characters)')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[319] || (_cache[319] = $event => ((_ctx.encForm.next) = $event)),
                          autocomplete: "new-password"
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.encForm.next]
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_1105, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Enter it again to confirm')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[320] || (_cache[320] = $event => ((_ctx.encForm.next2) = $event)),
                          autocomplete: "new-password"
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.encForm.next2]
                        ])
                      ]),
                      _createElementVNode("label", _hoisted_1106, [
                        _withDirectives(_createElementVNode("input", {
                          type: "checkbox",
                          "onUpdate:modelValue": _cache[321] || (_cache[321] = $event => ((_ctx.encForm.remember) = $event))
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelCheckbox, _ctx.encForm.remember]
                        ]),
                        _createTextVNode(" " + _toDisplayString(_ctx.t('Remember on this device (no re-entry until logout)')), 1 /* TEXT */)
                      ]),
                      (_ctx.encForm.err)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1107, _toDisplayString(_ctx.encForm.err), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.encForm.busy)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1108, _toDisplayString(_ctx.t('Encrypting…')) + " " + _toDisplayString(_ctx.encForm.progress) + _toDisplayString(_ctx.t('(please do not close the page)')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_1109, [
                      _createElementVNode("button", {
                        class: "btn",
                        disabled: _ctx.encForm.busy,
                        onClick: _cache[322] || (_cache[322] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_1110),
                      _createElementVNode("button", {
                        class: "btn primary",
                        disabled: _ctx.encForm.busy,
                        onClick: _cache[323] || (_cache[323] = (...args) => (_ctx.enableEncryption && _ctx.enableEncryption(...args)))
                      }, _toDisplayString(_ctx.t('Enable and encrypt')), 9 /* TEXT, PROPS */, _hoisted_1111)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" マスターキー変更 "),
            (_ctx.modal && _ctx.modal.type==='encChange')
              ? (_openBlock(), _createElementBlock("div", _hoisted_1112, [
                  _createElementVNode("div", _hoisted_1113, [
                    _createElementVNode("div", _hoisted_1114, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('🔑 Change master key')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        disabled: _ctx.encForm.busy,
                        onClick: _cache[324] || (_cache[324] = $event => (_ctx.modal=null))
                      }, "✕", 8 /* PROPS */, _hoisted_1115)
                    ]),
                    _createElementVNode("div", _hoisted_1116, [
                      _createElementVNode("p", _hoisted_1117, _toDisplayString(_ctx.t('All secret fields are re-encrypted with the new master key. Please do not close the page while this runs.')), 1 /* TEXT */),
                      _createElementVNode("div", _hoisted_1118, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Current master key')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[325] || (_cache[325] = $event => ((_ctx.encForm.cur) = $event)),
                          autocomplete: "off"
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.encForm.cur]
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_1119, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('New master key (8+ characters)')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[326] || (_cache[326] = $event => ((_ctx.encForm.next) = $event)),
                          autocomplete: "new-password"
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.encForm.next]
                        ])
                      ]),
                      _createElementVNode("div", _hoisted_1120, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Enter it again to confirm')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[327] || (_cache[327] = $event => ((_ctx.encForm.next2) = $event)),
                          autocomplete: "new-password"
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.encForm.next2]
                        ])
                      ]),
                      (_ctx.encForm.err)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1121, _toDisplayString(_ctx.encForm.err), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.encForm.busy)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1122, _toDisplayString(_ctx.t('Re-encrypting…')) + " " + _toDisplayString(_ctx.encForm.progress), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_1123, [
                      _createElementVNode("button", {
                        class: "btn",
                        disabled: _ctx.encForm.busy,
                        onClick: _cache[328] || (_cache[328] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_1124),
                      _createElementVNode("button", {
                        class: "btn primary",
                        disabled: _ctx.encForm.busy,
                        onClick: _cache[329] || (_cache[329] = (...args) => (_ctx.changeMasterKey && _ctx.changeMasterKey(...args)))
                      }, _toDisplayString(_ctx.t('Change')), 9 /* TEXT, PROPS */, _hoisted_1125)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" マスターパスワード削除（平文化して暗号化を解除） "),
            (_ctx.modal && _ctx.modal.type==='encRemove')
              ? (_openBlock(), _createElementBlock("div", _hoisted_1126, [
                  _createElementVNode("div", _hoisted_1127, [
                    _createElementVNode("div", _hoisted_1128, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('🗝️ Remove master key')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        disabled: _ctx.encForm.busy,
                        onClick: _cache[330] || (_cache[330] = $event => (_ctx.modal=null))
                      }, "✕", 8 /* PROPS */, _hoisted_1129)
                    ]),
                    _createElementVNode("div", _hoisted_1130, [
                      _createElementVNode("p", _hoisted_1131, _toDisplayString(_ctx.t('All secret fields are decrypted and saved back as plain text, then encryption is turned off. Enter your current master key to continue.')), 1 /* TEXT */),
                      _createElementVNode("p", _hoisted_1132, "⚠️ " + _toDisplayString(_ctx.t('After this, secret fields are stored in plain text and become readable by the server and the administrator.')), 1 /* TEXT */),
                      _createElementVNode("div", _hoisted_1133, [
                        _createElementVNode("label", null, _toDisplayString(_ctx.t('Current master key')), 1 /* TEXT */),
                        _withDirectives(_createElementVNode("input", {
                          type: "password",
                          "onUpdate:modelValue": _cache[331] || (_cache[331] = $event => ((_ctx.encForm.cur) = $event)),
                          autocomplete: "off"
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelText, _ctx.encForm.cur]
                        ])
                      ]),
                      (_ctx.encForm.err)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1134, _toDisplayString(_ctx.encForm.err), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true),
                      (_ctx.encForm.busy)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1135, _toDisplayString(_ctx.t('Decrypting…')) + " " + _toDisplayString(_ctx.encForm.progress), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ]),
                    _createElementVNode("div", _hoisted_1136, [
                      _createElementVNode("button", {
                        class: "btn",
                        disabled: _ctx.encForm.busy,
                        onClick: _cache[332] || (_cache[332] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_1137),
                      _createElementVNode("button", {
                        class: "btn danger",
                        disabled: _ctx.encForm.busy,
                        onClick: _cache[333] || (_cache[333] = (...args) => (_ctx.removeEncryption && _ctx.removeEncryption(...args)))
                      }, _toDisplayString(_ctx.t('Remove and decrypt')), 9 /* TEXT, PROPS */, _hoisted_1138)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" 一括削除（厳重確認） "),
            (_ctx.modal && _ctx.modal.type==='bulkDelete')
              ? (_openBlock(), _createElementBlock("div", {
                  key: 33,
                  class: "modal-mask",
                  onClick: _cache[338] || (_cache[338] = _withModifiers($event => (_ctx.modal=null), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_1139, [
                    _createElementVNode("div", _hoisted_1140, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('⚠️ Delete records')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[334] || (_cache[334] = $event => (_ctx.modal=null))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_1141, [
                      _createElementVNode("p", _hoisted_1142, _toDisplayString(_ctx.tn('Permanently delete the {n} selected records.', _ctx.selectedIds.length, 'Permanently delete the {n} selected record.')), 1 /* TEXT */),
                      _createElementVNode("p", _hoisted_1143, _toDisplayString(_ctx.t('This action cannot be undone. Deleted data cannot be recovered.')), 1 /* TEXT */),
                      _createElementVNode("label", _hoisted_1144, [
                        _withDirectives(_createElementVNode("input", {
                          type: "checkbox",
                          "onUpdate:modelValue": _cache[335] || (_cache[335] = $event => ((_ctx.delConfirm) = $event))
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelCheckbox, _ctx.delConfirm]
                        ]),
                        _createTextVNode(" " + _toDisplayString(_ctx.t('I understand the above and confirm the deletion')), 1 /* TEXT */)
                      ])
                    ]),
                    _createElementVNode("div", _hoisted_1145, [
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[336] || (_cache[336] = $event => (_ctx.modal=null))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn danger",
                        disabled: !_ctx.delConfirm || _ctx.busy,
                        onClick: _cache[337] || (_cache[337] = (...args) => (_ctx.commitBulkDelete && _ctx.commitBulkDelete(...args)))
                      }, _toDisplayString(_ctx.tn('Delete {n} items', _ctx.selectedIds.length, 'Delete {n} item')), 9 /* TEXT, PROPS */, _hoisted_1146)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" 項目変更でデータ削除が発生する場合の厳重確認 "),
            (_ctx.modal && _ctx.modal.type==='schemaMigrate' && _ctx.schemaPlan)
              ? (_openBlock(), _createElementBlock("div", {
                  key: 34,
                  class: "modal-mask",
                  onClick: _cache[343] || (_cache[343] = _withModifiers((...args) => (_ctx.cancelSchemaMigrate && _ctx.cancelSchemaMigrate(...args)), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_1147, [
                    _createElementVNode("div", _hoisted_1148, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('⚠️ This change will delete data')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[339] || (_cache[339] = (...args) => (_ctx.cancelSchemaMigrate && _ctx.cancelSchemaMigrate(...args)))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_1149, [
                      _createElementVNode("p", _hoisted_1150, _toDisplayString(_ctx.t('Saving these field changes will delete the following existing data:')), 1 /* TEXT */),
                      _createElementVNode("ul", _hoisted_1151, [
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.schemaPlan.destructive, (l, i) => {
                          return (_openBlock(), _createElementBlock("li", {
                            key: i,
                            style: {"margin":"3px 0"}
                          }, _toDisplayString(l), 1 /* TEXT */))
                        }), 128 /* KEYED_FRAGMENT */))
                      ]),
                      _createElementVNode("p", _hoisted_1152, _toDisplayString(_ctx.t('This action cannot be undone. Deleted data cannot be recovered.')), 1 /* TEXT */),
                      (_ctx.schemaPlan.safe.length)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1153, [
                            _createTextVNode(_toDisplayString(_ctx.t('The following non-destructive changes will also be applied:')) + " ", 1 /* TEXT */),
                            _createElementVNode("ul", _hoisted_1154, [
                              (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.schemaPlan.safe, (l, i) => {
                                return (_openBlock(), _createElementBlock("li", {
                                  key: 's'+i,
                                  style: {"margin":"3px 0"}
                                }, _toDisplayString(l), 1 /* TEXT */))
                              }), 128 /* KEYED_FRAGMENT */))
                            ])
                          ]))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("label", _hoisted_1155, [
                        _withDirectives(_createElementVNode("input", {
                          type: "checkbox",
                          "onUpdate:modelValue": _cache[340] || (_cache[340] = $event => ((_ctx.schemaAck) = $event))
                        }, null, 512 /* NEED_PATCH */), [
                          [_vModelCheckbox, _ctx.schemaAck]
                        ]),
                        _createTextVNode(" " + _toDisplayString(_ctx.t('I understand the above and confirm the deletion')), 1 /* TEXT */)
                      ])
                    ]),
                    _createElementVNode("div", _hoisted_1156, [
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[341] || (_cache[341] = (...args) => (_ctx.cancelSchemaMigrate && _ctx.cancelSchemaMigrate(...args)))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn danger",
                        disabled: !_ctx.schemaAck || _ctx.busy,
                        onClick: _cache[342] || (_cache[342] = (...args) => (_ctx.confirmSchemaMigrate && _ctx.confirmSchemaMigrate(...args)))
                      }, _toDisplayString(_ctx.t('Delete and save')), 9 /* TEXT, PROPS */, _hoisted_1157)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" 画像トリミング "),
            (_ctx.cropper.open)
              ? (_openBlock(), _createElementBlock("div", {
                  key: 35,
                  class: "modal-mask cropper-mask",
                  onClick: _cache[352] || (_cache[352] = _withModifiers($event => (_ctx.cropper.open=false), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_1158, [
                    _createElementVNode("div", _hoisted_1159, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('✂ Crop image')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[344] || (_cache[344] = $event => (_ctx.cropper.open=false))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_1160, [
                      _createElementVNode("p", _hoisted_1161, _toDisplayString(_ctx.t('Drag the box to move, drag a corner to resize.')) + _toDisplayString(_ctx.cropper.ratioLabel==='free' ? _ctx.t('Free ratio') : _ctx.t('Ratio {r}', {r: _ctx.cropper.ratioLabel})) + " " + _toDisplayString(_ctx.t('/ Output width {w}px', {w: _ctx.cropper.out})), 1 /* TEXT */),
                      _createElementVNode("div", {
                        class: "crop-stage",
                        style: _normalizeStyle({width: _ctx.cropper.dispW+'px', height: _ctx.cropper.dispH+'px'})
                      }, [
                        _createElementVNode("img", {
                          src: _ctx.cropper.src,
                          class: "crop-img",
                          draggable: "false",
                          style: _normalizeStyle({width: _ctx.cropper.dispW+'px', height: _ctx.cropper.dispH+'px'})
                        }, null, 12 /* STYLE, PROPS */, _hoisted_1162),
                        _createElementVNode("div", {
                          class: "crop-box",
                          style: _normalizeStyle({left:_ctx.cropper.box.x+'px', top:_ctx.cropper.box.y+'px', width:_ctx.cropper.box.w+'px', height:_ctx.cropper.box.h+'px'}),
                          onPointerdown: _cache[349] || (_cache[349] = _withModifiers($event => (_ctx.cropDown($event,'move',null)), ["prevent"]))
                        }, [
                          _createElementVNode("span", {
                            class: "crop-h tl",
                            onPointerdown: _cache[345] || (_cache[345] = _withModifiers($event => (_ctx.cropDown($event,'resize','tl')), ["prevent","stop"]))
                          }, null, 32 /* NEED_HYDRATION */),
                          _createElementVNode("span", {
                            class: "crop-h tr",
                            onPointerdown: _cache[346] || (_cache[346] = _withModifiers($event => (_ctx.cropDown($event,'resize','tr')), ["prevent","stop"]))
                          }, null, 32 /* NEED_HYDRATION */),
                          _createElementVNode("span", {
                            class: "crop-h bl",
                            onPointerdown: _cache[347] || (_cache[347] = _withModifiers($event => (_ctx.cropDown($event,'resize','bl')), ["prevent","stop"]))
                          }, null, 32 /* NEED_HYDRATION */),
                          _createElementVNode("span", {
                            class: "crop-h br",
                            onPointerdown: _cache[348] || (_cache[348] = _withModifiers($event => (_ctx.cropDown($event,'resize','br')), ["prevent","stop"]))
                          }, null, 32 /* NEED_HYDRATION */)
                        ], 36 /* STYLE, NEED_HYDRATION */)
                      ], 4 /* STYLE */)
                    ]),
                    _createElementVNode("div", _hoisted_1163, [
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[350] || (_cache[350] = $event => (_ctx.cropper.open=false))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn primary",
                        disabled: _ctx.cropper.busy,
                        onClick: _cache[351] || (_cache[351] = (...args) => (_ctx.confirmCrop && _ctx.confirmCrop(...args)))
                      }, _toDisplayString(_ctx.t('Crop and use')), 9 /* TEXT, PROPS */, _hoisted_1164)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" ノート選択（Notesアプリ連携） "),
            (_ctx.notePicker.open)
              ? (_openBlock(), _createElementBlock("div", {
                  key: 36,
                  class: "modal-mask cropper-mask",
                  onClick: _cache[356] || (_cache[356] = _withModifiers($event => (_ctx.notePicker.open=false), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_1165, [
                    _createElementVNode("div", _hoisted_1166, [
                      _createElementVNode("h3", null, _toDisplayString(_ctx.t('📝 Attach a note')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[353] || (_cache[353] = $event => (_ctx.notePicker.open=false))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_1167, [
                      (_ctx.notePicker.loading)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1168, [
                            _createElementVNode("p", null, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */)
                          ]))
                        : (_ctx.notePicker.error)
                          ? (_openBlock(), _createElementBlock("div", _hoisted_1169, [
                              _createElementVNode("p", null, [
                                _createTextVNode(_toDisplayString(_ctx.t('Could not load notes.')), 1 /* TEXT */),
                                _hoisted_1170,
                                _createTextVNode(_toDisplayString(_ctx.notePicker.error), 1 /* TEXT */)
                              ])
                            ]))
                          : (_ctx.notePicker.step==='cat')
                            ? (_openBlock(), _createElementBlock(_Fragment, { key: 2 }, [
                                _createElementVNode("p", _hoisted_1171, _toDisplayString(_ctx.t('Please choose a category.')), 1 /* TEXT */),
                                (!_ctx.notePicker.categories.length)
                                  ? (_openBlock(), _createElementBlock("div", _hoisted_1172, [
                                      _createElementVNode("p", null, [
                                        _createTextVNode(_toDisplayString(_ctx.t('No notes.')), 1 /* TEXT */),
                                        _hoisted_1173,
                                        _createTextVNode(_toDisplayString(_ctx.t('Create them in the Notes app.')), 1 /* TEXT */)
                                      ])
                                    ]))
                                  : (_openBlock(), _createElementBlock("div", _hoisted_1174, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.notePicker.categories, (c) => {
                                        return (_openBlock(), _createElementBlock("button", {
                                          key: c.name,
                                          type: "button",
                                          class: "note-item",
                                          onClick: $event => (_ctx.selectNoteCategory(c.name))
                                        }, [
                                          _createElementVNode("span", _hoisted_1176, "📂 " + _toDisplayString(c.name || _ctx.t('(no category)')), 1 /* TEXT */),
                                          _createElementVNode("span", _hoisted_1177, _toDisplayString(c.count), 1 /* TEXT */)
                                        ], 8 /* PROPS */, _hoisted_1175))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ]))
                              ], 64 /* STABLE_FRAGMENT */))
                            : (_openBlock(), _createElementBlock(_Fragment, { key: 3 }, [
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "btn sm",
                                  style: {"margin-bottom":"10px"},
                                  onClick: _cache[354] || (_cache[354] = $event => (_ctx.notePicker.step='cat'))
                                }, _toDisplayString(_ctx.t('← Back to categories')), 1 /* TEXT */),
                                _createElementVNode("div", _hoisted_1178, "📂 " + _toDisplayString(_ctx.notePicker.category || _ctx.t('(no category)')), 1 /* TEXT */),
                                (!_ctx.notesInCategory().length)
                                  ? (_openBlock(), _createElementBlock("div", _hoisted_1179, [
                                      _createElementVNode("p", null, _toDisplayString(_ctx.t('No notes in this category.')), 1 /* TEXT */)
                                    ]))
                                  : (_openBlock(), _createElementBlock("div", _hoisted_1180, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.notesInCategory(), (n) => {
                                        return (_openBlock(), _createElementBlock("button", {
                                          key: n.id,
                                          type: "button",
                                          class: "note-item",
                                          onClick: $event => (_ctx.pickNote(n))
                                        }, [
                                          _createElementVNode("span", _hoisted_1182, _toDisplayString(n.title || _ctx.t('(untitled)')), 1 /* TEXT */)
                                        ], 8 /* PROPS */, _hoisted_1181))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ]))
                              ], 64 /* STABLE_FRAGMENT */))
                    ]),
                    _createElementVNode("div", _hoisted_1183, [
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[355] || (_cache[355] = $event => (_ctx.notePicker.open=false))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */)
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" ファイル選択（自前ブラウザ：未選択では「選択」を押せない） "),
            (_ctx.filePicker.open)
              ? (_openBlock(), _createElementBlock("div", {
                  key: 37,
                  class: "modal-mask cropper-mask",
                  onClick: _cache[362] || (_cache[362] = _withModifiers($event => (_ctx.fpCancel()), ["self"]))
                }, [
                  _createElementVNode("div", _hoisted_1184, [
                    _createElementVNode("div", _hoisted_1185, [
                      _createElementVNode("h3", null, "📂 " + _toDisplayString(_ctx.filePicker.mode==='folder' ? _ctx.t('Choose a folder') : (_ctx.filePicker.mode==='image' ? _ctx.t('Choose an image') : _ctx.t('Choose a file'))), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "icon-btn",
                        onClick: _cache[357] || (_cache[357] = $event => (_ctx.fpCancel()))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_1186, [
                      _createElementVNode("div", _hoisted_1187, [
                        _createElementVNode("button", {
                          type: "button",
                          class: "btn sm",
                          disabled: _ctx.filePicker.parent===null || _ctx.filePicker.loading,
                          onClick: _cache[358] || (_cache[358] = $event => (_ctx.fpUp()))
                        }, _toDisplayString(_ctx.t('⬆ Up')), 9 /* TEXT, PROPS */, _hoisted_1188),
                        _createElementVNode("span", _hoisted_1189, "/" + _toDisplayString(_ctx.filePicker.path), 1 /* TEXT */)
                      ]),
                      (_ctx.filePicker.loading)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1190, [
                            _createElementVNode("p", null, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */)
                          ]))
                        : (_ctx.filePicker.error)
                          ? (_openBlock(), _createElementBlock("div", _hoisted_1191, [
                              _createElementVNode("p", null, _toDisplayString(_ctx.filePicker.error), 1 /* TEXT */)
                            ]))
                          : (!_ctx.fpVisible.length)
                            ? (_openBlock(), _createElementBlock("div", _hoisted_1192, [
                                _createElementVNode("p", null, _toDisplayString(_ctx.t('Nothing to show.')), 1 /* TEXT */)
                              ]))
                            : (_openBlock(), _createElementBlock("div", _hoisted_1193, [
                                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.fpVisible, (x) => {
                                  return (_openBlock(), _createElementBlock("button", {
                                    key: x.path,
                                    type: "button",
                                    class: _normalizeClass(["note-item fp-item", {sel: _ctx.filePicker.selected && _ctx.filePicker.selected.path===x.path}]),
                                    onClick: $event => (_ctx.fpClick(x)),
                                    onDblclick: $event => (_ctx.fpDbl(x))
                                  }, [
                                    _createElementVNode("span", _hoisted_1195, _toDisplayString(x.is_dir ? '📁' : _ctx.fpIcon(x)) + " " + _toDisplayString(x.name), 1 /* TEXT */),
                                    _createElementVNode("span", _hoisted_1196, _toDisplayString(x.is_dir ? '›' : ''), 1 /* TEXT */)
                                  ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_1194))
                                }), 128 /* KEYED_FRAGMENT */))
                              ]))
                    ]),
                    _createElementVNode("div", _hoisted_1197, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn",
                        onClick: _cache[359] || (_cache[359] = $event => (_ctx.fpCancel()))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      (_ctx.filePicker.mode==='folder')
                        ? (_openBlock(), _createElementBlock("button", {
                            key: 0,
                            type: "button",
                            class: "btn primary",
                            onClick: _cache[360] || (_cache[360] = $event => (_ctx.fpConfirmFolder()))
                          }, _toDisplayString(_ctx.t('Select this folder')), 1 /* TEXT */))
                        : (_openBlock(), _createElementBlock("button", {
                            key: 1,
                            type: "button",
                            class: "btn primary",
                            disabled: !_ctx.filePicker.selected,
                            onClick: _cache[361] || (_cache[361] = $event => (_ctx.fpConfirm()))
                          }, _toDisplayString(_ctx.t('Select')), 9 /* TEXT, PROPS */, _hoisted_1198))
                    ])
                  ])
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" One icon picker shared by every place that sets an icon (collection settings,\n       template editor, CSV/JSON import, Contacts import, Tables import). "),
            (_ctx.iconPickerOpen)
              ? (_openBlock(), _createElementBlock(_Fragment, { key: 38 }, [
                  _createElementVNode("div", {
                    class: "emoji-backdrop",
                    onClick: _cache[363] || (_cache[363] = $event => (_ctx.iconPickerOpen = false))
                  }),
                  _createElementVNode("div", {
                    class: "emoji-popup",
                    onClick: _cache[365] || (_cache[365] = _withModifiers(() => {}, ["stop"]))
                  }, [
                    _withDirectives(_createElementVNode("input", {
                      class: "emoji-search",
                      "onUpdate:modelValue": _cache[364] || (_cache[364] = $event => ((_ctx.emojiQuery) = $event)),
                      placeholder: _ctx.t('Search emoji')
                    }, null, 8 /* PROPS */, _hoisted_1199), [
                      [_vModelText, _ctx.emojiQuery]
                    ]),
                    _createElementVNode("div", _hoisted_1200, [
                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.iconGroupsAll, (g) => {
                        return (_openBlock(), _createElementBlock("button", {
                          type: "button",
                          class: _normalizeClass(["emoji-tab", {sel: !_ctx.emojiQuery && _ctx.emojiTab===g.key}]),
                          key: g.key,
                          title: _ctx.t(g.key),
                          onClick: $event => {_ctx.emojiTab = g.key; _ctx.emojiQuery = ''}
                        }, _toDisplayString(g.tab), 11 /* TEXT, CLASS, PROPS */, _hoisted_1201))
                      }), 128 /* KEYED_FRAGMENT */))
                    ]),
                    _createElementVNode("div", _hoisted_1202, [
                      _createElementVNode("div", _hoisted_1203, _toDisplayString(_ctx.emojiQuery ? _ctx.tn('{n} items', _ctx.emojiShown.length, '{n} item') : _ctx.t(_ctx.emojiTab)), 1 /* TEXT */),
                      (_ctx.emojiLoading)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_1204, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */))
                        : (!_ctx.emojiShown.length)
                          ? (_openBlock(), _createElementBlock("div", _hoisted_1205, _toDisplayString(_ctx.t('No matching emoji')), 1 /* TEXT */))
                          : _createCommentVNode("v-if", true),
                      _createElementVNode("div", _hoisted_1206, [
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.emojiShown, (em) => {
                          return (_openBlock(), _createElementBlock("button", {
                            type: "button",
                            class: _normalizeClass(["emoji-btn", {sel: _ctx.iconTargetValue===em}]),
                            key: em,
                            onClick: $event => (_ctx.pickIcon(em)),
                            title: _ctx.emojiName(em)
                          }, _toDisplayString(em), 11 /* TEXT, CLASS, PROPS */, _hoisted_1207))
                        }), 128 /* KEYED_FRAGMENT */))
                      ])
                    ])
                  ])
                ], 64 /* STABLE_FRAGMENT */))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" One password generator shared by every secret field and by the share password.\n       Lives at root level so it can float above the record dialog. "),
            (_ctx.pwgen.open)
              ? (_openBlock(), _createElementBlock(_Fragment, { key: 39 }, [
                  _createElementVNode("div", {
                    class: "emoji-backdrop",
                    onClick: _cache[366] || (_cache[366] = $event => (_ctx.closePwGen()))
                  }),
                  _createElementVNode("div", {
                    class: "pwgen-popup",
                    onClick: _cache[383] || (_cache[383] = _withModifiers(() => {}, ["stop"]))
                  }, [
                    _createElementVNode("div", _hoisted_1208, [
                      _createElementVNode("span", null, "🎲 " + _toDisplayString(_ctx.t(_ctx.pwgen.target === 'defaults' ? 'Password generator defaults' : 'Password generator')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        type: "button",
                        class: "icon-btn",
                        onClick: _cache[367] || (_cache[367] = $event => (_ctx.closePwGen()))
                      }, "✕")
                    ]),
                    _createElementVNode("div", _hoisted_1209, [
                      _withDirectives(_createElementVNode("input", {
                        class: "pwgen-val",
                        "onUpdate:modelValue": _cache[368] || (_cache[368] = $event => ((_ctx.pwgen.value) = $event)),
                        spellcheck: "false",
                        autocorrect: "off",
                        autocapitalize: "off",
                        autocomplete: "off",
                        "data-1p-ignore": "",
                        "data-lpignore": "true",
                        "data-bwignore": "",
                        "data-form-type": "other"
                      }, null, 512 /* NEED_PATCH */), [
                        [_vModelText, _ctx.pwgen.value]
                      ]),
                      _createElementVNode("button", {
                        type: "button",
                        class: "icon-btn",
                        onClick: _cache[369] || (_cache[369] = $event => (_ctx.pwgenMake())),
                        title: _ctx.t('Regenerate')
                      }, "🔄", 8 /* PROPS */, _hoisted_1210),
                      _createElementVNode("button", {
                        type: "button",
                        class: "icon-btn",
                        onClick: _cache[370] || (_cache[370] = $event => (_ctx.copyVal(_ctx.pwgen.value))),
                        title: _ctx.t('Copy')
                      }, "⧉", 8 /* PROPS */, _hoisted_1211)
                    ]),
                    _createElementVNode("div", _hoisted_1212, [
                      _createElementVNode("div", {
                        class: _normalizeClass(["pwgen-bar", _ctx.pwgenStrength.cls]),
                        style: _normalizeStyle({width: _ctx.pwgenStrength.pct + '%'})
                      }, null, 6 /* CLASS, STYLE */)
                    ]),
                    _createElementVNode("div", _hoisted_1213, [
                      _createElementVNode("span", {
                        class: _normalizeClass(_ctx.pwgenStrength.cls)
                      }, _toDisplayString(_ctx.t(_ctx.pwgenStrength.label)), 3 /* TEXT, CLASS */),
                      _createElementVNode("span", _hoisted_1214, [
                        _createTextVNode(_toDisplayString(_ctx.t('{bits} bits of entropy', {bits: _ctx.pwgenStrength.bits})), 1 /* TEXT */),
                        (_ctx.pwgenCombos)
                          ? (_openBlock(), _createElementBlock("span", _hoisted_1215, _toDisplayString(_ctx.pwgenCombos), 1 /* TEXT */))
                          : _createCommentVNode("v-if", true)
                      ])
                    ]),
                    _createElementVNode("div", _hoisted_1216, [
                      _createElementVNode("span", _hoisted_1217, _toDisplayString(_ctx.t('Length')), 1 /* TEXT */),
                      _withDirectives(_createElementVNode("input", {
                        type: "range",
                        min: _ctx.pwgenMin,
                        max: _ctx.pwgenMax,
                        "onUpdate:modelValue": _cache[371] || (_cache[371] = $event => ((_ctx.pwgen.len) = $event)),
                        onInput: _cache[372] || (_cache[372] = $event => (_ctx.pwgenSetLen()))
                      }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_1218), [
                        [
                          _vModelText,
                          _ctx.pwgen.len,
                          void 0,
                          { number: true }
                        ]
                      ]),
                      _withDirectives(_createElementVNode("input", {
                        type: "number",
                        class: "pwgen-num",
                        min: _ctx.pwgenMin,
                        max: _ctx.pwgenMax,
                        "onUpdate:modelValue": _cache[373] || (_cache[373] = $event => ((_ctx.pwgen.len) = $event)),
                        onChange: _cache[374] || (_cache[374] = $event => (_ctx.pwgenSetLen()))
                      }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_1219), [
                        [
                          _vModelText,
                          _ctx.pwgen.len,
                          void 0,
                          { number: true }
                        ]
                      ])
                    ]),
                    (_ctx.pwgenIsHex)
                      ? (_openBlock(), _createElementBlock("div", _hoisted_1220, [
                          _createElementVNode("div", _hoisted_1221, _toDisplayString(_ctx.t('Hexadecimal field: fixed 0–9 A–F alphabet.')), 1 /* TEXT */)
                        ]))
                      : (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                          _createElementVNode("div", _hoisted_1222, [
                            _createElementVNode("div", _hoisted_1223, [
                              _createElementVNode("span", null, _toDisplayString(_ctx.t('Character types')), 1 /* TEXT */),
                              _createElementVNode("span", _hoisted_1224, _toDisplayString(_ctx.t('min')) + " / " + _toDisplayString(_ctx.t('max')), 1 /* TEXT */)
                            ]),
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwgenClassRows, (c) => {
                              return (_openBlock(), _createElementBlock("div", {
                                class: _normalizeClass(["pwgen-cls", {dis: !c.avail}]),
                                key: c.k
                              }, [
                                _createElementVNode("label", _hoisted_1225, [
                                  _createElementVNode("input", {
                                    type: "checkbox",
                                    checked: _ctx.pwgen[c.k],
                                    disabled: !c.avail,
                                    onChange: $event => (_ctx.pwgenToggle(c.k, $event))
                                  }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_1226),
                                  _createTextVNode(" " + _toDisplayString(_ctx.t(c.label)), 1 /* TEXT */)
                                ]),
                                (c.avail && _ctx.pwgen[c.k] && c.set.length)
                                  ? (_openBlock(), _createElementBlock("span", _hoisted_1227, [
                                      _createElementVNode("input", {
                                        type: "number",
                                        min: "0",
                                        max: _ctx.pwgenMax,
                                        value: _ctx.pwgen.min[c.k],
                                        onChange: $event => (_ctx.pwgenSetMin(c.k, $event.target.value)),
                                        title: _ctx.t('Minimum count')
                                      }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_1228),
                                      _hoisted_1229,
                                      _createElementVNode("input", {
                                        type: "number",
                                        min: "0",
                                        max: _ctx.pwgenMax,
                                        value: _ctx.pwgen.max[c.k] == null ? '' : _ctx.pwgen.max[c.k],
                                        placeholder: _ctx.t('∞'),
                                        onChange: $event => (_ctx.pwgenSetMax(c.k, $event.target.value)),
                                        title: _ctx.t('Maximum count (blank = no limit)')
                                      }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_1230)
                                    ]))
                                  : _createCommentVNode("v-if", true)
                              ], 2 /* CLASS */))
                            }), 128 /* KEYED_FRAGMENT */))
                          ]),
                          (_ctx.pwgenSymbolsAvail && _ctx.pwgen.symbols)
                            ? (_openBlock(), _createElementBlock("div", _hoisted_1231, [
                                _createElementVNode("div", _hoisted_1232, [
                                  _createElementVNode("span", _hoisted_1233, _toDisplayString(_ctx.t('Allowed symbols')), 1 /* TEXT */),
                                  _createElementVNode("button", {
                                    type: "button",
                                    class: "pwgen-mini",
                                    onClick: _cache[375] || (_cache[375] = $event => (_ctx.pwgenAllSymbols(true)))
                                  }, _toDisplayString(_ctx.t('All')), 1 /* TEXT */),
                                  _createElementVNode("button", {
                                    type: "button",
                                    class: "pwgen-mini",
                                    onClick: _cache[376] || (_cache[376] = $event => (_ctx.pwgenAllSymbols(false)))
                                  }, _toDisplayString(_ctx.t('None')), 1 /* TEXT */)
                                ]),
                                _createElementVNode("div", _hoisted_1234, [
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pwgenSymbolChips, (s) => {
                                    return (_openBlock(), _createElementBlock("button", {
                                      type: "button",
                                      class: _normalizeClass(["pwgen-sym", {sel: s.on, dis: s.lookalike && _ctx.pwgen.noLookalike}]),
                                      key: s.ch,
                                      title: s.lookalike && _ctx.pwgen.noLookalike ? _ctx.t('Excluded as a look-alike') : '',
                                      onClick: $event => (_ctx.pwgenToggleSymbol(s.ch))
                                    }, _toDisplayString(s.ch), 11 /* TEXT, CLASS, PROPS */, _hoisted_1235))
                                  }), 128 /* KEYED_FRAGMENT */))
                                ])
                              ]))
                            : _createCommentVNode("v-if", true),
                          _createElementVNode("div", _hoisted_1236, [
                            _createElementVNode("label", {
                              class: _normalizeClass({dis: !_ctx.pwgenFirstAlphaUsable})
                            }, [
                              _withDirectives(_createElementVNode("input", {
                                type: "checkbox",
                                "onUpdate:modelValue": _cache[377] || (_cache[377] = $event => ((_ctx.pwgen.firstAlpha) = $event)),
                                disabled: !_ctx.pwgenFirstAlphaUsable,
                                onChange: _cache[378] || (_cache[378] = $event => (_ctx.pwgenMake()))
                              }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_1237), [
                                [_vModelCheckbox, _ctx.pwgen.firstAlpha]
                              ]),
                              _createTextVNode(" " + _toDisplayString(_ctx.t('Start the first character with a letter (not a digit or symbol)')), 1 /* TEXT */)
                            ], 2 /* CLASS */),
                            _createElementVNode("label", {
                              class: _normalizeClass({dis: !_ctx.pwgenLookalikeUsable})
                            }, [
                              _withDirectives(_createElementVNode("input", {
                                type: "checkbox",
                                "onUpdate:modelValue": _cache[379] || (_cache[379] = $event => ((_ctx.pwgen.noLookalike) = $event)),
                                disabled: !_ctx.pwgenLookalikeUsable,
                                onChange: _cache[380] || (_cache[380] = $event => {_ctx.pwgenReconcile(); _ctx.pwgenMake()})
                              }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_1238), [
                                [_vModelCheckbox, _ctx.pwgen.noLookalike]
                              ]),
                              _createTextVNode(" " + _toDisplayString(_ctx.t('Exclude look-alike characters (0 O 1 l I |)')), 1 /* TEXT */)
                            ], 2 /* CLASS */)
                          ])
                        ], 64 /* STABLE_FRAGMENT */)),
                    (_ctx.pwgenNote)
                      ? (_openBlock(), _createElementBlock("div", _hoisted_1239, "📏 " + _toDisplayString(_ctx.pwgenNote), 1 /* TEXT */))
                      : _createCommentVNode("v-if", true),
                    (_ctx.pwgen.err)
                      ? (_openBlock(), _createElementBlock("div", _hoisted_1240, "⚠️ " + _toDisplayString(_ctx.pwgen.err), 1 /* TEXT */))
                      : _createCommentVNode("v-if", true),
                    _createElementVNode("div", _hoisted_1241, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn sm",
                        onClick: _cache[381] || (_cache[381] = $event => (_ctx.closePwGen()))
                      }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn sm primary",
                        disabled: !_ctx.pwgen.value,
                        onClick: _cache[382] || (_cache[382] = $event => (_ctx.pwgenApply()))
                      }, _toDisplayString(_ctx.t(_ctx.pwgen.target === 'defaults' ? 'Save as defaults' : 'Use this password')), 9 /* TEXT, PROPS */, _hoisted_1242)
                    ])
                  ])
                ], 64 /* STABLE_FRAGMENT */))
              : _createCommentVNode("v-if", true),
            (_ctx.toast)
              ? (_openBlock(), _createElementBlock("div", _hoisted_1243, _toDisplayString(_ctx.toast), 1 /* TEXT */))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" The hint a button or a label carries in its title, shown by the app instead of the browser, which\n       puts it at the pointer where the hand pointer lies over its first letters (the owner, 2026-12-17). "),
            (_ctx.tip.show)
              ? (_openBlock(), _createElementBlock("div", {
                  key: 41,
                  class: "rb-tip",
                  role: "tooltip",
                  style: _normalizeStyle({left: _ctx.tip.x + 'px', top: _ctx.tip.y + 'px'})
                }, _toDisplayString(_ctx.tip.text), 5 /* TEXT, STYLE */))
              : _createCommentVNode("v-if", true)
          ], 2 /* CLASS */)),
    _createCommentVNode(" The right button (the owner, 2026-10-04). The browser's own menu is kept away everywhere in\n     the app (ctxInstall) and this one stands in, with only what the screen already offers; the\n     items call the same methods as the buttons do. A secret field is never on it. mousedown is\n     swallowed so a text box under the pointer keeps its focus and its selection for Cut/Copy. "),
    (_ctx.ctx.open)
      ? (_openBlock(), _createElementBlock("div", {
          key: 3,
          class: "rb-ctxmenu",
          style: _normalizeStyle({ left: _ctx.ctx.x + 'px', top: _ctx.ctx.y + 'px' }),
          onMousedown: _cache[384] || (_cache[384] = _withModifiers(() => {}, ["prevent"])),
          onContextmenu: _cache[385] || (_cache[385] = _withModifiers(() => {}, ["prevent"]))
        }, [
          (_ctx.ctx.title)
            ? (_openBlock(), _createElementBlock("div", _hoisted_1244, _toDisplayString(_ctx.ctx.title), 1 /* TEXT */))
            : _createCommentVNode("v-if", true),
          (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.ctx.items, (it, i) => {
            return (_openBlock(), _createElementBlock(_Fragment, { key: i }, [
              (it.sep)
                ? (_openBlock(), _createElementBlock("div", _hoisted_1245))
                : (_openBlock(), _createElementBlock("button", {
                    key: 1,
                    type: "button",
                    class: _normalizeClass(["ci", { danger: it.danger }]),
                    disabled: it.disabled,
                    onClick: $event => (_ctx.ctxRun(it))
                  }, [
                    _createElementVNode("span", null, _toDisplayString(it.label), 1 /* TEXT */),
                    (it.key)
                      ? (_openBlock(), _createElementBlock("span", _hoisted_1247, _toDisplayString(it.key), 1 /* TEXT */))
                      : _createCommentVNode("v-if", true)
                  ], 10 /* CLASS, PROPS */, _hoisted_1246))
            ], 64 /* STABLE_FRAGMENT */))
          }), 128 /* KEYED_FRAGMENT */))
        ], 36 /* STYLE, NEED_HYDRATION */))
      : _createCommentVNode("v-if", true)
  ], 64 /* STABLE_FRAGMENT */))
}
})();

  createApp({
    data() {
      return {
        authenticated: null,
        collections: [], current: null, records: [], search: '', searchRegex: false, searchBad: false, showRegexHelp: false, regexHelpPage: 1, replaceOn: false, replaceWith: '', replaceBusy: false,
        sidebarOpen: false, modal: null, folderAsk: { open: false }, pendingCreate: null,
        form: {}, editingRecordId: null, editingKey: '', recordsKey: '', reveal: {}, formBaseline: '',
        templates: [], templatesLoading: false, schemaFields: [],
        schemaMode: 'collection',
        tplEdit: { row_id: null, key: null, builtin_key: null, name: '', icon: '', color: '', description: '', busy: false },
        dupForm: { name: '', withRecords: false, busy: false },
        collForm: { name: '', icon: '', color: '', description: '', locked: false, key_head: false, key_sep: 'space', key_sep_char: '', files_folder: '', map_provider: '', secret: false, secret_pin: '' },
        // secret collections: whether any are currently revealed this session,
        // and the state of the 6-digit unlock prompt.
        secretShown: false,
        secretForm: { cells: ['', '', '', '', '', ''], pin: '', err: '', busy: false },
        settingsForm: { files_folder: '', theme: 'auto', language: 'auto', map_provider: 'google', undo_limit: 100, version_keep: 10, version_when: 'manual', record_placement: 'front', aiWidthW: 500, aiWidthU: 'px' },
        // The AI assistant (through AI-Hub): shown only when AI-Hub is there and the
        // administrator allows this person; always shut when the app opens. It reads only
        // what the browser sends (never a secret field). conv is the token the hub keeps
        // this conversation under; a new one begins every "New conversation".
        ai: { show: false, ready: false, reason: '', model: '', read: [], search: false, open: false,
          msgs: [], input: '', busy: false, error: '', composing: false, ask: 0, conv: '',
          // images waiting to go with the next question; whether this AI connection takes images
          images: [], attNote: '', adding: false, drop: false, imagesOk: false,
          // saving to Files and what was saved; a word when AI-Hub had let the conversation go
          saving: '', saved: null, note: '' },
        aiWidthW: 500, aiWidthU: 'px',
        // Settings: three tabs, as NetBase has (the owner, 2026-10-04)
        settingsTab: 'look',
        settingsTabs: [
          { id: 'look', icon: '🎨', label: 'Appearance and language' },
          { id: 'files', icon: '📁', label: 'Files and encryption' },
          { id: 'backup', icon: '💾', label: 'Backup / Restore' },
        ],
        themeOptions: [
          { id: 'auto', label: 'Default (match Nextcloud)', hint: 'Follows whatever theme Nextcloud is using' },
          { id: 'light', label: 'Light', hint: 'Always light, whatever Nextcloud does' },
          { id: 'dark', label: 'Dark', hint: 'Always dark, whatever Nextcloud does' },
        ],
        // the right button's menu: where it is, what it is about, and its items {label, key, danger, disabled, sep, run}
        ctx: { open: false, x: 0, y: 0, title: '', items: [] },
        undoTop: null, history: [],
        // versions kept beside a record (floats above the record modal, like folderAsk)
        vers: { open: false, id: null, title: '', list: [] },
        schemaSep: 'space', schemaSepChar: '',
        languages: [],
        locale: 0,
        backupForm: { password: '', own: false, archive: '', archive2: '', busy: false, err: '' },
        restoreForm: { password: '', busy: false, err: '', fileName: '', file: null, archive: '', confirm: false, mode: 'overwrite' },
        contactsImport: { books: [], selected: 'all', name: '', icon: '', busy: false, err: '', loading: false, enabled: true },
        tablesImport: { tables: [], selected: 0, name: '', icon: '', busy: false, err: '', loading: false, available: true },
        tablesExportBusy: false,
        apps: { contacts: true, tables: true, calendar: true },
        tableDrag: { active: false, startX: 0, startScroll: 0, el: null, pid: null },
        theme: 'auto',
        enc: { enabled: false, unlocked: false, salt: '', verifier: '', iter: 250000 },
        sessVers: { open: false, list: [] },
        openDecrypted: {},
        // internal sharing (owner-side panel inside collection settings)
        sharePanel: { shares: [], q: '', results: [], searching: false, recipient: null, recipientName: '', recipientType: 'user', perm: 'view', password: '', expires: '', shareSecrets: true, notice: '', err: '', busy: false },
        // recipient-side unlock prompt for a password-protected shared collection
        shareUnlock: { open: false, cid: null, name: '', hasSecrets: false, password: '', err: '', busy: false, next: null },
        // reactive mirror of sharedKeys presence (cid -> true) so the UI reacts to unlock
        secretUnlocked: {},
        editingOrig: null, editingBase: '',
        editBroken: {},
        editingCollectionId: null, recordSaving: false, recSeq: 0, autoEncBusy: false,
        permOpen: false,
        iconPickerOpen: false, iconTarget: 'collForm',
        // password generator; `value` is a live secret, so it is cleared on close
        // `prefLen` is what the user chose; `len` is that clamped to the current
        // field's rule, so a 6–8 digit PIN field does not shrink the preference.
        // `prefLen` is the user's chosen length; `len` is that clamped to the
        // current field's rule and the per-class min/max. `min`/`max` are the
        // guaranteed floor and cap per class (max === null means "no cap").
        // `symbolSet` is exactly which symbols may appear (chosen from PWGEN_SETS.symbols).
        pwgen: {
          open: false, target: null, field: null, value: '', err: '', capWarn: false,
          len: 12, prefLen: 12,
          upper: true, lower: true, digits: true, symbols: false,
          min: { upper: 2, lower: 2, digits: 2, symbols: 2 },
          max: { upper: null, lower: null, digits: null, symbols: null },
          symbolSet: PWGEN_SETS.symbols, noLookalike: true, firstAlpha: true, loaded: false,
        },
        collTab: 'basic',
        unlockKey: '', unlockErr: '', unlockRemember: true, remembered: false, deviceTag: '',
        encForm: { cur: '', next: '', next2: '', busy: false, progress: '', err: '', remember: true },
        cropper: { open: false, key: '', src: '', imgW: 0, imgH: 0, dispW: 0, dispH: 0, ratio: null, ratioLabel: 'free', out: 600, box: { x: 0, y: 0, w: 0, h: 0 }, drag: null, busy: false },
        fileMetaCache: {},
        notePicker: { open: false, key: '', allNotes: [], categories: [], category: null, step: 'cat', loading: false, error: '' },
        filePicker: { open: false, field: null, mode: 'image', path: '', parent: null, entries: [], selected: null, loading: false, error: '' },
        importStep: 1, importCsv: '', importFileName: '', importAnalysis: null,
        importColl: { name: '', icon: '', color: '' }, importCols: [], importBusy: false,
        // passwords in (KeePass and the others) and out (KeePass), js/pwmanager.js
        pw: { step: 1, file: null, fileName: '', ncPath: '', isKdbx: false, password: '', keyFile: null, keyFileName: '', busy: false, err: '', result: null, notes: [], groups: 0, collName: '', progress: 0, total: 0 },
        pwx: { password: '', password2: '', level: 'standard', busy: false, err: '' },
        pwr: { mode: 'refresh', step: 1, file: null, fileName: '', ncPath: '', etag: '', isKdbx: false, password: '', keyFile: null, keyFileName: '', busy: false, err: '', plan: null, notes: [], delGone: false, delKp: false, delRb: false, winners: {}, progress: 0, total: 0 },
        totpNow: {},
        views: [
          { key: 'list', label: 'List', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square"><path d="M3 5h18M3 9.5h18M3 14h18M3 18.5h18"/></svg>' },
          { key: 'table', label: 'Table', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="3 2.2"><path d="M3 5h18M3 9.5h18M3 14h18M3 18.5h18"/></svg>' },
          { key: 'note', label: 'Notes', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="1.5"/><path d="M9 4v16M15 4v16"/></svg>' },
          { key: 'card', label: 'Cards', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3.5" y="3.5" width="7.4" height="7.4"/><rect x="13.1" y="3.5" width="7.4" height="7.4"/><rect x="3.5" y="13.1" width="7.4" height="7.4"/><rect x="13.1" y="13.1" width="7.4" height="7.4"/></svg>' },
        ],
        xfer: { mode: 'copy', recordIds: [], targetId: '', target: null, mapping: {}, appendTo: '', busy: false, newName: '' },
        selectedIds: [], delConfirm: false,
        // Records just duplicated or moved into the collection shown, held at the front or the back of
        // a list sorted by name (where the saved order cannot place them) until the page is left.
        pin: null,
        // ノート形式表示の選択状態。永続化しない（セッション内のみ）。
        // グループ列＝コレクション（＝既存サイドバー）、本体は「タイトル一覧｜内容」の
        // 2列。id は右の内容ペインに表示中のレコード id。
        note: { id: null },
        schemaPlan: null, schemaAck: false,
        reorder: { list: [], keys: [{ field: '', dir: 'asc' }], from: null, over: null, busy: false },
        collTip: { show: false, name: '', desc: '', x: 0, y: 0 },
        tip: { show: false, text: '', x: 0, y: 0 },
        collDrag: { from: null, over: null, overCat: null },
        catMap: {},
        catOrder: [],
        collCat: '',      // the category box in Collection settings
        catMeta: {},      // name -> {icon, note, secret}
        catForm: { from: '', name: '', icon: '', note: '', secret: false, pin: '', hadSecret: false, err: '', busy: false },
        catOpen: '',      // the one category shown open; Uncategorized ('') at first (owner, 2026-11-07)
        catDrag: { from: null, over: null },
        uidCounter: 1, dragIndex: null, dragOverIndex: null, dropKey: null,
        autoScroll: { timer: null, dir: 0, el: null },
        version: '', renderLimit: 200, ruleTypes: RULE_TYPES,
        selectionMode: (function () { try { return localStorage.getItem('rb-selmode') === '1'; } catch (e) { return false; } })(),
        iconChoices: [
          { e: '🗂️', t: 'Card organizer' }, { e: '📁', t: 'Folder' }, { e: '📂', t: 'Folder (open)' }, { e: '🗄️', t: 'Cabinet' }, { e: '📇', t: 'Business card / index' },
          { e: '🔑', t: 'Key' }, { e: '🔐', t: 'Locked (key)' }, { e: '🗝️', t: 'Old key' }, { e: '💳', t: 'Credit card' }, { e: '🏦', t: 'Bank' },
          { e: '💰', t: 'Money (bag)' }, { e: '💴', t: 'Yen' }, { e: '💵', t: 'Banknote' }, { e: '🪙', t: 'Coin' }, { e: '🧾', t: 'Receipt / statement' },
          { e: '🪪', t: 'ID card' }, { e: '🆔', t: 'ID' }, { e: '📛', t: 'Name badge' }, { e: '🏷️', t: 'Tag / label' }, { e: '🔖', t: 'Bookmark' },
          { e: '📌', t: 'Pin' }, { e: '👤', t: 'Person' }, { e: '👥', t: 'Group' }, { e: '✉️', t: 'Envelope / mail' }, { e: '📧', t: 'E-mail' },
          { e: '📱', t: 'Smartphone' }, { e: '☎️', t: 'Phone' }, { e: '🌐', t: 'Web / globe' }, { e: '🔗', t: 'Link' }, { e: '🏠', t: 'Home' },
          { e: '🏢', t: 'Company / building' }, { e: '🏥', t: 'Hospital' }, { e: '🏫', t: 'School' }, { e: '🎓', t: 'Graduation / degree' }, { e: '🎫', t: 'Ticket' },
          { e: '🎟️', t: 'Admission ticket' }, { e: '🎁', t: 'Gift' }, { e: '🛒', t: 'Cart' }, { e: '🛍️', t: 'Shopping' }, { e: '🚗', t: 'Car' },
          { e: '✈️', t: 'Airplane / travel' }, { e: '🍽️', t: 'Dining' }, { e: '🍳', t: 'Cooking' }, { e: '📺', t: 'TV' }, { e: '🎬', t: 'Movie' },
          { e: '🎵', t: 'Music' }, { e: '🎮', t: 'Game' }, { e: '📷', t: 'Camera' }, { e: '🖼️', t: 'Image / photo' }, { e: '📚', t: 'Books' },
          { e: '📖', t: 'Book' }, { e: '📝', t: 'Memo' }, { e: '📅', t: 'Calendar' }, { e: '📊', t: 'Chart (bar)' }, { e: '📈', t: 'Chart (rising)' },
          { e: '✅', t: 'Check / done' }, { e: '⭐', t: 'Star / favorite' }, { e: '❤️', t: 'Heart' }, { e: '🔒', t: 'Lock' }, { e: '🛡️', t: 'Shield / protection' },
          { e: '⚙️', t: 'Settings / gear' }, { e: '🧩', t: 'Puzzle' }, { e: '💡', t: 'Idea / bulb' }, { e: '🔧', t: 'Tools' }, { e: '📦', t: 'Package / box' },
          { e: '🎯', t: 'Goal' }, { e: '🐶', t: 'Dog' }, { e: '🐱', t: 'Cat' }, { e: '🌱', t: 'Plant / sprout' }, { e: '💊', t: 'Medicine' }, { e: '⚡', t: 'Electricity' },
        ],
        // Full Unicode 14.0 emoji set (1,849 emoji in the 9 Unicode groups) plus the
        // CLDR names/keywords for the active language. Fetched from /api/emoji the
        // first time the icon picker is opened, then kept for the session.
        emoji: { groups: [], names: {} },
        emojiTab: 'Recommended', emojiQuery: '', emojiLoading: false,
        toast: '', busy: false,
      };
    },
    computed: {
      patternExamples() { return PATTERN_EXAMPLES; },
      // Snapshots side by side that one action made (find & replace: one entry per record, one
      // undo group) are shown as one row. "Restore to here" on it goes back to before its oldest.
      historyGroups() {
        const out = [];
        for (const h of (this.history || [])) {
          const prev = out[out.length - 1];
          if (prev && h.grp && prev.head.grp === h.grp && prev.head.op === h.op && h.op === 'record.update') {
            prev.items.push(h); prev.last = h; prev.undone = prev.undone && !!h.undone;
          } else {
            out.push({ key: h.id, head: h, last: h, items: [h], undone: !!h.undone });
          }
        }
        return out;
      },
      // Localised label for the compact permission picker (shown via an overlaid
      // span so centering never depends on native <select> value alignment).
      permOptions() {
        return [{ v: 'view', label: this.t('View') }, { v: 'edit', label: this.t('Edit') }, { v: 'delete', label: this.t('Delete') }];
      },
      permLabel() {
        const o = this.permOptions.find(x => x.v === this.sharePanel.perm);
        return o ? o.label : this.t('View');
      },
      // ---- sharing permissions for the current collection ----
      curPerm() { return this.current ? (this.current.perm || 'owner') : 'owner'; },
      // Effective view. Only card / list / table remain; any older stored value
      // (detailed list, thumbnail cards) falls back to the plain list.
      curView() { const v = this.current ? this.current.view : 'list'; return (v === 'card' || v === 'table' || v === 'note') ? v : 'list'; },
      isOwner() { return this.current ? this.current.is_owner !== false : true; },
      // "Refresh from KeePass file": a collection that came from KeePass (it has the KeePass ID
      // field), or one imported before the ID was kept (the importer's title + password fields).
      pwRefreshable() {
        const fs = (this.current && this.current.fields) || [];
        return this.isOwner && (fs.some((f) => f.key === 'kp_uuid') || (fs.some((f) => f.key === 'title') && fs.some((f) => f.key === 'password' && f.secret)));
      },
      kdbxPath() {
        const f = ((this.current && this.current.fields) || []).find((x) => x.key === 'kp_uuid');
        return (f && f.options && f.options.kdbx && f.options.kdbx.path) || '';
      },
      pwrHasWork() { const p = this.pwr.plan; return !!(p && (p.add.length || p.update.length || p.fields || (this.pwr.delGone && p.gone.length))); },
      pwsCount() {
        const p = this.pwr.plan;
        if (!p || !p.toRb) return { toRb: 0, toKp: 0 };
        return { toRb: p.toRb.filter((x) => !x.idOnly).length + p.addRb.length, toKp: p.toKp.length + p.addKp.length };
      },
      pwsHasChanges() { const p = this.pwr.plan; return !!(p && p.toRb && (this.pwsCount.toRb || this.pwsCount.toKp || p.conflicts.length || p.deletedKp.length || p.deletedRb.length)); },
      // something to write: a change, a deletion asked for, or the first sync (it remembers what is in step)
      // always: a sync with nothing to change still remembers what is in step now (only RegiBase's side is written then)
      pwsHasWork() { const p = this.pwr.plan; return !!(p && p.toRb); },
      // ---- categories of the collection list (owner, 2026-11-07) ----
      // Each person's own. "Uncategorized" holds the collections in no category and is always
      // first; the others are in the order they were dragged into, new ones at the end.
      categoryNames() {
        const used = new Set();
        for (const c of this.collections) { const n = this.catMap[c.id]; if (n) used.add(n); }
        const out = this.catOrder.slice();   // a category made with "New category" stays while empty
        const rest = [...used].filter((n) => !out.includes(n)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        return out.concat(rest);
      },
      collGroups() {
        const groups = [{ key: '', name: T('Uncategorized'), fixed: true, items: [] }];
        const byName = {};
        for (const n of this.categoryNames) { const m = this.catMeta[n] || {}; const g = { key: n, name: n, fixed: false, items: [], icon: m.icon || '', note: m.note || '', secret: !!m.secret }; byName[n] = g; groups.push(g); }
        this.collections.forEach((c, ci) => { const n = this.catMap[c.id]; (n && byName[n] ? byName[n] : groups[0]).items.push({ c, ci }); });
        return groups;
      },
      // Collection settings in tabs (owner, 2026-11-07): only the tabs with something the viewer may use.
      collTabs() {
        const tabs = [];
        if (this.canSettings) tabs.push({ id: 'basic', icon: '🏷️', label: 'General' });
        if (this.isOwner) tabs.push({ id: 'protect', icon: '🔒', label: 'Lock and secret' }, { id: 'share', icon: '👥', label: 'Sharing' });
        tabs.push({ id: 'data', icon: '📦', label: 'Data' });
        return tabs;
      },
      // Edit lock: when a collection is locked it is view-only for everyone
      // (owner included). Only collection settings can still be changed — that's
      // how the lock is turned back off.
      isLocked() { return !!(this.current && this.current.locked); },
      canEdit() { return !this.isLocked && ['owner', 'edit', 'delete'].includes(this.curPerm); },
      canDelete() { return !this.isLocked && ['owner', 'delete'].includes(this.curPerm); },
      // editing collection settings/title is owner-only; share recipients (even
      // at the 'delete' level) cannot change them
      canSettings() { return this.isOwner; },
      collectionHasSecret() { return !!(this.current && this.current.fields && this.current.fields.some((f) => f.secret)); },
      // Warn in the record editor when this collection has image/file fields but no
      // save folder set (the user cleared it). Attachments cannot be saved until set.
      attachWarn() {
        // somebody the collection is shared with is not sent the owner's folder, and cannot add attachments anyway
        if (!this.current || !this.isOwner || String(this.current.files_folder || '').trim() !== '') return false;
        return (this.current.fields || []).some((f) => f.type === 'image' || f.type === 'image_crop' || f.type === 'file');
      },
      // recipient viewing a shared collection whose secrets were not shared/unlocked
      secretsMasked() { return !!(this.current && this.current.is_owner === false && !this.secretUnlocked[this.current.id]); },
      shareAccessNote() {
        const map = { view: T('You have view-only access to this shared collection.'),
          edit: T('You can view and edit records in this shared collection.'),
          delete: T('You can view, edit and delete records in this shared collection.') };
        return map[this.curPerm] || '';
      },
      // Current value of the field the shared picker is bound to (for the selected outline).
      iconTargetValue() {
        const form = this[this.iconTarget];
        return form ? form.icon : '';
      },
      iconGroupsAll() {
        // The curated recommended set stays the first tab, followed by the nine Unicode
        // groups in the official emoji-ordering sequence.
        return [{ key: 'Recommended', tab: '⭐', e: this.iconChoices.map((c) => c.e) }, ...this.emoji.groups];
      },
      // Emoji shown in the grid: the active tab, or — while searching — every emoji whose
      // CLDR name or keywords match, in group order (capped so typing stays responsive).
      emojiShown() {
        const q = this.emojiQuery.trim().toLowerCase();
        const groups = this.iconGroupsAll;
        if (!q) {
          const g = groups.find((x) => x.key === this.emojiTab) || groups[0];
          return g ? g.e : [];
        }
        const nq = kana(q);
        const out = [], seen = {}, names = this.emoji.names;
        for (const g of groups) {
          for (const em of g.e) {
            if (seen[em]) continue;
            if (em === q || kana(names[em] || '').includes(nq)) { seen[em] = true; out.push(em); }
            if (out.length >= 400) return out;
          }
        }
        return out;
      },
      listFields() {
        if (!this.current) return [];
        return this.current.fields.filter((f) => !f.is_title && !f.secret && f.type !== 'image' && f.type !== 'image_crop' && f.type !== 'file').slice(0, 4);
      },
      // Fields for the list summary (list_show) and card summary (card_show).
      listGroups() { return this.buildSummaryGroups('list_show'); },
      cardGroups() { return this.buildSummaryGroups('card_show'); },
      // ---- ノート形式表示用 ----
      // 右の内容ペインに表示するレコード（未選択なら null）。タイトル一覧＝visibleRecords。
      noteCur() {
        if (this.note.id == null) return null;
        return this.visibleRecords.find((r) => r.id === this.note.id) || null;
      },
      // Fields that can be used to sort the registration order (values must be
      // readable/comparable: no encrypted secrets, no attachment references).
      reorderFields() {
        if (!this.current) return [];
        return this.current.fields.filter((f) => !f.secret && f.type !== 'image' && f.type !== 'image_crop' && f.type !== 'file');
      },
      tableFields() {
        return this.current ? this.current.fields : [];
      },
      // Key (title) fields, in field order — these form the record title.
      keyFields() {
        return this.current ? this.current.fields.filter((f) => f.is_title) : [];
      },
      // "Show emphasized fields joined at the front" — combine the emphasized
      // (title) field(s) into one leading table column (only meaningful when at
      // least one exists). Internal ids keep the historical key_* naming.
      keyHeadOn() {
        return !!(this.current && this.current.key_head && this.keyFields.length);
      },
      // Actual join string for the chosen separator setting.
      keySepStr() {
        const c = this.current || {};
        switch (c.key_sep) {
          case 'none': return '';
          case 'fullspace': return '　';
          case 'custom': return c.key_sep_char || '';
          default: return ' ';
        }
      },
      // Header label for the combined key column: the key field labels, joined.
      keyHeadLabel() {
        return this.keyFields.map((f) => f.label).join(' / ');
      },
      // Whether the effective UI language is CJK (Japanese / Chinese / Korean).
      // The full-width space (U+3000) separator is only idiomatic in CJK typography,
      // so its radio is offered only for those languages (see isCjkUi usage).
      isCjkUi() {
        void this.locale; // re-evaluate when the in-app language changes
        let lang = (this.settingsForm && this.settingsForm.language) || 'auto';
        if (lang === 'auto') {
          lang = (typeof OC !== 'undefined' && OC.getLanguage && OC.getLanguage())
            || (document.documentElement && document.documentElement.lang) || 'en';
        }
        return /^(ja|zh|ko)/.test(String(lang).toLowerCase());
      },
      // Live separator string for the value being edited in Collection settings.
      collFormSepStr() {
        const f = this.collForm || {};
        switch (f.key_sep) {
          case 'none': return '';
          case 'fullspace': return '　';
          case 'custom': return f.key_sep_char || '';
          default: return ' ';
        }
      },
      // Settings preview: the key field labels joined by the chosen separator.
      keyPreview() {
        return this.keyFields.map((f) => f.label).join(this.collFormSepStr);
      },
      // Ordered table columns. Concatenation groups (fields sharing a `concat`
      // group id) are combined into one column and pulled to the front, ordered by
      // group number; then the remaining ungrouped fields follow in field order.
      tableColumns() {
        const ATT = ['image', 'image_crop', 'file'];
        const all = this.current ? this.current.fields : [];
        const isDisp = (f) => !f.is_title && !f.secret && !ATT.includes(f.type);
        // For a concat group the LEADING member (連結元) governs Table visibility.
        const hiddenGroups = new Set(); const seenGroup = {};
        for (const f of all) { const g = f.concat || 0; if (g && seenGroup[g] === undefined) { seenGroup[g] = true; if (isDisp(f) && f.table_show === false) hiddenGroups.add(g); } }
        // Hide a plain field when its Table flag is off; hide a concat group when its
        // 連結元 is off. Title / secret / attachment (standalone) always show.
        const fields = all.filter((f) => {
          const g = f.concat || 0;
          return g ? !hiddenGroups.has(g) : !(isDisp(f) && f.table_show === false);
        });
        if (!fields.length) return [];
        const used = new Set();
        const cols = [];
        const groups = {};
        fields.forEach((f) => { const g = f.concat || 0; if (g && !used.has(f.key)) (groups[g] = groups[g] || []).push(f); });
        Object.keys(groups).map(Number).sort((a, b) => a - b).forEach((g) => {
          const m = groups[g]; m.forEach((x) => used.add(x.key));
          cols.push({ kind: 'concat', id: '__c' + g, members: m, label: '🔗 ' + m.map((x) => x.label).join(' / '), secret: m.length > 0 && m.every((x) => x.secret), keycol: m.some((x) => x.is_title) });
        });
        const rest = fields.filter((f) => !used.has(f.key));
        if (!Object.keys(groups).length) { const ti = rest.findIndex((f) => f.is_title); if (ti > 0) { const [tf] = rest.splice(ti, 1); rest.unshift(tf); } }
        rest.forEach((f) => cols.push({ kind: 'field', id: f.key, field: f, label: f.label, secret: !!f.secret, keycol: !!f.is_title }));
        return cols;
      },
      tableFrozenCol() { const c = this.tableColumns; return c.length ? c[0] : null; },
      tableScrollCols() { return this.tableColumns.slice(1); },
      // ids of table columns whose cells are all empty across the loaded records —
      // their header is rendered extra-faint (see .rt-emptycol)
      emptyColumnIds() {
        const s = new Set();
        if (!this.records.length) return s;
        for (const col of this.tableColumns) {
          const keys = col.kind === 'concat' ? col.members.map((m) => m.key) : [col.field.key];
          const hasData = this.records.some((r) => { const d = r.data || {}; return keys.some((k) => { const v = d[k]; return v != null && v !== ''; }); });
          if (!hasData) s.add(col.id);
        }
        return s;
      },
      allSelected() {
        return this.records.length > 0 && this.selectedIds.length === this.records.length;
      },
      otherCollections() {
        return this.current ? this.collections.filter((c) => c.id !== this.current.id) : this.collections;
      },
      targetTextareas() {
        return this.xfer.target ? this.xfer.target.fields.filter((f) => f.type === 'textarea') : [];
      },
      visibleRecords() {
        let list = this.records;
        const p = this.pin;
        if (p && this.current && p.cid === this.current.id && p.ids.length && /^title_/.test(this.normSort(this.current.record_sort))) {
          const byId = new Map(list.map((r) => [r.id, r]));
          const hit = p.ids.map((id) => byId.get(id)).filter(Boolean);
          const set = new Set(hit.map((r) => r.id));
          const rest = list.filter((r) => !set.has(r.id));
          list = p.where === 'back' ? rest.concat(hit) : hit.concat(rest);
        }
        return list.slice(0, this.renderLimit);
      },
      // Quick-reference of the regex tokens that work in BOTH the server-side
      // search (PCRE, /u) and the client-side replace (JS RegExp).
      regexHelpRows() {
        return [
          { p: '.', d: T('Any single character'), e: 'a.c' },
          { p: '^  $', d: T('Start / end of the text'), e: '^AB' },
          { p: '*', d: T('0 or more of the previous'), e: 'ab*' },
          { p: '+', d: T('1 or more of the previous'), e: 'ab+' },
          { p: '?', d: T('0 or 1 of the previous'), e: 'ab?' },
          { p: '{n,m}', d: T('Between n and m repeats'), e: 'a{2,4}' },
          { p: '[ … ]', d: T('Any one listed character'), e: '[abc]' },
          { p: '[^ … ]', d: T('Any character not listed'), e: '[^0-9]' },
          { p: '[a-z]', d: T('A character range'), e: '[A-Z0-9]' },
          { p: '\\d  \\D', d: T('Digit / non-digit'), e: '\\d{3}' },
          { p: '\\w  \\W', d: T('Word char / non-word'), e: '\\w+' },
          { p: '\\s  \\S', d: T('Whitespace / non-whitespace'), e: 'a\\sb' },
          { p: 'a|b', d: T('Either a or b'), e: 'cat|dog' },
          { p: '( … )', d: T('Group (for |, repeats, $1)'), e: '(ab)+' },
          { p: '\\', d: T('Treat a special char literally'), e: '\\.  \\+  \\*' },
        ];
      },
      // Page 2 of the regex help: practical examples (pattern / meaning / a
      // string it would match). Uses only tokens valid in search and replace.
      regexExampleRows() {
        return [
          { p: '^090', d: T('Starts with “090”'), e: '090-1234-5678' },
          { p: '\\d{3}-\\d{4}', d: T('3 digits – 4 digits'), e: '123-4567' },
          { p: '@gmail\\.com$', d: T('A gmail.com address'), e: 'taro@gmail.com' },
          { p: '(?i)yahoo', d: T('“yahoo” in any case'), e: 'Yahoo / YAHOO' },
          { p: '田中|佐藤', d: T('Either of the two'), e: '田中花子' },
          { p: '.{12,}', d: T('12 characters or more'), e: 'long-passphrase' },
          { p: '\\.(jpg|png)$', d: T('Ends with .jpg or .png'), e: 'photo.png' },
        ];
      },
      fpVisible() {
        return this.filePicker.entries.filter((x) => x.is_dir || this.fpSelectable(x));
      },
      contactsTotal() {
        return (this.contactsImport.books || []).reduce((s, b) => s + (b.count || 0), 0);
      },
      tablesSelectedTitle() {
        const tb = (this.tablesImport.tables || []).find((x) => x.id === this.tablesImport.selected);
        return tb ? tb.title : '';
      },
      importExamplePh() {
        return T('CSV example) name,url,username,password\nGitHub,https://github.com,ktec,...\n\nJSON example) [{"name":"GitHub","url":"https://github.com"}]');
      },
      recordsById() {
        const m = {};
        for (const r of this.records) m[r.id] = r;
        return m;
      },
      // ---- password generator ----
      // The field's input rule (if any) narrows what the generator may produce, so
      // a generated value can never be rejected by the very rule that field carries.
      pwgenRule() { return this.pwgen.field ? this.fieldRule(this.pwgen.field) : null; },
      pwgenCharset() { const o = this.pwgenRule; return (o && o.charset) || ''; },
      pwgenIsHex() { return this.pwgenCharset === 'hex'; }, // fixed 0-9A-F alphabet, no class/symbol controls
      pwgenLookalikeUsable() { return !this.pwgenIsHex; },
      pwgenSymbolsAvail() { return this.pwgenAvail('symbols'); },
      // rows for the class list (with per-class availability and effective set)
      pwgenClassRows() {
        const meta = {
          upper: 'Uppercase (A–Z)', lower: 'Lowercase (a–z)',
          digits: 'Digits (0–9)', symbols: 'Symbols',
        };
        return PWGEN_CLASSES.map((k) => ({ k, label: meta[k], avail: this.pwgenAvail(k), set: this.pwgenClassSet(k) }));
      },
      // classes that will actually contribute characters: on + allowed + non-empty set
      pwgenActive() {
        return this.pwgenClassRows.filter((c) => this.pwgen[c.k] && c.avail && c.set.length);
      },
      // symbol chips (the whole master palette, marked selected / look-alike)
      pwgenSymbolChips() {
        return PWGEN_SETS.symbols.split('').map((ch) => ({
          ch, on: this.pwgen.symbolSet.indexOf(ch) >= 0, lookalike: PWGEN_LOOKALIKE.indexOf(ch) >= 0,
        }));
      },
      // hard bounds on total length, from the field rule (never below sum of the mins)
      pwgenHardMin() { const o = this.pwgenRule; return Math.max(1, (o && o.min) ? o.min : 1); },
      pwgenHardMax() { const o = this.pwgenRule; return Math.max(this.pwgenHardMin, Math.min(30, (o && o.max) ? o.max : 30)); },
      pwgenMinSum() { return this.pwgenActive.reduce((s, c) => s + (Number(this.pwgen.min[c.k]) || 0), 0); },
      pwgenMaxSum() {
        // sum of caps; a class with no cap contributes the whole length budget
        let s = 0;
        for (const c of this.pwgenActive) { const m = this.pwgen.max[c.k]; s += (m == null ? this.pwgenHardMax : m); }
        return s;
      },
      // the length slider's live floor/ceiling after reconciling every constraint
      pwgenMin() { return Math.max(this.pwgenHardMin, this.pwgenMinSum); },
      pwgenMax() { return Math.max(this.pwgenMin, Math.min(this.pwgenHardMax, this.pwgenMaxSum)); },
      pwgenStrength() {
        // entropy of the value actually produced: length x log2(effective alphabet)
        let pool = 0;
        for (const c of this.pwgenActive) pool += c.set.length;
        if (this.pwgenIsHex) pool = 16;
        const len = (this.pwgen.value || '').length;
        const bits = (pool > 1 && len) ? Math.round(len * Math.log2(pool)) : 0;
        let cls = 'w1', label = 'Weak';
        if (bits >= 128) { cls = 'w4'; label = 'Very strong'; }
        else if (bits >= 90) { cls = 'w3'; label = 'Strong'; }
        else if (bits >= 60) { cls = 'w2'; label = 'Fair'; }
        return { bits, cls, label, pct: Math.max(3, Math.min(100, Math.round((bits / 128) * 100))) };
      },
      // Whether "first character is a letter" can apply: at least one letter class is active.
      pwgenFirstAlphaUsable() { return this.pwgenActive.some((c) => c.k === 'upper' || c.k === 'lower'); },
      // Approximate number of possible passwords, shown in parentheses after the entropy.
      // Japanese UI gets myriad units (億/兆/垓…); other locales get a compact ×10ⁿ form.
      pwgenCombos() {
        let pool = 0;
        for (const c of this.pwgenActive) pool += c.set.length;
        if (this.pwgenIsHex) pool = 16;
        const len = (this.pwgen.value || '').length;
        if (pool < 2 || len < 1) return '';
        const combos = Math.pow(pool, len);
        if (!isFinite(combos) || combos < 2) return '';
        void this.locale; // re-evaluate when the in-app language changes
        let lang = (this.settingsForm && this.settingsForm.language) || 'auto';
        if (lang === 'auto') {
          lang = (typeof OC !== 'undefined' && OC.getLanguage && OC.getLanguage())
            || (document.documentElement && document.documentElement.lang) || 'en';
        }
        if (/^ja/.test(String(lang).toLowerCase())) return '（' + this.pwgenJaMyriad(combos) + '）';
        const exp = Math.floor(Math.log10(combos));
        const mant = combos / Math.pow(10, exp);
        const sup = String(exp).split('').map((d) => '⁰¹²³⁴⁵⁶⁷⁸⁹'[+d] || d).join('');
        return '(≈ ' + mant.toFixed(1) + '×10' + sup + ')';
      },
      pwgenNote() { return this.pwgen.field ? this.ruleHint(this.pwgen.field) : ''; },
    },
    watch: {
      // the codes of the one-time password fields of the open record, while it is open
      openDecrypted() { this.startTotp(); },
      // the picker floats above the dialogs, so it must never outlive the one that opened it
      modal() { this.iconPickerOpen = false; this.closePwGen(); },
      // another collection is another subject: the assistant starts a new conversation
      'current.id'() { this.aiClear(); },
    },
    async mounted() {
      rootProxy = this;
      this.ctxInstall();
      this.tipInstall();
      const rootEl = document.getElementById('regibase-root');
      this.version = (rootEl && rootEl.getAttribute('data-version')) || '';
      try { history.replaceState({ cid: null }, ''); } catch (e) { /* ignore */ }
      window.addEventListener('popstate', (e) => {
        if (!this.authenticated) return;
        if (this.modal) {
          // Back on a record form with unsaved changes asks first (review J7).
          if (this.modal.type === 'record' && !this.mayDiscardRecord()) {
            this.pushNav({ cid: this.current ? this.current.id : null });
            return;
          }
          this.modal = null;
          this.pushNav({ cid: this.current ? this.current.id : null });
          return;
        }
        const cid = e.state && e.state.cid;
        if (cid) this.selectCollection(cid, false);
        else this.goHome(false);
      });
      // Ctrl/Cmd+Z = undo the last change (ignored while typing in a field).
      window.addEventListener('keydown', (e) => {
        if (!this.authenticated) return;
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
          const el = document.activeElement;
          if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !el.readOnly) return;
          if (this.modal && this.modal.type !== 'history') return; // don't fight modal editing
          e.preventDefault();
          this.doUndo();
        }
      });
      await this.boot();
      this.authenticated = true;
      this.refreshUndo();
      this.aiLoad();
    },
    methods: {
      // reading this.locale makes every t() call re-evaluate when the language changes
      t(text, vars) { return this.locale, T(text, vars); },
      tn(key, n, one, many, vars) { return this.locale, TN(key, n, one, many, vars); },
      // brackets around a count: full-width in Chinese, Japanese and Korean, else ' ( )'
      paren(s) { return this.isCjkUi ? '（' + s + '）' : ' (' + s + ')'; },
      async applyLanguage(lang) {
        pluralLang = (lang && lang !== 'auto') ? lang : null;
        if (!lang || lang === 'auto') {
          i18nOverride = null;
        } else {
          try {
            const r = await api('i18n/' + encodeURIComponent(lang));
            i18nOverride = (r && r.translations) ? r.translations : {};
          } catch (e) { i18nOverride = null; }
        }
        this.locale++;
        // emoji names/keywords are language-specific too — drop them so the picker refetches
        this.emoji = { groups: [], names: {} };
        // built-in templates are translated server-side by the RegiBase language setting;
        // refresh the cached list so the picker matches the newly chosen language.
        if (this.authenticated && this.templates.length) { try { this.templates = await api('templates'); } catch (e) { /* keep previous */ } }
      },
      newCollDesc() {
        const name = this.current ? this.current.name : '';
        return this.xfer.mode === 'move'
          ? T('Create a new collection with the same fields as “{name}” and move the selected records into it.', { name })
          : T('Create a new collection with the same fields as “{name}” and copy the selected records into it.', { name });
      },
      transferLabel() {
        const n = this.xfer.recordIds.length;
        const toNew = this.xfer.targetId === '__newcoll__';
        const move = this.xfer.mode === 'move';
        if (toNew) return move ? TN('Move {n} items to new collection', n, 'Move {n} item to new collection') : TN('Copy {n} items to new collection', n, 'Copy {n} item to new collection');
        return move ? TN('Move {n} items', n, 'Move {n} item') : TN('Copy {n} items', n, 'Copy {n} item');
      },
      async boot() {
        // Fire the collections request up front so it overlaps with settings /
        // language loading instead of waiting for them (one fewer round-trip on boot).
        const collectionsP = api('collections').catch(() => null);
        try {
          const s = await api('settings'); this.settingsForm = s; this.theme = s.theme || 'auto';
          this.setAiWidth(s.ai_width);
          if (s.apps) this.apps = { contacts: s.apps.contacts !== false, tables: s.apps.tables !== false, calendar: s.apps.calendar !== false };
          this.languages = s.languages || [];
          if (s.language && s.language !== 'auto') await this.applyLanguage(s.language);
          this.deviceTag = s.device_tag || '';
          this.enc = { enabled: !!s.enc_enabled, unlocked: false, salt: s.enc_salt || '', verifier: s.enc_verifier || '', iter: Number(s.enc_kdf_iter) || rbcrypto.KDF_LEGACY, id: s.enc_key_id || '' };
          if (this.enc.enabled) await this.tryAutoUnlock();
          // a raw key an older version left in localStorage goes, whatever the state (review, second look)
          else { try { localStorage.removeItem(this.lsKey()); } catch (e) { /* ignore */ } }
        } catch (e) { /* ignore */ }
        this.applyTheme();
        try {
          if (window.matchMedia) {
            const mq = window.matchMedia('(prefers-color-scheme: dark)');
            const h = () => { if (this.theme === 'auto') this.applyTheme(); };
            mq.addEventListener ? mq.addEventListener('change', h) : mq.addListener(h);
          }
        } catch (e) { /* ignore */ }
        // templates power only the "New collection" picker; fetch them lazily
        // when that picker opens so the home screen appears as soon as collections load.
        const cols = await collectionsP;
        if (cols) { this.collections = cols; this.refreshUndo(); this.loadCategories(); } else { await this.loadCollections(); }
        // Return to the collection that was open before a **reload within the same
        // browsing session**. A new session — the browser was reopened, or the login
        // session was lost and re-established — starts at the home collection list.
        // sessionStorage is per browsing session (cleared when it ends); the 401
        // handler also clears the flag so a lost login session lands on home too.
        // The collection is only restored if it is still in the visible list, so a
        // secret (hidden) or deleted collection never reopens.
        try {
          let sameSession = false;
          try { sameSession = sessionStorage.getItem('rb-session') === '1'; sessionStorage.setItem('rb-session', '1'); } catch (e) { /* ignore */ }
          const saved = Number(localStorage.getItem('rb-open-coll') || 0);
          if (sameSession && saved && this.collections.some((c) => c.id === saved)) {
            await this.selectCollection(saved, false);
          }
        } catch (e) { /* ignore */ }
      },
      // ---- theme (follow Nextcloud, or force dark/light) ----
      parseColor(s) {
        if (!s) return null;
        s = s.trim();
        let m = s.match(/^#([0-9a-f]{3})$/i);
        if (m) { const h = m[1]; return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)]; }
        m = s.match(/^#([0-9a-f]{6})$/i);
        if (m) { const h = m[1]; return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]; }
        m = s.match(/rgba?\(([^)]+)\)/i);
        if (m) { const p = m[1].split(',').map((x) => parseFloat(x)); return [p[0], p[1], p[2]]; }
        return null;
      },
      detectNcDark() {
        try {
          const bg = getComputedStyle(document.body).getPropertyValue('--color-main-background');
          const rgb = this.parseColor(bg);
          if (rgb) { const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255; return lum < 0.5; }
        } catch (e) { /* ignore */ }
        return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      },
      applyTheme() {
        const dark = this.theme === 'dark' ? true : this.theme === 'light' ? false : this.detectNcDark();
        const el = document.getElementById('regibase-root');
        if (el) el.setAttribute('data-rbtheme', dark ? 'dark' : 'light');
      },
      async loadCollections() {
        const base = await api('collections');
        // Re-merge any secret collections revealed this session (the base list
        // excludes them). Keeps counts fresh and surfaces newly-added ones.
        if (secretPins.size) {
          const seen = new Set(base.map((c) => c.id));
          for (const pin of secretPins) {
            let extra = [];
            try { extra = await api('collections-reveal', { method: 'POST', body: JSON.stringify({ pin }) }); } catch (e) { extra = []; }
            for (const c of (extra || [])) { if (!seen.has(c.id)) { seen.add(c.id); base.push(c); } }
          }
          this.secretShown = base.some((c) => c.secret);
        }
        this.collections = base;
        this.refreshUndo();
        this.loadCategories();
      },
      async loadCategories() {
        try {
          const r = await api('collection-categories');
          this.applyCategories(r);
        } catch (e) { /* the list still shows, all under Uncategorized */ }
      },
      applyCategories(r) {
        this.catMap = (r && r.map) || {};
        this.catOrder = (r && Array.isArray(r.order)) ? r.order : [];
        this.catMeta = (r && r.meta && !Array.isArray(r.meta)) ? r.meta : {};
        if (Object.values(this.catMeta).some((m) => m && m.secret)) this.secretShown = true;
        if (this.catOpen && this.catOpen !== '' && !this.categoryNames.includes(this.catOpen)) this.catOpen = '';
      },
      async saveCategories(withOrder) {
        const body = { map: this.catMap };
        if (withOrder) body.order = this.catOrder;
        try {
          const r = await api('collection-categories', { method: 'PUT', body: JSON.stringify(body) });
          this.applyCategories(r);
        } catch (e) { this.showToast(T('Failed to save') + ': ' + (e.message || e)); }
      },
      /** Put a collection into a category ('' = Uncategorized). A new name goes to the end of the order. */
      async setCategory(cid, name) {
        name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        const m = { ...this.catMap };
        if (name) m[cid] = name; else delete m[cid];
        this.catMap = m;
        const newName = name && !this.catOrder.includes(name);
        if (newName) this.catOrder = this.categoryNames.filter((n) => n !== name).concat([name]);
        await this.saveCategories(newName);
      },
      // The category dialog (owner, 2026-11-07): name, icon, note, and secret with a 6-digit key.
      openCategoryEdit(g) {
        const m = g ? (this.catMeta[g.key] || {}) : {};
        this.catForm = { from: g ? g.key : '', name: g ? g.key : '', icon: m.icon || '', note: m.note || '', secret: !!m.secret, pin: '', hadSecret: !!m.secret, err: '', busy: false };
        this.iconPickerOpen = false;
        this.modal = { type: 'catEdit' };
      },
      async saveCategoryEdit() {
        const f = this.catForm;
        const name = String(f.name || '').replace(/\s+/g, ' ').trim();
        const pin = String(f.pin || '').trim();
        if (!name) { f.err = T('Enter a name for the category.'); return; }
        if (f.secret && pin !== '' && !/^\d{6}$/.test(pin)) { f.err = T('The secret key must be exactly 6 digits.'); return; }
        if (f.secret && !f.hadSecret && pin === '') { f.err = T('Set a 6-digit secret key to make this category secret.'); return; }
        f.busy = true; f.err = '';
        try {
          const r = await api('collection-category', { method: 'PUT', body: JSON.stringify({ from: f.from, name, icon: f.icon, note: f.note, secret: !!f.secret, pin }) });
          if (f.from && this.catOpen === f.from) this.catOpen = name;
          this.applyCategories(r);
          if (f.secret && pin) { secretPins.add(pin); this.secretShown = true; }
          this.modal = null;
          this.showToast(f.from ? T('Saved') : T('Category “{name}” added. Drag collections onto its heading, or choose it in Collection settings.', { name }), f.from ? undefined : 6000);
        } catch (e) { f.err = e.message || String(e); }
        finally { f.busy = false; }
      },
      // One category open at a time: opening one closes the other; a second click closes it.
      toggleCat(key) { this.catOpen = this.catOpen === key ? null : key; },
      openCategoryModal(c) {
        this.modal = { type: 'category', cid: c.id, name: c.name, cat: this.catMap[c.id] || '' };
      },
      async saveCategoryModal() {
        const m = this.modal; if (!m || m.type !== 'category') return;
        this.modal = null;
        await this.setCategory(m.cid, m.cat);
      },
      async dissolveCategory(g) {
        if (g.items.length && !confirm(T('Move the {n} collections of “{name}” to Uncategorized? The collections themselves are not changed.', { n: g.items.length, name: g.name }))) return;
        const m = {};
        for (const [id, n] of Object.entries(this.catMap)) if (n !== g.key) m[id] = n;
        this.catMap = m;
        this.catOrder = this.catOrder.filter((n) => n !== g.key);
        if (this.catOpen === g.key) this.catOpen = '';
        await this.saveCategories(true);
      },
      ctxCat(e, g) {
        if (ctxSeen === e) return;
        ctxSeen = e; e.preventDefault();
        if (g.fixed) { this.ctxShow(e, g.name, [{ label: T('Collections in no category. Always at the top.'), disabled: true }]); return; }
        const names = this.categoryNames; const at = names.indexOf(g.key);
        const step = (by) => { this.catDrag.from = g.key; return this.catDrop({ key: names[at + by] }); };
        this.ctxShow(e, g.name, [
          { label: T('Edit category…'), run: () => this.openCategoryEdit(g) },
          ...(onPhone() && at >= 0 ? [{ sep: true },
            { label: T('Move up'), disabled: at === 0, run: () => step(-1) },
            { label: T('Move down'), disabled: at === names.length - 1, run: () => step(1) }] : []),
          { sep: true },
          { label: T('Remove category (move its collections to Uncategorized)'), danger: true, run: () => this.dissolveCategory(g) },
        ]);
      },
      // a category heading: dragged to reorder the categories, or a collection dropped on it
      catDragStart(g, e) {
        if (g.fixed) { if (e) e.preventDefault(); return; }
        this.hideCollTip();
        this.catDrag.from = g.key;
        try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', 'cat:' + g.key); } catch (_) { /* ignore */ }
      },
      catDragOver(g) {
        if (this.collDrag.from !== null) { this.collDrag.overCat = g.key; this.collDrag.over = null; return; }
        if (this.catDrag.from === null) return;
        this.catDrag.over = (!g.fixed && g.key !== this.catDrag.from) ? g.key : null;
      },
      catDragLeave(g) {
        if (this.catDrag.over === g.key) this.catDrag.over = null;
        if (this.collDrag.overCat === g.key) this.collDrag.overCat = null;
      },
      async catDrop(g) {
        if (this.collDrag.from !== null) {
          const c = this.collections[this.collDrag.from];
          this.cDragEnd();
          if (c && (this.catMap[c.id] || '') !== g.key) await this.setCategory(c.id, g.key);
          return;
        }
        const from = this.catDrag.from;
        this.catDragEnd();
        if (from === null || g.fixed || from === g.key) return;
        const names = this.categoryNames.slice();
        const a = names.indexOf(from), b = names.indexOf(g.key);
        if (a < 0 || b < 0) return;
        names.splice(a, 1); names.splice(b, 0, from);
        this.catOrder = names;
        await this.saveCategories(true);
      },
      catDragEnd() { this.catDrag.from = null; this.catDrag.over = null; },
      // "Secret toggle" button: if secret collections are shown, hide them again;
      // otherwise open the 6-digit prompt to reveal them for this session.
      openSecretToggle() {
        if (this.secretShown) { this.hideSecretCollections(); return; }
        this.secretForm = { cells: ['', '', '', '', '', ''], pin: '', err: '', busy: false };
        this.modal = { type: 'secretReveal' };
        this.$nextTick(() => { const c = this.$refs.cells; if (c && c[0]) c[0].focus(); });
      },
      // ---- 6-digit secret key: one box per digit (OTP-style) ----
      syncSecretPin() { this.secretForm.pin = this.secretForm.cells.join(''); },
      onSecretCellInput(i, e) {
        const ch = (e.target.value || '').replace(/\D/g, '').slice(-1);
        this.secretForm.cells[i] = ch;
        e.target.value = ch; // reflect (strips any non-digit)
        this.secretForm.err = '';
        this.syncSecretPin();
        const c = this.$refs.cells;
        if (ch && i < 5 && c && c[i + 1]) c[i + 1].focus();
      },
      onSecretCellKey(i, e) {
        const c = this.$refs.cells;
        if (e.key === 'Backspace') {
          if (!this.secretForm.cells[i] && i > 0) {
            e.preventDefault();
            this.secretForm.cells[i - 1] = '';
            this.syncSecretPin();
            if (c && c[i - 1]) c[i - 1].focus();
          } else if (this.secretForm.cells[i]) {
            this.secretForm.cells[i] = '';
            this.syncSecretPin();
          }
        } else if (e.key === 'ArrowLeft' && i > 0 && c && c[i - 1]) { e.preventDefault(); c[i - 1].focus(); }
        else if (e.key === 'ArrowRight' && i < 5 && c && c[i + 1]) { e.preventDefault(); c[i + 1].focus(); }
        else if (e.key === 'Enter') { this.submitSecretReveal(); }
      },
      onSecretPaste(e) {
        const t = ((e.clipboardData && e.clipboardData.getData('text')) || '').replace(/\D/g, '').slice(0, 6);
        if (!t) return;
        e.preventDefault();
        const cells = ['', '', '', '', '', ''];
        for (let j = 0; j < t.length; j++) cells[j] = t[j];
        this.secretForm.cells = cells;
        this.secretForm.err = '';
        this.syncSecretPin();
        const c = this.$refs.cells;
        const fi = Math.min(t.length, 5);
        if (c && c[fi]) c[fi].focus();
      },
      async submitSecretReveal() {
        const pin = String(this.secretForm.pin || '').trim();
        if (!/^\d{6}$/.test(pin)) { this.secretForm.err = T('Enter the 6-digit secret key.'); return; }
        this.secretForm.busy = true; this.secretForm.err = '';
        let matches = [];
        try { matches = await api('collections-reveal', { method: 'POST', body: JSON.stringify({ pin }) }); }
        catch (e) { this.secretForm.busy = false; this.secretForm.err = T('Failed') + ': ' + (e.message || e); return; }
        this.secretForm.busy = false;
        const before = Object.values(this.catMeta).filter((m) => m && m.secret).length;
        if (!matches || !matches.length) {
          await this.loadCategories();   // the key may open a secret category that holds no collection yet
          if (Object.values(this.catMeta).filter((m) => m && m.secret).length <= before) { this.secretForm.err = T('No secret collection matches that key.'); return; }
        }
        secretPins.add(pin); this.secretShown = true;
        await this.loadCollections();
        this.modal = null;
        this.showToast(TN('{n} secret collection(s) shown', matches.length, '{n} secret collection shown', '{n} secret collections shown'));
      },
      // Hide every revealed secret collection again (forget the entered keys).
      async hideSecretCollections() {
        secretPins.clear(); this.secretShown = false;
        try { await api('collections-hide', { method: 'POST', body: '{}' }); } catch (e) { /* the categories stay open until the session ends */ }
        await this.loadCollections();
        // if the collection currently open is now hidden (a secret one, or one in a secret category), return to the home view
        if (this.current && (this.current.secret || !this.collections.some((c) => c.id === this.current.id))) { this.current = null; this.records = []; }
        this.showToast(T('Secret collections hidden'));
      },
      async selectCollection(id, push = true) {
        this.pin = null;   // records held at the front or back of a name-sorted list are let go on leaving
        // a password-protected share must be unlocked (once per session) before opening
        const meta = this.collections.find((c) => c.id === id);
        if (meta && meta.shared_with_me && meta.has_password && !sharedUnlocked[id]) {
          this.promptShareUnlock(id, meta.name, () => this.selectCollection(id, push));
          return;
        }
        this.sidebarOpen = false; this.search = ''; this.selectedIds = [];
        this.note = { id: null };
        const other = !this.current || this.current.id !== id;
        this.current = await api('collections/' + id);
        // remember the open collection so a page reload returns to it (see boot())
        try { localStorage.setItem('rb-open-coll', String(id)); } catch (e) { /* ignore */ }
        this.secretUnlocked = { ...this.secretUnlocked, [id]: !!sharedKeys[id] };
        await this.loadRecords();
        // another collection begins at its top on a phone: its tools scroll away with the list on a low screen
        if (other && onPhone()) this.$nextTick(() => { const el = this.contentEl(); if (el) el.scrollTop = 0; });
        if (push) this.pushNav({ cid: id });
      },
      pushNav(state) { try { history.pushState(state, ''); } catch (e) { /* ignore */ } },
      async loadRecords() {
        if (!this.current) return;
        const params = [];
        if (this.search) params.push('q=' + encodeURIComponent(this.search));
        if (this.search && this.searchRegex) params.push('regex=1');
        if (this.current.record_sort) params.push('sort=' + encodeURIComponent(this.normSort(this.current.record_sort)));
        const qs = params.length ? '?' + params.join('&') : '';
        // A newer request (another collection, another search) wins: an answer arriving
        // late used to put A's records on B's page, and saving one then overwrote it with
        // B's fields (review J5).
        const cid = this.current.id;
        const seq = (this.recSeq = (this.recSeq || 0) + 1);
        const under = this.keyIdFor(this.current);   // the key their secret values are under, as far as this page knows
        let got;
        try {
          got = await api('collections/' + cid + '/records' + qs);
        } catch (e) {
          // A broken pattern is refused by the server, not taken as "everything matches" (review P13).
          if (e.code !== 'bad_regex') throw e;
          if (seq !== this.recSeq) return;
          this.searchBad = true; this.records = []; return;
        }
        if (seq !== this.recSeq || !this.current || this.current.id !== cid) return;
        this.searchBad = false;
        this.records = got; this.recordsKey = under;
        this.renderLimit = 200;
        this.refreshUndo();
        // encrypt any import-left plaintext secrets in the background (no await)
        this.autoEncryptCurrent();
      },
      toggleSelectionMode() {
        this.selectionMode = !this.selectionMode;
        try { localStorage.setItem('rb-selmode', this.selectionMode ? '1' : '0'); } catch (e) {}
        if (!this.selectionMode) { this.clearSelection(); }
      },
      // Infinite scroll: when the scroll container nears its bottom, reveal 50
      // more rows (no need to press "Show more"). Self-limiting because each
      // batch grows the content well past the trigger threshold.
      onScrollNearBottom(e) {
        const el = e.target;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 260 && this.renderLimit < this.records.length) {
          this.renderLimit += 50;
        }
      },
      contentEl() { return document.querySelector('#regibase-root .content'); },
      scrollToTop() { const el = this.contentEl(); if (el) el.scrollTo({ top: 0, behavior: 'smooth' }); },
      scrollToBottom() {
        this.renderLimit = Math.max(this.renderLimit, this.records.length);
        this.$nextTick(() => { const el = this.contentEl(); if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); });
      },
      async copyRecord(rec) {
        const lines = [];
        for (const f of this.current.fields) {
          let v = rec.data[f.key];
          if (v == null || v === '') continue;
          if (f.type === 'image' || f.type === 'image_crop') { lines.push(f.label + ': ' + T('[image]')); continue; }
          if (f.type === 'file') { lines.push(f.label + ': ' + this.fileName(v)); continue; }
          if (f.secret) v = await this.secretPlain(v);
          lines.push(f.label + ': ' + v);
        }
        const text = lines.join('\n');
        navigator.clipboard.writeText(text).then(() => this.showToast(T('Copied the whole card'))).catch(() => this.showToast(T('Copy failed')));
      },
      // Grab-to-scroll for the spreadsheet view's scrollable area (mouse only;
      // touch keeps native panning). The frozen 1st column stays clickable.
      tableDown(e) {
        if (e.pointerType && e.pointerType !== 'mouse') return;
        if (e.button != null && e.button !== 0) return;
        const t = e.target;
        if (t && (t.closest('.rt-frozen') || t.closest('input, button, a'))) return;
        const wrap = e.currentTarget;
        this.tableDrag = { active: true, startX: e.clientX, startScroll: wrap.scrollLeft, el: wrap, pid: e.pointerId };
        try { wrap.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        e.preventDefault();
      },
      tableMove(e) {
        if (!this.tableDrag.active || !this.tableDrag.el) return;
        this.tableDrag.el.scrollLeft = this.tableDrag.startScroll - (e.clientX - this.tableDrag.startX);
      },
      tableUp() {
        if (!this.tableDrag.active) return;
        try { this.tableDrag.el.releasePointerCapture(this.tableDrag.pid); } catch (err) { /* ignore */ }
        this.tableDrag = { active: false, startX: 0, startScroll: 0, el: null, pid: null };
      },
      async setView(v) {
        if (!this.current || this.current.view === v) return;
        // recipients without settings rights change the view locally only (not persisted)
        if (!this.canSettings) { this.current.view = v; return; }
        const c = await api('collections/' + this.current.id, { method: 'PATCH', body: JSON.stringify({ view: v }) });
        this.current.view = c.view;
        const inList = this.collections.find((x) => x.id === this.current.id);
        if (inList) inList.view = c.view;
      },
      normSort(s) { return (s === 'kana_title' || s === 'kana_reading') ? 'title_asc' : s; },
      async setSort(v) {
        this.pin = null;
        if (!this.current || this.normSort(this.current.record_sort) === v) return;
        if (!this.canSettings) { this.current.record_sort = v; await this.loadRecords(); return; }
        const c = await api('collections/' + this.current.id, { method: 'PATCH', body: JSON.stringify({ record_sort: v }) });
        this.current.record_sort = c.record_sort;
        const inList = this.collections.find((x) => x.id === this.current.id);
        if (inList) inList.record_sort = c.record_sort;
        await this.loadRecords();
      },
      xferSample(sf) {
        for (const id of this.xfer.recordIds) {
          const rec = this.recordsById[id];
          if (!rec) continue;
          const v = rec.data[sf.key];
          if (v == null || v === '') continue;
          if (sf.secret) return '••••••';
          if (sf.type === 'image' || sf.type === 'image_crop') return T('🖼 Image');
        if (sf.type === 'file') return T('📎 File');
          const s = String(v).replace(/\s+/g, ' ').trim();
          return s.length > 28 ? s.slice(0, 28) + '…' : s;
        }
        return '';
      },
      // In a collection shared with you, attachments are read from the owner's files (?c=).
      attachQ() { return this.current && this.current.is_owner === false ? '?c=' + this.current.id : ''; },
      // A file id is a number. The value comes from the record, which an import or the API
      // can fill with any text: '../../ocs/…' sent a request to another path (review J16).
      isFileId(id) { return id != null && /^\d+$/.test(String(id)); },
      imgUrl(id) { return this.isFileId(id) ? BASE + 'api/images/' + id + this.attachQ() : ''; },
      imageSrc(rec) {
        const f = this.current.fields.find((x) => (x.type === 'image' || x.type === 'image_crop') && rec.data[x.key]);
        return f ? this.imgUrl(rec.data[f.key]) : '';
      },
      cellPreview(rec, f) {
        // a secret not shared with the viewer: the server does not send its value at all
        if (f.secret && this.secretsMasked) return '🔒';
        const v = rec.data[f.key];
        if (v == null || v === '') return '';
        if (f.secret) return '••••••••';
        if (f.type === 'image' || f.type === 'image_crop') return '🖼';
        if (f.type === 'file') return '📎';
        const s = String(v);
        return s.length > 40 ? s.slice(0, 40) + '…' : s;
      },
      // Resolve a saved field's own concat separator (placed after it in a group).
      fieldSep(f) {
        if (!f) return '';
        switch (f.concat_sep) {
          case 'none': return '';
          case 'fullspace': return '　';
          case 'custom': return f.concat_sep_char || '';
          default: return ' ';
        }
      },
      // Combine a group's field values (field order), each pair joined by the
      // earlier field's own separator. Empty values are skipped, but a paren
      // separator ('paren' = half-width, 'parenfull' = full-width) is carried
      // forward even when its own field is empty — so 名 being blank still yields
      // 姓（ふりがなせいふりがなめい）. Open brackets are closed (LIFO) at the end,
      // and a bracket replaces any pending text separator in front of it.
      concatText(rec, members) {
        let out = ''; let started = false;
        let pendingText = '';       // text separator to place before the next value
        const pendingParens = [];   // paren separators to open before the next value
        const closers = [];
        for (const m of members) {
          const v = rec.data ? rec.data[m.key] : '';
          const isParen = (m.concat_sep === 'paren' || m.concat_sep === 'parenfull');
          if (v != null && v !== '') {
            const val = m.secret ? '••••••••' : String(v);
            if (!started) { out = val; started = true; }
            else if (pendingParens.length) {
              for (const t of pendingParens) { out += (t === 'parenfull' ? '（' : '('); closers.push(t === 'parenfull' ? '）' : ')'); }
              out += val;
            } else { out += pendingText + val; }
            pendingParens.length = 0; pendingText = '';
            // this field's own separator becomes the baseline for the next value
            if (isParen) pendingParens.push(m.concat_sep); else pendingText = this.fieldSep(m);
          } else if (isParen) {
            pendingParens.push(m.concat_sep); // empty field: still honour its paren
          }
        }
        while (closers.length) out += closers.pop();
        return out;
      },
      // Text shown for a table column (real field, concat group, or emphasis title).
      colText(rec, col) {
        if (!col) return '';
        if (col.kind === 'title') return rec.title;
        if (col.kind === 'concat') return this.concatText(rec, col.members);
        return this.cellPreview(rec, col.field);
      },
      colImg(rec, col) {
        if (col && col.kind === 'field' && (col.field.type === 'image' || col.field.type === 'image_crop')) {
          const v = rec.data && rec.data[col.field.key]; return v ? this.imgUrl(v) : '';
        }
        return '';
      },
      readFileAsDataURL(file) {
        return new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result || ''));
          r.onerror = () => reject(new Error(T('Could not load the image')));
          r.readAsDataURL(file);
        });
      },
      /** form: the record's form the picture was chosen in; another record may be open by the time it has been sent */
      postImage(dataUrl, key, form) {
        return api('images', { method: 'POST', body: JSON.stringify({ dataUrl, collection_id: this.current ? this.current.id : 0 }) })
          .then(({ id }) => { form[key] = id; });
      },
      async handleImageFile(file, f) {
        if (!file) return;
        const form = this.form;
        if (file.type && file.type.indexOf('image/') !== 0) { alert(T('Please choose an image file')); return; }
        if (f.type === 'image_crop') {
          try { const dataUrl = await this.readFileAsDataURL(file); if (form === this.form) this.openCropper(dataUrl, f); }
          catch (e) { alert(T('Could not load the image')); }
          return;
        }
        const o = (f.options && typeof f.options === 'object') ? f.options : {};
        const max = o.max === 0 ? 0 : (o.max > 0 ? o.max : 1600);
        try {
          const dataUrl = max > 0 ? await this.downscaleImage(file, max, 0.85, o.format || 'jpeg') : await this.readFileAsDataURL(file);
          await this.postImage(dataUrl, f.key, form);
        } catch (err) { alert(T('Failed to import the image') + ': ' + (err.message || err)); }
      },
      onImagePick(e, f) {
        const file = e.target.files && e.target.files[0];
        this.handleImageFile(file, f).finally(() => { e.target.value = ''; });
      },
      onImageDrop(e, f) {
        this.dropKey = null;
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        this.handleImageFile(file, f);
      },
      onDropLeave(key) { if (this.dropKey === key) this.dropKey = null; },
      // ---- cropper ----
      parseRatio(str) {
        if (!str || str === 'free') return null;
        const m = String(str).split(':').map(Number);
        return (m.length === 2 && m[0] > 0 && m[1] > 0) ? m[0] / m[1] : null;
      },
      initCropBox(W, H, ratio) {
        if (!ratio) return { x: Math.round(W * 0.1), y: Math.round(H * 0.1), w: Math.round(W * 0.8), h: Math.round(H * 0.8) };
        let w = W, h = w / ratio;
        if (h > H) { h = H; w = h * ratio; }
        w = Math.round(w * 0.9); h = Math.round(h * 0.9);
        return { x: Math.round((W - w) / 2), y: Math.round((H - h) / 2), w, h };
      },
      openCropper(src, f) {
        const o = (f.options && typeof f.options === 'object') ? f.options : {};
        const ratioLabel = o.ratio || '1:1';
        const ratio = this.parseRatio(ratioLabel);
        const out = o.out > 0 ? o.out : 600;
        const img = new Image();
        img.onload = () => {
          let maxW = 480, maxH = 380;
          // on a phone the picture has to fit the dialog, or the corners to drag are cut off
          if (onPhone()) {
            maxW = Math.min(maxW, window.innerWidth - 36);
            maxH = Math.max(110, Math.min(maxH, window.innerHeight - 220));
          }
          const s = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1);
          const dw = Math.max(1, Math.round(img.naturalWidth * s));
          const dh = Math.max(1, Math.round(img.naturalHeight * s));
          this._cropImg = img;
          this.cropper = { open: true, key: f.key, src, imgW: img.naturalWidth, imgH: img.naturalHeight, dispW: dw, dispH: dh, ratio, ratioLabel, out, format: o.format || 'jpeg', box: this.initCropBox(dw, dh, ratio), drag: null, busy: false };
        };
        img.onerror = () => alert(T('Could not load the image'));
        img.src = src;
      },
      recropCurrent(f) { if (this.form[f.key]) this.openCropper(this.imgUrl(this.form[f.key]), f); },
      cropDown(e, mode, corner) {
        const stage = document.querySelector('#regibase-root .crop-stage');
        this.cropper.drag = { mode, corner, sx: e.clientX, sy: e.clientY, box: { ...this.cropper.box }, stage: stage ? stage.getBoundingClientRect() : { left: 0, top: 0 } };
        const mv = (ev) => this.cropMove(ev);
        const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); if (this.cropper) this.cropper.drag = null; };
        window.addEventListener('pointermove', mv);
        window.addEventListener('pointerup', up);
      },
      cropMove(e) {
        const S = this.cropper; const d = S && S.drag; if (!d) return;
        const W = S.dispW, H = S.dispH, MIN = 24;
        if (d.mode === 'move') {
          const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
          S.box = {
            x: Math.min(Math.max(0, d.box.x + dx), W - d.box.w),
            y: Math.min(Math.max(0, d.box.y + dy), H - d.box.h),
            w: d.box.w, h: d.box.h,
          };
          return;
        }
        const px = Math.min(Math.max(0, e.clientX - d.stage.left), W);
        const py = Math.min(Math.max(0, e.clientY - d.stage.top), H);
        const b = d.box, ratio = S.ratio;
        let ax, ay, dirX, dirY;
        if (d.corner === 'br') { ax = b.x; ay = b.y; dirX = 1; dirY = 1; }
        else if (d.corner === 'tl') { ax = b.x + b.w; ay = b.y + b.h; dirX = -1; dirY = -1; }
        else if (d.corner === 'tr') { ax = b.x; ay = b.y + b.h; dirX = 1; dirY = -1; }
        else { ax = b.x + b.w; ay = b.y; dirX = -1; dirY = 1; }
        let nw = Math.max(MIN, (px - ax) * dirX);
        let nh = ratio ? nw / ratio : Math.max(MIN, (py - ay) * dirY);
        const maxW = dirX > 0 ? W - ax : ax;
        const maxH = dirY > 0 ? H - ay : ay;
        if (nw > maxW) { nw = maxW; if (ratio) nh = nw / ratio; }
        if (nh > maxH) { nh = maxH; if (ratio) nw = nh * ratio; }
        nw = Math.max(MIN, nw); nh = Math.max(MIN, nh);
        S.box = { x: dirX > 0 ? ax : ax - nw, y: dirY > 0 ? ay : ay - nh, w: nw, h: nh };
      },
      async confirmCrop() {
        const S = this.cropper; const form = this.form;
        if (!this._cropImg) return;
        this.cropper.busy = true;
        try {
          const scale = S.imgW / S.dispW;
          const sx = S.box.x * scale, sy = S.box.y * scale, sw = S.box.w * scale, sh = S.box.h * scale;
          const outW = S.ratio ? Math.round(S.out) : Math.round(Math.min(S.out, sw));
          const outH = S.ratio ? Math.round(S.out / S.ratio) : Math.max(1, Math.round(outW * (sh / sw)));
          const cv = document.createElement('canvas');
          cv.width = outW; cv.height = Math.max(1, outH);
          cv.getContext('2d').drawImage(this._cropImg, sx, sy, sw, sh, 0, 0, outW, outH);
          const dataUrl = cv.toDataURL(this.formatMime(S.format || 'jpeg'), 0.9);
          await this.postImage(dataUrl, S.key, form);
          this.cropper.open = false;
        } catch (e) { alert(T('Failed to crop') + ': ' + (e.message || e)); }
        finally { this.cropper.busy = false; }
      },
      // ---- file / notes attachments ----
      setFileMeta(id, meta) { this.fileMetaCache = { ...this.fileMetaCache, [String(id)]: meta }; },
      async loadFileMeta(id) {
        id = String(id);
        if (!this.isFileId(id) || this.fileMetaCache[id]) return;
        this.setFileMeta(id, { id, name: T('Loading…'), ext: '', is_note: false, _loading: true });
        try { this.setFileMeta(id, await api('files/' + id + '/meta' + this.attachQ())); }
        catch (e) { this.setFileMeta(id, { id, name: T('(not found)'), ext: '', is_note: false, _missing: true }); }
      },
      preloadFileMetas(fields, data) {
        for (const f of fields) if (f.type === 'file' && data[f.key]) this.loadFileMeta(data[f.key]);
      },
      fileName(id) { const m = this.fileMetaCache[String(id)]; return m ? m.name : T('Attachment'); },
      fileIcon(id) {
        const m = this.fileMetaCache[String(id)];
        const ext = m ? m.ext : '';
        return ({ pdf: '📕', docx: '📘', xlsx: '📗', odt: '📄', ods: '📊', odp: '📙', md: '📝', txt: '📝' })[ext] || (m && m.is_note ? '📝' : '📎');
      },
      async openAttachment(id) {
        if (!this.isFileId(id)) return;
        id = String(id);
        let m = this.fileMetaCache[id];
        if (!m || m._loading) { await this.loadFileMeta(id); m = this.fileMetaCache[id]; }
        // the owner's file is not in your Files: it can be downloaded, not opened there
        if (!this.isOwner) { this.downloadAttachment(id); return; }
        const url = (m && m.is_note) ? NC('/apps/notes/note/' + id) : NC('/f/' + id);
        window.open(url, '_blank', 'noopener');
      },
      downloadAttachment(id) {
        if (!this.isFileId(id)) return;
        const a = document.createElement('a');
        a.href = BASE + 'api/files/' + id + this.attachQ(); a.download = ''; a.rel = 'noopener';
        document.body.appendChild(a); a.click(); a.remove();
      },
      async handleDocFile(file, f) {
        if (!file) return;
        const form = this.form;
        const name = file.name || '';
        const ext = (name.split('.').pop() || '').toLowerCase();
        if (!['pdf', 'odt', 'ods', 'odp', 'docx', 'xlsx'].includes(ext)) { alert(T('Supported formats: PDF / Word (docx) / Excel (xlsx) / ODF (odt, ods, odp)')); return; }
        try {
          const dataUrl = await this.readFileAsDataURL(file);
          const res = await api('files', { method: 'POST', body: JSON.stringify({ dataUrl, name, collection_id: this.current ? this.current.id : 0 }) });
          form[f.key] = res.id;
          this.setFileMeta(res.id, { id: res.id, name: res.name, ext, is_note: false, kind: ext === 'pdf' ? 'pdf' : 'office' });
          this.showToast(T('File attached'));
        } catch (e) { alert(T('Failed to import the file') + ': ' + (e.message || e)); }
      },
      onDocPick(e, f) { const file = e.target.files && e.target.files[0]; this.handleDocFile(file, f).finally(() => { e.target.value = ''; }); },
      onDocDrop(e, f) { this.dropKey = null; const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; this.handleDocFile(file, f); },
      // ---- app's own file browser (proper "Select"/"Cancel"; Select disabled until a file is chosen) ----
      pickImageFromNc(f) { this.openFilePicker(f, 'image'); },
      pickDocFromNc(f) { this.openFilePicker(f, 'doc'); },
      openFilePicker(field, mode) {
        this.filePicker = { open: true, field, mode, path: '', parent: null, entries: [], selected: null, loading: true, error: '' };
        this.fpLoad('');
      },
      async fpLoad(path) {
        this.filePicker.loading = true; this.filePicker.error = ''; this.filePicker.selected = null;
        try {
          const r = await api('files/browse?path=' + encodeURIComponent(path));
          this.filePicker.path = r.path || '';
          this.filePicker.parent = (r.parent === undefined ? null : r.parent);
          this.filePicker.entries = Array.isArray(r.entries) ? r.entries : [];
        } catch (e) {
          this.filePicker.error = T('Could not open the folder');
          this.filePicker.entries = [];
        } finally { this.filePicker.loading = false; }
      },
      fpSelectable(x) {
        if (x.is_dir) return false;
        if (this.filePicker.mode === 'folder') return false; // folder mode: pick a location, not a file
        if (this.filePicker.mode === 'image') return !!x.is_image;
        const ext = (x.name.split('.').pop() || '').toLowerCase();
        if (this.filePicker.mode === 'pw' || this.filePicker.mode === 'pwr') return ['kdbx', 'csv', 'json', 'txt'].includes(ext);
        return ['pdf', 'odt', 'ods', 'odp', 'docx', 'xlsx', 'md', 'txt'].includes(ext);
      },
      fpIcon(x) {
        if (x.is_image) return '🖼';
        const ext = (x.name.split('.').pop() || '').toLowerCase();
        if (ext === 'pdf') return '📕';
        if (ext === 'kdbx') return '🔑';
        if (['odt', 'docx'].includes(ext)) return '📄';
        if (['ods', 'xlsx'].includes(ext)) return '📊';
        if (['odp'].includes(ext)) return '📑';
        if (['md', 'txt'].includes(ext)) return '📝';
        return '📄';
      },
      fpUp() { if (this.filePicker.parent !== null && !this.filePicker.loading) this.fpLoad(this.filePicker.parent); },
      fpClick(x) { if (x.is_dir) this.fpLoad(x.path); else this.filePicker.selected = x; },
      fpDbl(x) { if (!x.is_dir) { this.filePicker.selected = x; this.fpConfirm(); } },
      fpCancel() { this.filePicker.open = false; this.filePicker.selected = null; },
      // Browse Files to pick an attachment folder. target 'settings' fills the
      // base folder in Settings; anything else fills this collection's folder.
      openFolderPicker(target) {
        this.filePicker = { open: true, field: null, mode: 'folder', target: (target === 'settings' ? 'settings' : 'coll'), path: '', parent: null, entries: [], selected: null, loading: true, error: '' };
        this.fpLoad('');
      },
      fpConfirmFolder() {
        if (this.filePicker.target === 'settings') this.settingsForm.files_folder = this.filePicker.path || '';
        else this.collForm.files_folder = this.filePicker.path || '';
        this.filePicker.open = false;
      },
      async fpConfirm() {
        const x = this.filePicker.selected;
        if (!x || x.is_dir) return;
        const f = this.filePicker.field;
        const mode = this.filePicker.mode;
        this.filePicker.open = false;
        if (mode === 'pw' || mode === 'pwr') { await this.pwFromNc(mode === 'pw' ? this.pw : this.pwr, x); return; }
        if (mode === 'image') {
          if (!x.is_image) { this.showToast(T('Please choose an image file')); return; }
          if (f.type === 'image_crop') { this.openCropper(this.imgUrl(x.id), f); }
          else { this.form[f.key] = String(x.id); }
          return;
        }
        this.form[f.key] = String(x.id);
        try { this.setFileMeta(x.id, await api('files/' + x.id + '/meta')); }
        catch (e) { this.setFileMeta(x.id, { id: x.id, name: x.name, mime: x.mime, ext: (x.name.split('.').pop() || '').toLowerCase(), is_note: false }); }
      },
      async openNotePicker(f) {
        this.notePicker = { open: true, key: f.key, allNotes: [], categories: [], category: null, step: 'cat', loading: true, error: '' };
        try {
          const resp = await notesApi('/notes');
          const list = Array.isArray(resp) ? resp : (resp && Array.isArray(resp.notesData) ? resp.notesData : []);
          const notes = list.filter((n) => n && !n.error && n.id);
          const map = {};
          for (const n of notes) { const c = n.category || ''; map[c] = (map[c] || 0) + 1; }
          this.notePicker.allNotes = notes;
          this.notePicker.categories = Object.keys(map).sort((a, b) => a.localeCompare(b, 'ja')).map((c) => ({ name: c, count: map[c] }));
        } catch (e) { this.notePicker.error = e.message || String(e); }
        finally { this.notePicker.loading = false; }
      },
      selectNoteCategory(cat) { this.notePicker.category = cat; this.notePicker.step = 'notes'; },
      notesInCategory() {
        const cat = this.notePicker.category || '';
        return this.notePicker.allNotes.filter((n) => (n.category || '') === cat).sort((a, b) => (b.modified || 0) - (a.modified || 0));
      },
      pickNote(n) {
        const key = this.notePicker.key;
        this.form[key] = String(n.id);
        this.setFileMeta(n.id, { id: n.id, name: (n.title || T('Note')) + '.md', ext: 'md', is_note: true, kind: 'note' });
        this.notePicker.open = false;
        this.showToast(T('Note attached'));
      },
      formatMime(format) { return format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg'; },
      downscaleImage(file, max, quality, format) {
        return new Promise((resolve, reject) => {
          const img = new Image();
          const url = URL.createObjectURL(file);
          img.onload = () => {
            URL.revokeObjectURL(url);
            let w = img.naturalWidth, h = img.naturalHeight;
            if (w > max || h > max) { const s = Math.min(max / w, max / h); w = Math.round(w * s); h = Math.round(h * s); }
            const cv = document.createElement('canvas');
            cv.width = w; cv.height = h;
            cv.getContext('2d').drawImage(img, 0, 0, w, h);
            const mime = this.formatMime(format || (file.type === 'image/png' ? 'png' : 'jpeg'));
            resolve(cv.toDataURL(mime, quality));
          };
          img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(T('Could not load the image'))); };
          img.src = url;
        });
      },
      async openSettings() {
        try { this.settingsForm = await api('settings'); } catch (e) { this.settingsForm = { files_folder: 'RegiBase', theme: this.theme }; }
        const a = parseAiWidth(this.settingsForm.ai_width);
        this.settingsForm.aiWidthW = a.w; this.settingsForm.aiWidthU = a.u;
        this.settingsTab = 'look';
        this.modal = { type: 'settings' };
      },
      previewTheme() { this.theme = this.settingsForm.theme || 'auto'; this.applyTheme(); },
      // ---- the right button (the owner, 2026-10-04) ----
      // The browser's own menu is kept away everywhere inside #regibase-root; the app's menu
      // stands in with only what the screen already offers, calling the same methods the
      // buttons do and keeping to the same permissions. A secret field is never on it: not
      // named, not copied -- whatever the screen itself may be showing.
      ctxInstall() {
        const root = document.getElementById('regibase-root');
        if (!root || root.__rbCtx) return;
        root.__rbCtx = true;
        root.addEventListener('contextmenu', (e) => this.ctxRoot(e));
        // outside click, Escape, a scroll, the window losing focus: all shut it
        document.addEventListener('pointerdown', (e) => { if (this.ctx.open && !(e.target && e.target.closest && e.target.closest('.rb-ctxmenu'))) this.ctxClose(); }, true);
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && this.ctx.open) { e.stopPropagation(); this.ctxClose(); } }, true);
        document.addEventListener('scroll', () => this.ctxClose(), true);
        window.addEventListener('resize', () => this.ctxClose());
        window.addEventListener('blur', () => this.ctxClose());
      },
      /** The text box under the pointer, if there is one: the menu is then the clipboard's. */
      ctxTextTarget(t) {
        const el = t && t.closest ? t.closest('input, textarea') : null;
        if (!el) return null;
        if (el.tagName === 'INPUT' && !/^(text|search|password|email|url|tel|number)$/i.test(el.type || 'text')) return null;
        return el;
      },
      /** Every right click inside the app ends here; rows and collections answer first (ctxSeen). */
      ctxRoot(e) {
        e.preventDefault();
        if (ctxSeen === e) return;
        if (e.target && e.target.closest && e.target.closest('.rb-ctxmenu')) return;
        const el = this.ctxTextTarget(e.target);
        if (el) { this.ctxText(e, el); return; }
        // open space: only what the screen offers there, and nothing while a dialog is up
        const inLayout = !!(e.target && e.target.closest && e.target.closest('.layout'));
        if (!inLayout || this.modal) { this.ctxClose(); return; }
        const inSidebar = !!e.target.closest('.sidebar');
        const items = [];
        if (!inSidebar && this.current && this.canEdit) items.push({ label: T('＋ New record'), run: () => this.openNewRecord() });
        if (inSidebar || !this.current) items.push({ label: T('＋ New collection'), run: () => this.openTemplatePicker() });
        if (!items.length) { this.ctxClose(); return; }
        this.ctxShow(e, '', items);
      },
      /** A record: a card, a list row, a table row (col = the cell's column) or a note title. */
      ctxRecord(e, r, col) {
        if (ctxSeen === e) return;                   // the cell answered before its row
        if (this.ctxTextTarget(e.target)) return;    // a text box: the root listener takes it
        ctxSeen = e; e.preventDefault();
        // What the buttons of the note view (top right) and of the detail window offer, offered here
        // too, under the same names and with the same conditions (the owner, 2026-12-17): edit,
        // duplicate in this collection, copy all, move / copy to another collection, delete.
        const items = [{ label: T('Open'), run: () => this.openRecord(r) }];
        if (this.canEdit) items.push({ label: T('Edit'), run: () => this.editRecord(r) });
        if (this.canEdit) items.push({ label: T('Duplicate'), run: () => this.ctxDuplicate(r) });
        items.push({ label: T('⧉ Copy all'), run: () => this.copyRecord(r) });
        if (this.isOwner && !this.isLocked) items.push({ label: T('↔ Move / Copy'), run: () => this.openTransfer(r) });
        // The value of the cell under the pointer: only a plain field that is not secret and is
        // not an attachment or a picture. A secret field is never offered, shown or not.
        if (col && col.kind === 'field' && col.field && !col.field.secret && !col.secret && !['image', 'image_crop', 'file'].includes(col.field.type)) {
          const v = r.data ? r.data[col.field.key] : null;
          if (v != null && v !== '' && !(Array.isArray(v) && !v.length)) items.push({ label: T('Copy value'), key: col.field.label, run: () => this.copyVal(v) });
        }
        if (this.canDelete) items.push({ sep: true }, { label: T('Delete'), danger: true, run: () => this.deleteRecord(r) });
        this.ctxShow(e, r.title, items);
      },
      /** The same as ticking the one record and pressing Duplicate; the ticks go back afterwards. */
      async ctxDuplicate(r) {
        const keep = this.selectedIds.slice();
        this.selectedIds = [r.id];
        try { await this.duplicateInPlace(); } finally { this.selectedIds = keep; }
      },
      /** A collection in the list down the left. Only its owner may share or delete it. */
      ctxColl(e, c) {
        if (ctxSeen === e) return;
        ctxSeen = e; e.preventDefault();
        const own = c.is_owner !== false;
        const go = async () => { await this.selectCollection(c.id); return !!(this.current && this.current.id === c.id); };
        const items = [
          { label: T('Open'), run: () => this.selectCollection(c.id) },
          { label: T('Collection settings'), run: async () => { if (await go()) this.openCollSettings(); } },
          { label: T('Category…'), run: () => this.openCategoryModal(c) },
        ];
        if (own) items.push({ label: T('Share settings'), run: async () => { if (await go()) this.openCollSettings('share'); } });
        if (own && onPhone()) { // among those of its category that are the user's own, as the order is
          const same = this.collections.map((x, ci) => ({ x, ci })).filter(({ x }) => x.is_owner !== false && (this.catMap[x.id] || '') === (this.catMap[c.id] || ''));
          const at = same.findIndex(({ x }) => x.id === c.id);
          const step = (by) => { this.collDrag.from = same[at].ci; this.cDrop(same[at + by].ci); };
          items.push({ sep: true }, { label: T('Move up'), disabled: at < 1, run: () => step(-1) }, { label: T('Move down'), disabled: at === same.length - 1, run: () => step(1) });
        }
        if (own) items.push({ sep: true }, { label: T('Delete collection'), danger: true, run: async () => { if (await go()) this.deleteCollection(); } });
        this.ctxShow(e, c.name, items);
      },
      /** The ⋯ of a heading or a collection in a phone's list: the menu a long press opens, which an iPhone never does. */
      ctxDots(e, menu, x) {
        const r = e.currentTarget.getBoundingClientRect();
        this[menu]({ clientX: r.right, clientY: r.bottom + 2, preventDefault() {} }, x);
      },
      /** The ⋯ of a phone's top bar: the buttons there is no room for beside the name, under their own names. */
      ctxMore(e) {
        const r = e.currentTarget.getBoundingClientRect();
        const items = [];
        if (this.isOwner && !this.isLocked) items.push({ label: T('🧩 Edit collection'), run: () => this.openSchemaEditor() });
        items.push({ label: T('⚙️ Collection settings'), run: () => this.openCollSettings() });
        this.ctxShow({ clientX: r.right, clientY: r.bottom + 4 }, this.current.name, items);
      },
      /** A text box: the clipboard, as EditBase does it. A masked box gives nothing away. */
      ctxText(e, el) {
        ctxSeen = e;
        const ro = !!(el.readOnly || el.disabled);
        const masked = el.type === 'password' || el.classList.contains('secret-mask');
        let hasSel = false;
        try {
          const a = el.selectionStart, b = el.selectionEnd;
          hasSel = (a != null && b != null) ? a !== b : String(window.getSelection ? window.getSelection() : '') !== '';
        } catch (_) { hasSel = false; }
        const canRead = !!(navigator.clipboard && navigator.clipboard.readText);
        this.ctxShow(e, '', [
          { label: T('Cut'), key: 'Ctrl+X', disabled: ro || masked || !hasSel, run: () => this.ctxClip(el, 'cut') },
          { label: T('Copy'), key: 'Ctrl+C', disabled: masked || !hasSel, run: () => this.ctxClip(el, 'copy') },
          { label: T('Paste'), key: 'Ctrl+V', disabled: ro || !canRead, run: () => this.ctxPaste(el) },
          { sep: true },
          { label: T('Select all text'), key: 'Ctrl+A', run: () => { el.focus(); el.select(); } },
        ]);
      },
      ctxClip(el, kind) {
        el.focus();
        let ok = false;
        try { ok = document.execCommand(kind); } catch (_) { ok = false; }
        if (!ok) this.showToast(T('The browser only allows this from the keyboard: {keys}', { keys: kind === 'cut' ? 'Ctrl+X' : 'Ctrl+C' }));
      },
      /** Reading the clipboard needs the browser's leave; refused, it says which keys do work. */
      async ctxPaste(el) {
        let text = '';
        try { text = await navigator.clipboard.readText(); } catch (_) {
          this.showToast(T('The browser would not hand over the clipboard. Use {keys} instead.', { keys: 'Ctrl+V' })); return;
        }
        if (!text) return;
        if (el.tagName === 'INPUT') text = text.replace(/\r?\n/g, ' ');
        el.focus();
        try {
          const a = el.selectionStart, b = el.selectionEnd;
          if (a == null || b == null) throw new Error('no range');
          el.setRangeText(text, a, b, 'end');
        } catch (_) { el.value = String(el.value || '') + text; }
        el.dispatchEvent(new Event('input', { bubbles: true })); // v-model listens for this
      },
      /** Opens at the pointer and is then measured, so the whole of it stays on the screen. */
      ctxShow(e, title, items) {
        const px = e.clientX, py = e.clientY;
        this.ctx.title = title || ''; this.ctx.items = items;
        this.ctx.x = Math.max(6, px); this.ctx.y = Math.max(6, py);
        this.ctx.open = true;
        this.$nextTick(() => {
          const el = document.querySelector('#regibase-root .rb-ctxmenu');
          if (!el) return;
          const r = el.getBoundingClientRect();
          this.ctx.x = Math.max(6, Math.min(px, window.innerWidth - r.width - 6));
          this.ctx.y = Math.max(6, Math.min(py, window.innerHeight - r.height - 6));
        });
      },
      ctxClose() { if (this.ctx.open) this.ctx.open = false; },
      ctxRun(it) {
        if (!it || it.disabled) return;
        this.ctxClose();
        const p = it.run && it.run();
        if (p && p.catch) p.catch(() => {});
      },
      setAiWidth(w) { const a = parseAiWidth(w); this.aiWidthW = a.w; this.aiWidthU = a.u; },
      /** The column's width for CSS: a percentage is of the window's width. */
      aiWidth() { return clampAiWidth(this.aiWidthW, this.aiWidthU).replace(/%$/, 'vw'); },
      /** The width as it is kept: "500px" or "30%". */
      aiWidthNow() { return clampAiWidth(this.aiWidthW, this.aiWidthU); },
      // ---- the edge between the work and the AI assistant (the owner, 2026-10-06) ----
      // Dragged, the column takes the width the pointer leaves it, in the unit the setting is
      // kept in (a percentage stays a percentage of the window's width), within the limits
      // Settings allows and never past the column's own 70% of the window. Let go, it is kept
      // where Settings keeps it. A double click puts back 500px; ← → move it 10px.
      aiGripDown(e) {
        if (e.button !== 0) return;
        this._aiGrip = { x: e.clientX, w: e.currentTarget.parentElement.getBoundingClientRect().width, was: this.aiWidthNow() };
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* the moves still come while the pointer is over it */ }
        document.documentElement.classList.add('rb-col-resizing');
        e.preventDefault();
      },
      aiGripMove(e) {
        if (this._aiGrip) this.aiGripPx(this._aiGrip.w + this._aiGrip.x - e.clientX);
      },
      aiGripUp() {
        const g = this._aiGrip;
        if (!g) return;
        this._aiGrip = null;
        document.documentElement.classList.remove('rb-col-resizing');
        if (this.aiWidthNow() !== g.was) this.aiGripSave();
      },
      aiGripPx(px) {
        const win = window.innerWidth || document.documentElement.clientWidth || 1000;
        px = Math.max(1, Math.min(px, win * 0.7)); // a pointer past the right edge is the narrowest, not "no width"
        this.setAiWidth(this.aiWidthU === '%' ? clampAiWidth(px / win * 100, '%') : clampAiWidth(Math.round(px), 'px'));
      },
      aiGripKey(e) {
        const d = { ArrowLeft: 10, ArrowRight: -10 }[e.key];
        if (!d) return;
        e.preventDefault();
        this.aiGripPx(e.currentTarget.parentElement.getBoundingClientRect().width + d);
        clearTimeout(this._aiGripT);
        this._aiGripT = setTimeout(() => this.aiGripSave(), 400);
      },
      aiGripReset() { this.setAiWidth('500px'); this.aiGripSave(); },
      async aiGripSave() {
        clearTimeout(this._aiGripT);
        const w = this.aiWidthNow();
        if (this.settingsForm) { this.settingsForm.ai_width = w; this.settingsForm.aiWidthW = this.aiWidthW; this.settingsForm.aiWidthU = this.aiWidthU; }
        try { await api('settings', { method: 'PUT', body: JSON.stringify({ ai_width: w }) }); } catch (e) { /* kept on this page at least */ }
      },
      // ---- the AI assistant (through AI-Hub; the owner, 2026-10-04) ----
      // It answers in words only: it reads what the browser sends with each question (the
      // collection names, the open collection's fields and its NON-SECRET records) and
      // changes nothing. A secret field's value never leaves the browser for the assistant.
      async aiLoad() {
        try {
          const st = await api('ai/status');
          Object.assign(this.ai, { show: !!st.show, ready: !!st.ready, reason: st.reason || '', model: st.model || '',
            read: Array.isArray(st.read) ? st.read : [], search: !!st.search, imagesOk: !!st.images });
        } catch (e) { this.ai.show = false; }
        if (this.ai.show) await this.aiRestore();
      },
      // ---- the conversation lasts while this tab is open and the person stays logged in
      // (the owner, 2026-10-06). Its token is kept in this tab's sessionStorage, so a reload
      // goes on with it and a new tab starts afresh; AI-Hub keeps what was said, for the
      // login it was said in, so after logging out and in again it starts afresh too.
      aiConvToken(make) {
        let id = this.ai.conv;
        if (!id) { try { id = sessionStorage.getItem(AI_CONV_KEY) || ''; } catch (e) { id = ''; } }
        if (!id && make) {
          id = this.aiNewConvId();
          try { sessionStorage.setItem(AI_CONV_KEY, id); } catch (e) { /* kept for this page only */ }
        }
        this.ai.conv = id;
        return id;
      },
      /** What AI-Hub still keeps of this tab's conversation, back on the screen. */
      async aiRestore() {
        const id = this.aiConvToken(false);
        if (!id || this.ai.msgs.length) return;
        try {
          const r = await hub('?app=regibase&conversation=' + encodeURIComponent(id));
          const turns = Array.isArray(r && r.turns) ? r.turns : [];
          if (!this.ai.msgs.length && this.ai.conv === id) {
            this.ai.msgs = turns.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string')
              .map((m) => ({ role: m.role, text: m.text }));
            this.aiScroll();
          }
        } catch (e) { /* nothing to show: a new conversation */ }
      },
      /**
       * Save the conversation to Files as Markdown (AI-Hub/RegiBase/…), or have the AI sum
       * it up once and save the summary. AI-Hub does both, from what it keeps.
       */
      async aiSave(summary) {
        const id = this.aiConvToken(false);
        if (!id || !this.ai.msgs.length || this.ai.busy || this.ai.saving) return;
        this.ai.error = '';
        this.ai.saved = null;
        this.ai.saving = summary ? 'summary' : 'plain';
        this.aiScroll();
        try {
          let file = null;
          if (!summary) {
            file = await hub('/save', { app: 'regibase', conversation: id });
          } else {
            const r = await hub('/summary', { app: 'regibase', conversation: id });
            if (!r || !r.id) throw new Error((r && r.error) || 'not-ready');
            const until = Date.now() + 10 * 60 * 1000;
            while (Date.now() < until && !file) {
              await new Promise((res) => setTimeout(res, 1500));
              const x = await hub('/result/' + encodeURIComponent(r.id));
              if (x.state === 'running') continue;
              if (x.state === 'done' && x.file) { file = x.file; break; }
              throw new Error(x.error || x.state);
            }
            if (!file) throw new Error('timeout');
          }
          if (!file || !file.path) throw new Error('not-saved');
          this.ai.saved = { path: file.path, url: file.url || '' };
        } catch (e) {
          const m = String((e && e.message) || e || '');
          this.ai.error = m === 'empty' || m === 'HTTP 404' ? this.t('There is nothing kept of this conversation to save.')
            : (summary && ['busy', 'not-ready', 'timeout'].indexOf(m) >= 0 ? this.aiError(e) : this.t('The conversation could not be saved.'));
        } finally {
          this.ai.saving = '';
          this.aiScroll();
        }
      },
      aiNotReady() {
        return {
          'no-key': this.t('AI-Hub has no API key yet.'),
          'no-cli': this.t('AI-Hub\'s command line tool is not set up.'),
          'no-model': this.t('AI-Hub has no model chosen yet.'),
          'no-store': this.t('AI-Hub cannot keep an answer on this server.'),
        }[this.ai.reason] || this.t('The assistant is not ready.');
      },
      aiNewConvId() {
        try {
          if (window.crypto && crypto.randomUUID) return 'rb-' + crypto.randomUUID();
        } catch (e) { /* ignore */ }
        return 'rb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      },
      aiToggle() {
        this.ai.open = !this.ai.open;
        if (this.ai.open) {
          this.$nextTick(() => { const ta = document.querySelector('#regibase-root .rb-ai textarea'); if (ta) ta.focus(); this.aiScroll(); }); // not $el: the template's root is a fragment (the menu is its last node)
        }
      },
      /** A new conversation. An answer still on its way to the old one is dropped, and the hub forgets the old one. */
      aiClear() {
        this.ai.ask += 1;
        const old = this.aiConvToken(false);
        if (old) { api('ai/forget', { method: 'POST', body: JSON.stringify({ conversation: old }) }).catch(() => {}); }
        try { sessionStorage.removeItem(AI_CONV_KEY); } catch (e) { /* nothing kept */ }
        Object.assign(this.ai, { msgs: [], busy: false, error: '', conv: '', saved: null, note: '' });
      },
      aiKey(e) {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !this.ai.composing && e.keyCode !== 229) {
          e.preventDefault();
          this.aiSend();
        }
      },
      aiScroll() { this.$nextTick(() => { const box = this.$refs.aiMsgs; if (box) box.scrollTop = box.scrollHeight; }); },
      // ---- copying a message, and images with a question (the owner, 2026-10-06) ----
      /**
       * Copy one message as it stands on the screen: the person's own words, or the answer's
       * plain text (Markdown marks and all). The clipboard API where the browser offers it,
       * otherwise a hidden text box and the copy command.
       */
      async aiCopy(m) {
        const text = String((m && m.text) || '');
        let ok = false;
        try {
          if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true; }
        } catch (e) { ok = false; }
        if (!ok) {
          const prev = document.activeElement;
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', '');
          ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0;';
          document.body.appendChild(ta);
          ta.select();
          try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
          document.body.removeChild(ta);
          if (prev && prev.focus) { try { prev.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
        }
        if (!ok) { return; }
        m.copied = (m.copied || 0) + 1;
        const mark = m.copied;
        setTimeout(() => { if (m.copied === mark) { m.copied = 0; } }, 1500);
      },
      /** A pasted image goes with the question; pasted words are pasted as ever (text from Word or Excel brings a picture of itself too). */
      aiPaste(e) {
        const cd = e.clipboardData;
        const files = Array.from((cd && cd.files) || []);
        if (!files.length) { return; }
        let text = '';
        try { text = cd.getData('text/plain') || ''; } catch (err) { text = ''; }
        if (text.trim()) { return; }
        e.preventDefault();
        this.aiAddFiles(files);
      },
      aiHasFiles(e) {
        const types = e.dataTransfer && e.dataTransfer.types;
        return !!types && Array.from(types).includes('Files');
      },
      aiDragOver(e) {
        if (!this.aiHasFiles(e)) { return; }
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        this.ai.drop = true;
      },
      aiDragLeave(e) {
        if (!e.currentTarget || !e.currentTarget.contains(e.relatedTarget)) { this.ai.drop = false; }
      },
      aiDrop(e) {
        this.ai.drop = false;
        if (!this.aiHasFiles(e)) { return; }
        e.preventDefault();
        this.aiAddFiles(Array.from(e.dataTransfer.files || []));
      },
      /**
       * Photos chosen with the button. The box is emptied, so that the same photo can be chosen
       * again after × has taken it off. A phone takes a moment to make large photos smaller: until
       * then nothing is sent, or the question would go without them.
       */
      async aiPicked(e) {
        const files = Array.from(e.target.files || []);
        e.target.value = '';
        if (!files.length) { return; }
        this.ai.adding = true;
        try { await this.aiAddFiles(files); } finally { this.ai.adding = false; }
      },
      /**
       * Add images to the question: PNG, JPEG, GIF or WebP, up to 4, at most 5 MB each. A photo
       * longer than 2000px is made smaller here first; anything refused says why under the
       * thumbnails. AI-Hub checks all of it again on the server.
       */
      async aiAddFiles(files) {
        const MAX_N = 4;
        const MAX_BYTES = 5 * 1024 * 1024;
        const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
        this.ai.attNote = '';
        if (!this.ai.ready) { return; }
        if (!this.ai.imagesOk) { this.ai.attNote = this.t('This AI connection cannot send images.'); return; }
        for (const f of files) {
          if (!TYPES.includes(f.type)) { this.ai.attNote = this.t('Only PNG, JPEG, GIF and WebP images can be sent.'); continue; }
          if (this.ai.images.length >= MAX_N) { this.ai.attNote = this.t('Up to 4 images can be sent at once.'); break; }
          let img = null;
          try { img = await this.aiPrepImage(f, MAX_BYTES); } catch (e) { this.ai.attNote = this.t('The image could not be read.'); continue; }
          if (!img) { this.ai.attNote = this.t('An image can be at most 5 MB.'); continue; }
          if (this.ai.images.length >= MAX_N) { this.ai.attNote = this.t('Up to 4 images can be sent at once.'); break; }
          this.ai.images.push(img);
        }
        this.aiScroll();
      },
      /** One image, ready to send: made smaller if its long side is over 2000px; null when it is still over the size limit. */
      async aiPrepImage(file, maxBytes) {
        const LONG = 2000;
        let blob = file;
        const src = URL.createObjectURL(file);
        try {
          const im = await new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = src; });
          const w = im.naturalWidth; const h = im.naturalHeight;
          if (!w || !h) { throw new Error('unreadable'); }
          if (Math.max(w, h) > LONG) {
            const k = LONG / Math.max(w, h);
            const c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
            const g = c.getContext('2d');
            const encode = (type) => new Promise((resolve) => c.toBlob(resolve, type, 0.9));
            g.drawImage(im, 0, 0, c.width, c.height);
            blob = await encode(file.type === 'image/jpeg' || file.type === 'image/webp' ? file.type : 'image/png');
            if (blob && blob.size > maxBytes && blob.type !== 'image/jpeg') {
              // A photo kept as PNG can still be too large: as JPEG, on white (JPEG has no transparency).
              g.globalCompositeOperation = 'destination-over';
              g.fillStyle = '#fff';
              g.fillRect(0, 0, c.width, c.height);
              blob = await encode('image/jpeg');
            }
            if (!blob) { throw new Error('unreadable'); }
          }
        } finally { URL.revokeObjectURL(src); }
        if (blob.size > maxBytes) { return null; }
        const url = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = reject; r.readAsDataURL(blob); });
        const comma = url.indexOf(',');
        return { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), name: file.name || '', type: blob.type || file.type, size: blob.size, url, data: url.slice(comma + 1) };
      },
      aiUnattach(k) {
        this.ai.images.splice(k, 1);
        this.ai.attNote = '';
      },
      /**
       * What the model is shown: the collection names, the open collection's field
       * definitions, and its NON-SECRET records. Secret fields are stripped here too, as
       * a defence in depth -- a secret value never leaves the browser for the assistant.
       */
      aiContext() {
        const out = { collections: [], collection: '', fields: [], records: [] };
        for (const c of this.collections || []) { out.collections.push({ name: c.name, icon: c.icon || '' }); }
        if (!this.current) return out;
        out.collection = this.current.name;
        const fields = (this.current.fields || []);
        for (const f of fields) {
          out.fields.push({ key: f.key, label: f.label || '', type: f.type || '', secret: !!f.secret, required: !!f.required });
        }
        // Non-secret, non-attachment fields only; their on-screen values, capped.
        const show = fields.filter((f) => !f.secret && f.type !== 'image' && f.type !== 'image_crop' && f.type !== 'file');
        let chars = 0;
        for (const rec of (this.records || []).slice(0, 60)) {
          const row = {};
          for (const f of show) {
            const v = rec.data ? rec.data[f.key] : undefined;
            if (v == null || v === '') continue;
            const s = Array.isArray(v) ? v.join(', ') : String(v);
            row[f.key] = s.slice(0, 500);
            chars += row[f.key].length;
          }
          out.records.push(row);
          if (chars > 20000) break;
        }
        return out;
      },
      // a tool's name in the page's language (AI-Hub sends the name it was registered with)
      aiToolLabel(a) {
        const names = { list_collections: 'Look at the collections', get_collection: 'Look at a collection', find_records: 'Find records',
          find_duplicates: 'Find duplicates', create_records: 'Add records', update_records: 'Change records', delete_records: 'Delete records',
          create_collection: 'Make a collection', update_collection: 'Change a collection', set_fields: 'Change the fields', delete_collection: 'Delete a collection' };
        return names[a.tool] ? this.t(names[a.tool]) : (a.label || a.tool);
      },
      aiError(e) {
        const m = String((e && e.message) || e || '');
        if (m === 'busy') return this.t('Too many questions at once. Wait a moment and ask again.');
        if (m === 'not-ready') return this.aiNotReady();
        if (m === 'not-allowed' || m === 'user-not-allowed') return this.t('The administrator has not allowed the assistant for you.');
        if (m === 'app-not-allowed') return this.t('AI-Hub does not allow RegiBase to ask.');
        if (m === 'timeout') return this.t('No answer came back in time.');
        if (m === 'no-images') return this.t('This AI connection cannot send images.');
        if (m === 'too-many-images') return this.t('Up to 4 images can be sent at once.');
        if (m === 'image-too-large') return this.t('An image can be at most 5 MB.');
        if (m === 'image-type') return this.t('Only PNG, JPEG, GIF and WebP images can be sent.');
        return this.t('The assistant could not answer: {e}', { e: m });
      },
      async aiSend() {
        const text = this.ai.input.trim();
        const images = this.ai.images.slice();
        if ((!text && !images.length) || this.ai.busy || this.ai.adding || !this.ai.ready) return;
        this.aiConvToken(true);
        this.ai.input = '';
        this.ai.error = '';
        this.ai.saved = null;
        this.ai.note = '';
        this.ai.images = [];
        this.ai.attNote = '';
        this.ai.msgs.push({ role: 'user', text, images: images.map((im) => ({ url: im.url, name: im.name })) });
        this.aiScroll();
        await this.aiRound(text, images);
      },
      /** One question and its answer: ask, then poll for the result every 1.5 s, up to 10 minutes. */
      async aiRound(message, images = []) {
        const ticket = this.ai.ask;
        const conv = this.aiConvToken(true);
        let fresh = false;
        // A turn that had images says how many; the images themselves go with their own question only.
        const history = this.ai.msgs.slice(0, -1).map((m) => (m.images && m.images.length ? { role: m.role, text: m.text, images: m.images.length } : { role: m.role, text: m.text }));
        this.ai.busy = true;
        this.aiScroll();
        let answer = null;
        let changed = false;
        let actions = [];
        try {
          const r = await api('ai/ask', { method: 'POST', body: JSON.stringify({ history, message, context: this.aiContext(), conversation: conv,
            images: images.map((im) => ({ type: im.type, data: im.data })) }) });
          if (!r || !r.id) throw new Error((r && r.error) || 'not-ready');
          const until = Date.now() + 10 * 60 * 1000;
          while (Date.now() < until) {
            await new Promise((res) => setTimeout(res, 1500));
            if (ticket !== this.ai.ask) return;
            const x = await api('ai/result/' + encodeURIComponent(r.id));
            if (x.state === 'running') continue;
            if (x.state === 'done') { answer = String(x.text || ''); fresh = !!x.fresh; changed = (x.tools || []).some((n) => AI_WRITE_TOOLS.includes(n)); actions = Array.isArray(x.actions) ? x.actions : []; break; }
            throw new Error(x.error || x.state);
          }
          if (answer === null) throw new Error('timeout');
        } catch (e) {
          if (ticket === this.ai.ask) { this.ai.busy = false; this.ai.error = this.aiError(e); this.aiScroll(); }
          return;
        }
        if (ticket !== this.ai.ask) return;
        // AI-Hub no longer kept the conversation (a new login, or twelve hours unused): what the
        // screen still showed before this question is gone from the AI too, so it goes from here.
        if (fresh && this.ai.msgs.length > 1) {
          this.ai.msgs = this.ai.msgs.slice(-1);
          this.ai.note = this.t('The earlier conversation had ended, so this one starts afresh.');
        }
        // what the tools actually did, as AI-Hub recorded it -- not the assistant's words (2026-11-07)
        this.ai.msgs.push({ role: 'assistant', text: answer.trim(), actions: actions.filter((a) => a && a.kind !== 'read') });
        this.ai.busy = false;
        this.aiScroll();
        // the assistant changed something: show it (2026-11-07)
        if (changed) {
          try {
            if (this.current && this.current.id) await this.afterUndo(this.current.id);
            else await this.loadCollections();
          } catch (e) { /* the page shows it on the next load */ }
        }
      },
      // ---- encryption (secret fields, client-side) ----
      // Remember the master key on this device so reloads skip the prompt (review K9): as a key
      // the browser will use but never hand out (non-extractable, in IndexedDB), and only for
      // this Nextcloud login (device_tag from the server changes when you sign in again).
      // Older versions kept the raw key in localStorage; it is moved over once and removed.
      idb(mode, fn) {
        return new Promise((resolve) => {
          let req;
          try { req = indexedDB.open('regibase', 1); } catch (e) { resolve(null); return; }
          req.onupgradeneeded = () => { try { req.result.createObjectStore('keys'); } catch (e) { /* exists */ } };
          req.onerror = () => resolve(null);
          req.onsuccess = () => {
            try {
              const tx = req.result.transaction('keys', mode); const r = fn(tx.objectStore('keys'));
              tx.oncomplete = () => { req.result.close(); resolve(r && 'result' in r ? r.result : true); };
              tx.onerror = tx.onabort = () => { req.result.close(); resolve(null); };
            } catch (e) { resolve(null); }
          };
        });
      },
      lsKey() {
        let u = 'u';
        try { u = (window.OC && OC.getCurrentUser && OC.getCurrentUser() && OC.getCurrentUser().uid) || (document.querySelector('head') && document.querySelector('head').getAttribute('data-user')) || 'u'; } catch (e) { /* ignore */ }
        return 'regibase.enckey.' + u;
      },
      async rememberKey(key) {
        try {
          const fixed = key.extractable ? await rbcrypto.importKeyB64(await rbcrypto.exportKeyB64(key), false) : key;
          const ok = await this.idb('readwrite', (st) => st.put({ tag: this.deviceTag, key: fixed }, this.lsKey()));
          this.remembered = !!ok;
        } catch (e) { this.remembered = false; }
        try { localStorage.removeItem(this.lsKey()); } catch (e) { /* ignore */ }
      },
      forgetKey() {
        try { localStorage.removeItem(this.lsKey()); } catch (e) { /* ignore */ }
        this.idb('readwrite', (st) => st.delete(this.lsKey()));
        this.remembered = false;
      },
      hasRemembered() { return this.remembered; },
      async tryAutoUnlock() {
        let key = null;
        const rec = await this.idb('readonly', (st) => st.get(this.lsKey()));
        if (rec && rec.key && rec.tag === this.deviceTag) key = rec.key;
        if (!key) {
          let b64 = null;
          try { b64 = localStorage.getItem(this.lsKey()); } catch (e) { /* ignore */ }
          if (b64) { try { key = await rbcrypto.importKeyB64(b64, false); } catch (e) { key = null; } }
        }
        if (key) {
          try {
            if (await rbcrypto.checkVerifier(key, this.enc.verifier)) {
              encKey = key; this.enc.unlocked = true;
              await this.rememberKey(key);   // moves an old localStorage key over, and keeps the tag current
              return true;
            }
          } catch (e) { /* fall through */ }
        }
        this.forgetKey();
        return false;
      },
      lockNow() { this.forgetKey(); encKey = null; sharedKeys = {}; sharedKeyIds = {}; collKeys = {}; sharedUnlocked = {}; this.secretUnlocked = {}; this.enc.unlocked = false; this.modal = null; this.openDecrypted = {}; },
      async doUnlock() {
        this.unlockErr = '';
        try {
          const key = await rbcrypto.deriveKey(this.unlockKey, this.enc.salt, this.enc.iter);
          if (!(await rbcrypto.checkVerifier(key, this.enc.verifier))) throw new Error('bad');
          encKey = key; this.enc.unlocked = true; this.unlockKey = '';
          if (this.unlockRemember) await this.rememberKey(key); else this.forgetKey();
          await this.loadCollections();
        } catch (e) { this.unlockErr = T('Incorrect master key'); }
      },
      // The key a collection's secrets are under. Owner: the collection's own key when it
      // has been shared with its secrets (opened from key_wrap with the master key),
      // otherwise the master key. Recipient: the collection key given with the share --
      // never anybody's master key (owner, 2026-09-24; review K3).
      async keyFor(c) {
        if (!c) return null;
        if (c.is_owner === false) return sharedKeys[c.id] || null;
        if (!this.enc.enabled || !encKey) return null;
        if (c.key_wrap) {
          // kept by its name too: a key taken away and made again is another key
          const has = collKeys[c.id];
          if (!has || has.id !== c.key_id) {
            try { collKeys[c.id] = { id: c.key_id, key: await rbcrypto.importKeyB64(await rbcrypto.decrypt(encKey, c.key_wrap)) }; } catch (e) { return null; }
          }
          return collKeys[c.id].key;
        }
        return encKey;
      },
      // The name of the key this page encrypts the collection's secrets with, sent as _key.
      keyIdFor(c) {
        if (!c) return '';
        if (c.is_owner === false) return (sharedKeys[c.id] && sharedKeyIds[c.id]) || c.key_id || '';
        // a page opened before there was a key has none, whatever the collection has got since
        return c.key_wrap && this.enc.enabled ? (c.key_id || '') : (this.enc.id || '');
      },
      // After a change of the keys: the collections as they are now (their key and its name),
      // or the next save would be refused as made with another key.
      async reloadKeys() {
        await this.loadCollections();
        if (this.current && this.current.id) { try { this.current = await api('collections/' + this.current.id); } catch (e) { /* the list is enough */ } await this.loadRecords(); }
      },
      async encryptData(data) {
        if (!this.current) return data;
        // shared-in collection: encrypted with the collection key given with the share,
        // so the owner can read it too.
        const key = await this.keyFor(this.current);
        if (!key) {
          // unlocked, but the collection's own key does not open (the master key was changed
          // elsewhere): what is typed would go out in plain text
          if (this.current.is_owner !== false && this.enc.enabled && this.enc.unlocked
            && this.current.fields.some((f) => f.secret && data[f.key] != null && data[f.key] !== '' && !rbcrypto.isEnc(data[f.key]))) throw new Error(T('Please reload the page and try again.'));
          return data;
        }
        const out = { ...data };
        for (const f of this.current.fields) {
          if (f.secret && out[f.key] != null && out[f.key] !== '' && !rbcrypto.isEnc(out[f.key])) {
            out[f.key] = await rbcrypto.encrypt(key, String(out[f.key]));
          }
        }
        return out;
      },
      async secretPlain(v) {
        if (v == null || v === '') return '';
        if (!rbcrypto.isEnc(v)) return String(v);
        // shared-in collection: decrypt only with the owner's unwrapped key; otherwise mask
        if (this.current && this.current.is_owner === false) {
          const k = sharedKeys[this.current.id];
          if (!k) return '••••••••'; // secrets not shared / not unlocked
          try { return await rbcrypto.decrypt(k, v); } catch (e) { return T('(decryption failed)'); }
        }
        const key = await this.keyFor(this.current);
        if (key) {
          try { return await rbcrypto.decrypt(key, v); } catch (e) { return T('(decryption failed)'); }
        }
        return String(v);
      },
      async decryptSecretsOf(rec) {
        const out = {}; const mine = this.openDecrypted;   // emptied for this record by the caller
        for (const f of this.current.fields) { if (f.secret) out[f.key] = await this.secretPlain(rec.data[f.key]); }
        if (this.openDecrypted === mine) this.openDecrypted = out;   // else another record has been opened meanwhile
      },
      openEncSetup() { this.encForm = { cur: '', next: '', next2: '', busy: false, progress: '', err: '', remember: true }; this.modal = { type: 'encSetup' }; },
      openEncChange() { this.encForm = { cur: '', next: '', next2: '', busy: false, progress: '', err: '', remember: true }; this.modal = { type: 'encChange' }; },
      openEncRemove() { this.encForm = { cur: '', next: '', next2: '', busy: false, progress: '', err: '', remember: false }; this.modal = { type: 'encRemove' }; },
      async removeEncryption() {
        this.encForm.err = '';
        const cur = this.encForm.cur;
        if (!cur) { this.encForm.err = T('Enter your current master key'); return; }
        this.encForm.busy = true;
        try {
          const key = await rbcrypto.deriveKey(cur, this.enc.salt, this.enc.iter);
          if (!(await rbcrypto.checkVerifier(key, this.enc.verifier))) { this.encForm.err = T('Current master key is incorrect'); this.encForm.busy = false; return; }
          // Every secret back to plain text, and encryption off, in one go.
          await this.rekeyAll(async (v) => (rbcrypto.isEnc(v) ? rbcrypto.decrypt(key, v) : v), { clear: true },
            // a collection's own key opens its values back to plain text, and then goes
            async (cid, wrap) => {
              const dek = await rbcrypto.importKeyB64(await rbcrypto.decrypt(key, wrap));
              return { wrap: null, dek, values: async (v) => (rbcrypto.isEnc(v) ? rbcrypto.decrypt(dek, v) : v) };
            },
            (v) => rbcrypto.decrypt(key, v));
          this.forgetKey(); encKey = null; sharedKeys = {}; sharedKeyIds = {}; collKeys = {}; sharedUnlocked = {}; this.secretUnlocked = {}; this.openDecrypted = {};
          this.enc = { enabled: false, unlocked: false, salt: '', verifier: '', iter: rbcrypto.KDF_LEGACY, id: 'none' };
          await this.reloadKeys();
          this.modal = null; this.showToast(T('Master key removed (secret fields are now plain text)'));
        } catch (e) { this.encForm.err = T('Failed') + ': ' + (e.message || e); }
        finally { this.encForm.busy = false; }
      },
      // Every secret value the user owns (hidden collections too, never a collection
      // shared in by somebody else), worked out with transform() in memory first.
      // One value that will not come through stops it with nothing written; otherwise
      // the values and the key settings are written together in one transaction.
      // A key change that stopped half way used to leave records under a new key whose
      // salt was never saved -- unreadable for good (review K1, K2).
      //
      // A collection with a key of its own (shared with its secrets) is handled by
      // forWrap(cid, wrap) -> { wrap: new wrap or null to take the key away, values:
      // a transform for its values, or null to leave them as they are }.
      // fromMaster(v): opens a value under the current master key. For a collection with a key of
      // its own, its versions and undo history can still hold values under the master key (from
      // before the collection got its key): they are opened with it and put under the collection
      // key, or back to plain text when the key goes (review, second look).
      async rekeyAll(transform, settings, forWrap, fromMaster) {
        const r = await api('secrets/owned');
        const wraps = r.wraps || {};
        const items = []; const failed = [];
        const perColl = {}; const collWraps = {}; const collDek = {};
        for (const cid of Object.keys(wraps)) {
          let res = null;
          try { res = forWrap ? await forWrap(cid, wraps[cid]) : null; } catch (e) { res = null; }
          if (!res) { if (!String(cid).startsWith('h')) failed.push('#' + cid + ' (key)'); continue; }   // "h…": a deleted collection's key in the history
          collWraps[cid] = res.wrap; perColl[cid] = res.values;
          if (res.dek) collDek[cid] = res.dek;
        }
        const inColl = (cid) => async (v) => {
          if (!rbcrypto.isEnc(v)) return perColl[cid] ? perColl[cid](v) : v;
          if (collDek[cid]) { try { await rbcrypto.decrypt(collDek[cid], v); return perColl[cid] ? perColl[cid](v) : v; } catch (e) { /* not under the collection key */ } }
          if (!fromMaster || !collDek[cid]) throw new Error('cannot open');
          const p = await fromMaster(v);
          return perColl[cid] ? p : rbcrypto.encrypt(collDek[cid], p);
        };
        const seen = new Map();
        // the records, then the same values kept in their versions and the undo history (review P9, K12)
        const lists = [['items', 'id', items, '#'], ['vers', 'ref', [], 'v'], ['hist', 'ref', [], 'h']];
        const total = lists.reduce((n, [name]) => n + (r[name] || []).length, 0);
        let done = 0;
        for (const [name, idKey, out, mark] of lists) {
          for (const it of (r[name] || [])) {
            const data = {}; let changed = false;
            const tf = wraps[it.collection] ? (mark === '#' ? perColl[it.collection] : inColl(it.collection)) : transform;
            if (!tf) { done++; continue; }   // values under the collection's own key stay as they are
            const same = rbcrypto.sameForSame(tf, seen);
            for (const k of Object.keys(it.data || {})) {
              const v = it.data[k];
              let nv;
              try { nv = await same(it, k, v); } catch (e) { nv = null; }
              // A record value that will not open stops everything. One in a version or the undo
              // history is already unreadable (left from before this sweep existed): it stays as it is.
              if (nv == null) { if (mark === '#') failed.push(mark + it[idKey] + ' (' + k + ')'); continue; }
              if (nv !== v) { data[k] = nv; changed = true; }
            }
            if (changed) out.push({ [idKey]: it[idKey], data });
            done++; this.encForm.progress = done + ' / ' + total;
          }
        }
        if (failed.length) {
          throw new Error(TN('{n} value(s) could not be decrypted, so nothing was changed: {list}', failed.length, '{n} value could not be decrypted, so nothing was changed: {list}', '{n} values could not be decrypted, so nothing was changed: {list}', { list: failed.slice(0, 20).join(', ') + (failed.length > 20 ? ' …' : '') }));
        }
        const all = Object.keys(collWraps).length ? { ...settings, coll_wraps: collWraps } : settings;
        // the stamp: nothing may have been saved, and no key changed, since the values were read
        await api('secrets/rekey', { method: 'POST', body: JSON.stringify({ items, vers: lists[1][2], hist: lists[2][2], settings: all, stamp: r.stamp || '' }) });
        return items.length;
      },
      async collectSecretPlans() {
        const colls = await api('collections');
        const plans = [];
        for (const c of colls) {
          const full = await api('collections/' + c.id);
          const sk = full.fields.filter((f) => f.secret).map((f) => f.key);
          if (!sk.length) continue;
          const recs = await api('collections/' + c.id + '/records');
          for (const r of recs) plans.push({ id: r.id, data: r.data, sk });
        }
        return plans;
      },
      async enableEncryption() {
        this.encForm.err = '';
        const k = this.encForm.next;
        if (!k || k.length < 8) { this.encForm.err = T('Master key must be at least 8 characters'); return; }
        if (k !== this.encForm.next2) { this.encForm.err = T('Confirmation does not match'); return; }
        this.encForm.busy = true;
        try {
          const salt = rbcrypto.randSaltB64();
          const iter = rbcrypto.KDF_CURRENT;
          const key = await rbcrypto.deriveKey(k, salt, iter);
          const verifier = await rbcrypto.encrypt(key, 'regibase-ok');
          // Every plain secret is encrypted and the key settings saved in one go.
          await this.rekeyAll(async (v) => (rbcrypto.isEnc(v) ? v : rbcrypto.encrypt(key, String(v))),
            { enc_enabled: true, enc_salt: salt, enc_verifier: verifier, enc_kdf_iter: iter });
          encKey = key; this.enc = { enabled: true, unlocked: true, salt, verifier, iter, id: await rbcrypto.keyName(salt, verifier) };
          await this.reloadKeys();
          if (this.encForm.remember) await this.rememberKey(key); else this.forgetKey();
          this.modal = null; this.showToast(T('Encryption enabled'));
        } catch (e) { this.encForm.err = T('Failed') + ': ' + (e.message || e); }
        finally { this.encForm.busy = false; }
      },
      async changeMasterKey() {
        this.encForm.err = '';
        const nk = this.encForm.next;
        if (!nk || nk.length < 8) { this.encForm.err = T('New master key must be at least 8 characters'); return; }
        if (nk !== this.encForm.next2) { this.encForm.err = T('Confirmation does not match'); return; }
        this.encForm.busy = true;
        try {
          const oldKey = await rbcrypto.deriveKey(this.encForm.cur, this.enc.salt, this.enc.iter);
          if (!(await rbcrypto.checkVerifier(oldKey, this.enc.verifier))) throw new Error(T('Current master key is incorrect'));
          const newSalt = rbcrypto.randSaltB64();
          const newIter = rbcrypto.KDF_CURRENT;
          const newKey = await rbcrypto.deriveKey(nk, newSalt, newIter);
          const newVerifier = await rbcrypto.encrypt(newKey, 'regibase-ok');
          // Any plain secret left over is encrypted under the new key as well.
          await this.rekeyAll(async (v) => rbcrypto.encrypt(newKey, rbcrypto.isEnc(v) ? await rbcrypto.decrypt(oldKey, v) : String(v)),
            { enc_salt: newSalt, enc_verifier: newVerifier, enc_kdf_iter: newIter },
            // a collection's own key is wrapped again with the new master key; its values stay
            async (cid, wrap) => {
              const raw = await rbcrypto.decrypt(oldKey, wrap);
              return { wrap: await rbcrypto.encrypt(newKey, raw), values: null, dek: await rbcrypto.importKeyB64(raw) };
            },
            (v) => rbcrypto.decrypt(oldKey, v));
          const wasRemembered = this.hasRemembered();
          encKey = newKey; this.enc.salt = newSalt; this.enc.verifier = newVerifier; this.enc.iter = newIter; this.enc.id = await rbcrypto.keyName(newSalt, newVerifier);
          await this.reloadKeys();
          if (wasRemembered) await this.rememberKey(newKey);
          this.modal = null; this.showToast(T('Master key changed'));
        } catch (e) { this.encForm.err = T('Failed') + ': ' + (e.message || e); }
        finally { this.encForm.busy = false; }
      },
      // Silently encrypt any secret-field value in the current collection that is
      // still stored as plain text (e.g. written by a server-side import: CSV/JSON,
      // Tables, Contacts, occ). Runs on load while encryption is unlocked, so no
      // manual "re-encrypt" action is needed.
      async autoEncryptCurrent() {
        const c = this.current;
        if (!c || c.is_owner === false || this.autoEncBusy) return;
        const sk = (c.fields || []).filter((f) => f.secret).map((f) => f.key);
        if (!sk.length || !this.records.some((r) => r && r.data && sk.some((k) => r.data[k] != null && r.data[k] !== '' && !rbcrypto.isEnc(r.data[k])))) return;
        this.autoEncBusy = true;
        let n = 0;
        try { n = await this.sealCollection(c, true); } catch (e) { /* stays as it is; tried again at the next load */ }
        finally { this.autoEncBusy = false; }
        if (!n) return;
        if (this.current && this.current.id === c.id) await this.loadRecords();
        this.showToast(TN('Encrypted {n} record(s)', n, 'Encrypted {n} record', 'Encrypted {n} records'));
      },
      // Everything secret in one collection that is still plain text, encrypted in one go: the
      // records, and what their versions and the undo history keep of them (the plain text used
      // to stay there). Written only if nothing was saved meanwhile; then it is read again, once.
      // fresh: only when a record has a plain value (asked for on every load).
      async sealCollection(c, fresh) {
        const key = await this.keyFor(c);
        if (!key || c.is_owner === false) return 0;
        for (let turn = 0; ; turn++) {
          const r = await api('secrets/owned?collection=' + c.id + (fresh ? '&fresh=1' : ''));
          if ((r.key_id || '') !== this.keyIdFor(c)) throw new Error(T('Please reload the page and try again.'));
          const same = rbcrypto.sameForSame((v) => rbcrypto.encrypt(key, String(v)), new Map());
          const out = {};
          for (const [name, id] of [['items', 'id'], ['vers', 'ref'], ['hist', 'ref']]) {
            out[name] = [];
            for (const it of (r[name] || [])) {
              const data = {};
              for (const k of Object.keys(it.data || {})) if (!rbcrypto.isEnc(it.data[k])) data[k] = await same(it, k, it.data[k]);
              if (Object.keys(data).length) out[name].push({ [id]: it[id], data });
            }
          }
          if (!out.items.length && !out.vers.length && !out.hist.length) return 0;
          try {
            await api('secrets/rekey', { method: 'POST', body: JSON.stringify({ ...out, collection: c.id, fresh: !!fresh, settings: {}, stamp: r.stamp || '' }) });
            return out.items.length || 1;
          } catch (e) { if (e.code !== 'key_changed' || turn) throw e; }
        }
      },
      // After a save that put an encrypted value over a plain one: the plain one is in the history now.
      async sealAfter(old, fields) {
        if (!old || !(fields || []).some((f) => f.secret && old[f.key] != null && old[f.key] !== '' && !rbcrypto.isEnc(old[f.key]))) return;
        try { await this.sealCollection(this.current, false); } catch (e) { /* the save itself is done */ }
      },
      // A name for a group of changes undone together, never used before (the counter starts
      // again with every load of the page, and two groups of one name were undone as one).
      newGrp(kind, cid) { return kind + '-' + cid + '-' + Date.now().toString(36) + '-' + (this.uidCounter++); },
      async saveSettings() {
        try {
          const s = await api('settings', { method: 'PUT', body: JSON.stringify({ files_folder: this.settingsForm.files_folder, theme: this.settingsForm.theme, language: this.settingsForm.language, map_provider: this.settingsForm.map_provider, undo_limit: this.settingsForm.undo_limit, version_keep: this.settingsForm.version_keep, version_when: this.settingsForm.version_when, record_placement: this.settingsForm.record_placement, ai_width: clampAiWidth(this.settingsForm.aiWidthW, this.settingsForm.aiWidthU) }) });
          this.settingsForm = s; this.theme = s.theme || 'auto'; this.applyTheme();
          this.setAiWidth(s.ai_width);
          this.languages = s.languages || this.languages;
          await this.applyLanguage(s.language || 'auto');
          this.modal = null; this.showToast(T('Settings saved'));
        } catch (e) { alert(T('Failed to save') + ': ' + e.message); }
      },
      // Save just the snapshot retention limit (edited from Collection settings).
      async saveSnapLimit() {
        try {
          const n = Math.max(0, Math.min(1000, parseInt(this.settingsForm.undo_limit, 10) || 0));
          this.settingsForm.undo_limit = n;
          const s = await api('settings', { method: 'PUT', body: JSON.stringify({ undo_limit: n }) });
          if (s) this.settingsForm = s;
          this.showToast(T('Settings saved'));
          this.refreshUndo();
        } catch (e) { alert(T('Failed to save') + ': ' + (e.message || e)); }
      },
      // ---- snapshots (per-collection change history / undo) ----
      // ---- versions by session (owner, 2026-09-29) ----
      async loadSessVersions() {
        const cid = this.current && this.current.id;
        if (!cid) { this.sessVers.list = []; return; }
        try { const r = await api('collections/' + cid + '/sessions'); this.sessVers.list = r.versions || []; } catch (e) { this.sessVers.list = []; }
      },
      async openSessVersions() { this.sessVers.open = true; await this.loadSessVersions(); },
      async restoreSessVersion(v) {
        const cid = this.current && this.current.id;
        if (!cid || this.busy) return;
        if (!confirm(T('Put the collection back to how it was before this version ({when})? Every newer version goes back too, and the snapshots of this collection are cleared.', { when: this.fmtHistTime(v.started_at) }))) return;
        this.busy = true;
        try {
          const r = await api('collections/' + cid + '/sessions/' + v.id + '/restore', { method: 'POST' });
          this.showToast(T('Put back: {n} records', { n: r.records || 0 }) + (r.kept ? ' ' + T('Left in the other collection because they were changed after the move: {n}', { n: r.kept }) : ''), r.kept ? 6000 : 0);
          await this.afterUndo(cid);
          await this.loadSessVersions();
        } catch (e) { alert(T('Failed') + ': ' + (e.message || e)); }
        finally { this.busy = false; }
      },
      async refreshUndo() {
        try {
          const cid = this.current && this.current.id;
          if (!cid) { this.history = []; this.undoTop = null; return; }
          // what each change did is asked for only while the snapshot list is open: this is
          // read after every save for the undo button, and stays as light as it was
          const withDetail = !!(this.modal && this.modal.type === 'history');
          const h = await api('history?collection=' + cid + (withDetail ? '&detail=1' : ''));
          this.history = h.entries || [];
          const a = this.history.find((e) => !e.undone);
          this.undoTop = a ? a.summary : null;
        } catch (e) { /* snapshots are best-effort */ }
      },
      /** Why a change could not be undone (the server says which). */
      undoRefusedText(r) {
        if (r.refused_reason === 'target_gone') return T('Could not undo: the collection the records belonged to no longer exists.');
        if (r.refused_reason === 'forbidden') return T('Could not undo: you can no longer change this collection (the share was changed, or editing is locked).');
        return T('Could not undo this change.');
      },
      /** Records an undo left alone, because somebody else has changed them since. */
      undoKeptText(r) { return r && r.kept ? T('Kept because somebody else changed them later: {n}', { n: r.kept }) : ''; },
      /** The collections an undo brought back, or made, to put the records into. */
      undoRecoveredText(r) {
        return (r.recovered || []).map((x) => x.how === 'created'
          ? T('A new collection “{name}” was created for the records.', { name: x.name })
          : T('The collection “{name}” was brought back.', { name: x.name })).join(' ');
      },
      async doUndo() {
        if (this.busy) return;
        const cid = this.current && this.current.id;
        if (!cid) return;
        this.busy = true;
        try {
          let r = await api('history/undo', { method: 'POST', body: JSON.stringify({ collection: cid }) });
          if (r && r.refused && r.can_create) {
            // the collection the records belonged to is gone and cannot be brought back
            if (!confirm(T('The original collection cannot be brought back. Create a new collection and restore into it?'))) { this.busy = false; return; }
            r = await api('history/undo', { method: 'POST', body: JSON.stringify({ collection: cid, createNew: true }) });
          }
          if (r && r.refused) {
            // say why, instead of "Nothing to undo" for a change that is there but could not be undone
            this.showToast(this.undoRefusedText(r), 6000);
            await this.afterUndo(cid);
            return;
          }
          if (!r || !r.undone) { this.undoTop = null; this.showToast(T('Nothing to undo')); return; }
          const back = this.undoRecoveredText(r); const kept = this.undoKeptText(r);
          this.showToast(T('Undone: {what}', { what: r.summary || '' }) + (back ? ' ' + back : '') + (kept ? ' ' + kept : ''), back || kept ? 6000 : 0);
          await this.afterUndo(cid);
          if (back) await this.loadCollections();
        } catch (e) { alert(T('Failed') + ': ' + (e.message || e)); }
        finally { this.busy = false; }
      },
      async restoreTo(h) {
        if (this.busy) return;
        const cid = this.current && this.current.id;
        if (!cid || !h) return;
        if (!confirm(T('Undo “{what}” and every change newer than it? This cannot be redone.', { what: h.summary || '' }))) return;
        this.busy = true;
        try {
          const r = await api('history/undo', { method: 'POST', body: JSON.stringify({ collection: cid, downTo: h.id }) });
          const back = r ? this.undoRecoveredText(r) : '';
          this.showToast(TN('Reverted {n} change(s)', (r && r.undone) || 0, 'Reverted {n} change', 'Reverted {n} changes')
            + (back ? ' ' + back : '') + (r && r.refused ? ' ' + this.undoRefusedText(r) : '') + (r && r.kept ? ' ' + this.undoKeptText(r) : ''), (r && (r.refused || r.kept)) || back ? 6000 : 0);
          await this.afterUndo(cid);
          if (back) await this.loadCollections();
        } catch (e) { alert(T('Failed') + ': ' + (e.message || e)); }
        finally { this.busy = false; }
      },
      // Reload the collection (or drop it if the undo removed it) and refresh the list.
      async afterUndo(cid) {
        await this.loadCollections();
        if (this.collections.some((c) => c.id === cid)) {
          try { await this.selectCollection(cid); } catch (e) { /* keep going */ }
        } else if (this.current && this.current.id === cid) {
          this.current = null; this.records = []; if (this.modal && this.modal.type === 'history') this.modal = null;
        }
        await this.refreshUndo();
      },
      async openHistory() { this.modal = { type: 'history' }; await this.refreshUndo(); },
      // ---- per-record version history (independent of the snapshot/undo log above) ----
      async openVersions(id) {
        if (!id) return;
        const rec = this.records.find((r) => r.id === id);
        this.vers = { open: true, id, title: (rec && rec.title) || '', list: [] };
        await this.reloadVersions();
      },
      async reloadVersions() {
        try {
          const r = await api('records/' + this.vers.id + '/versions');
          this.vers.list = r.versions || [];
        } catch (e) { this.showToast(T('Could not read the versions') + ': ' + (e.message || e)); }
      },
      async restoreVersion(number) {
        if (!window.confirm(T('Put version #{n} back? What is in the record now is kept as a version of its own.', { n: String(number).padStart(2, '0') }))) return;
        try {
          await api('records/' + this.vers.id + '/versions/restore', { method: 'POST', body: JSON.stringify({ number }) });
          await this.reloadVersions();
          await this.loadRecords();
          const fresh = this.records.find((r) => r.id === this.vers.id);
          if (fresh && this.editingRecordId === this.vers.id) await this.editRecord(fresh);
          else if (fresh && this.modal && this.modal.type === 'detail' && this.modal.rec && this.modal.rec.id === this.vers.id) this.openRecord(fresh);
          this.showToast(T('Version #{n} restored', { n: String(number).padStart(2, '0') }));
        } catch (e) { alert(T('Failed to restore') + ': ' + (e.message || e)); }
      },
      snapIcon(op) {
        return { 'record.create': '➕', 'record.update': '✏️', 'record.delete': '🗑', 'record.delete_many': '🗑', 'record.reorder': '⇅', 'record.bulk_add': '📥', 'record.transfer': '↔', 'record.transfer': '↔', 'fields.replace': '🧩', 'fields.append': '🧩', 'collection.create': '🗂️', 'collection.update': '⚙️', 'collection.delete': '🗑', 'collection.duplicate': '📄' }[op] || '•';
      },
      snapOpLabel(op) {
        return { 'record.create': T('Add record'), 'record.update': T('Edit record'), 'record.delete': T('Delete record'), 'record.delete_many': T('Delete records'), 'record.reorder': T('Reorder records'), 'record.bulk_add': T('Import records'), 'record.transfer': T('Move / copy records'), 'fields.replace': T('Edit fields'), 'fields.append': T('Add fields'), 'collection.create': T('Create collection'), 'collection.update': T('Collection settings'), 'collection.delete': T('Delete collection'), 'collection.duplicate': T('Duplicate collection') }[op] || op;
      },
      // ---- what a snapshot did (owner, 2026-11-04: 「何を行ったかがわかるように」) ----
      // The server sends each entry's `detail` (HistoryView.php): secret values and values a
      // recipient may not see never come; here they are only put into words.
      snapEmpty(v) { return (v === undefined || v === null || v === '') ? T('(empty)') : v; },
      snapTarget(g) {
        const d = g.head.detail;
        if (g.items.length > 1) return T('Records: {n}', { n: g.items.length });
        if (d) {
          if (d.title) return d.title;
          if (d.titles && d.titles.length === 1 && (d.count || 1) === 1) return d.titles[0];
          if (d.count && d.kind !== 'collection') return T('Records: {n}', { n: d.count });
        }
        // The saved one-line summary often repeats the label shown just before it
        // ("Edit fields  Edit fields", "Edit record  Edited: A"): keep only what it adds.
        const sum = g.head.summary || '';
        if (sum === this.snapOpLabel(g.head.op)) return '';
        const pre = T('Edited: %s').split('%s')[0];
        if (g.head.op === 'record.update' && pre && sum.startsWith(pre)) return sum.slice(pre.length);
        return sum;
      },
      snapChangeLines(d) {
        const out = [];
        for (const c of (d.changes || [])) {
          if (c.secret) out.push({ text: c.label + ': ' + T('secret field changed'), cls: 'sec' });
          else if (c.attach) out.push({ text: c.label + ': ' + (c.attach === 'file' ? T('file changed') : T('image changed')), cls: 'att' });
          else if (c.before) out.push({ text: c.label + ': ' + this.snapEmpty(c.old) + '  (' + T('before the change') + ')', cls: 'old' });
          else out.push({ text: c.label + ': ' + this.snapEmpty(c.old) + ' → ' + this.snapEmpty(c.new), cls: '' });
        }
        if (d.more) out.push({ text: T('More fields: {n}', { n: d.more }), cls: 'more' });
        return out;
      },
      snapSettingName(k) {
        return { name: T('Name'), icon: T('Icon'), color: T('Color'), description: T('Description'), locked: T('Edit lock (view only)'),
          key_head: T('Title display'), key_sep: T('Title display'), key_sep_char: T('Title display'), files_folder: T('Attachment folder (this collection)'),
          map_provider: T('Map service (this collection)'), secret: T('6-digit secret key') }[k] || k;
      },
      snapLines(g) {
        // several records changed by one action (find & replace): the first few, each with its changes
        if (g.items.length > 1) {
          const out = [];
          for (const h of g.items.slice(0, 3)) {
            out.push({ text: h.summary || '', cls: 'rec' });
            if (h.detail && h.detail.kind === 'edit') out.push(...this.snapChangeLines(Object.assign({}, h.detail, { more: 0 })).slice(0, 2).map((l) => Object.assign(l, { cls: (l.cls + ' sub').trim() })));
          }
          if (g.items.length > 3) out.push({ text: '…', cls: 'more' });
          return out;
        }
        const d = g.head.detail;
        if (!d) return [];
        const list = (a) => (a || []).join(', ');
        switch (d.kind) {
          case 'edit': return this.snapChangeLines(d);
          case 'add': return (d.fields || []).map((f) => ({ text: f.label + ': ' + f.value, cls: '' }));
          case 'delete':
          case 'import': {
            if ((d.count || 0) <= 1 && d.kind === 'delete') return [];
            const out = (d.titles || []).map((t) => ({ text: t, cls: 'rec' }));
            if ((d.count || 0) > (d.titles || []).length && out.length) out.push({ text: '…', cls: 'more' });
            return out;
          }
          case 'transfer':
            if (!d.from) return d.to ? [{ text: T('Moved to “{to}”', { to: d.to }), cls: '' }] : [];
            return [{ text: T(d.mode === 'move' ? 'Moved: {from} → {to}' : 'Copied: {from} → {to}', { from: d.from, to: d.to || '' }), cls: '' }];
          case 'fields': {
            const out = [];
            if (d.added) out.push({ text: T('Fields added: {list}', { list: list(d.added) }), cls: '' });
            if (d.removed) out.push({ text: T('Fields removed: {list}', { list: list(d.removed) }), cls: '' });
            if (d.renamed) out.push({ text: T('Fields renamed: {list}', { list: d.renamed.map((r) => r[0] + ' → ' + r[1]).join(', ') }), cls: '' });
            if (d.changed) out.push({ text: T('Field type or secrecy changed: {list}', { list: list(d.changed) }), cls: '' });
            return out;
          }
          case 'settings': {
            const out = [];
            if (d.name && d.name.length === 2) out.push({ text: T('Name') + ': ' + this.snapEmpty(d.name[0]) + ' → ' + this.snapEmpty(d.name[1]), cls: '' });
            const rest = [...new Set((d.settings || []).filter((k) => k !== 'name').map((k) => this.snapSettingName(k)))];
            if (rest.length) out.push({ text: T('Settings changed: {list}', { list: rest.join(', ') }), cls: '' });
            return out;
          }
          case 'collection': return [{ text: T('Records: {n}', { n: d.count || 0 }) + ' · ' + T('Fields: {n}', { n: d.nfields || 0 }), cls: '' }];
        }
        return [];
      },
      snapDetail(h) {
        let dt = h.created_at;
        try { const d = new Date(h.created_at); if (!isNaN(d)) dt = d.toLocaleString(); } catch (e) { /* keep raw */ }
        return this.snapOpLabel(h.op) + ' — ' + (h.summary || '') + '\n' + dt + (h.undone ? '\n(' + T('undone') + ')' : '');
      },
      fmtHistTime(s) {
        try { const d = new Date(s); if (isNaN(d)) return s; return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
        catch (e) { return s; }
      },
      async clearHistoryConfirm() {
        const cid = this.current && this.current.id;
        if (!cid) return;
        if (!confirm(T('Delete all snapshots for this collection? Undo will no longer be possible for past changes.'))) return;
        try { await api('history?collection=' + cid, { method: 'DELETE' }); this.history = []; this.undoTop = null; this.showToast(T('Snapshots cleared')); }
        catch (e) { alert(T('Failed') + ': ' + (e.message || e)); }
      },
      // ---- full backup / restore ----
      openBackup() { this.backupForm = { password: '', own: false, archive: '', archive2: '', busy: false, err: '' }; this.modal = { type: 'backup' }; },
      openRestore() { this.restoreForm = { password: '', busy: false, err: '', fileName: '', file: null, archive: '', confirm: false, mode: 'overwrite' }; this.modal = { type: 'restore' }; },
      async doBackup() {
        if (!this.backupForm.password) { this.backupForm.err = T('Please enter your password'); return; }
        // A password of the archive's own, so a backup that gets out does not give away the
        // login password (review K10).
        const own = this.backupForm.own;
        if (own && this.backupForm.archive.length < 8) { this.backupForm.err = T('The archive password must be at least 8 characters'); return; }
        if (own && this.backupForm.archive !== this.backupForm.archive2) { this.backupForm.err = T('The two archive passwords do not match'); return; }
        this.backupForm.busy = true; this.backupForm.err = '';
        try {
          const res = await fetch(BASE + 'api/backup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'requesttoken': TOKEN },
            credentials: 'same-origin',
            body: JSON.stringify(own ? { password: this.backupForm.password, archive_password: this.backupForm.archive } : { password: this.backupForm.password }),
          });
          if (!res.ok) { let m = ''; try { m = (await res.json()).error; } catch (e) { /* ignore */ } throw new Error(m || res.statusText); }
          const blob = await res.blob();
          const uid = (window.OC && OC.getCurrentUser && OC.getCurrentUser()) ? OC.getCurrentUser().uid : 'user';
          const d = new Date();
          const ymd = '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
          const fname = 'RegiBase-' + uid + '_' + ymd + '_backup.zip';
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a'); a.href = url; a.download = fname;
          document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
          this.modal = null; this.showToast(T('Backup downloaded'));
        } catch (e) { this.backupForm.err = e.message || String(e); }
        finally { this.backupForm.busy = false; }
      },
      onRestoreFile(e) {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        // Kept as the File itself and sent as an upload: it used to be read whole into a
        // base64 data URL (review K11).
        this.restoreForm.fileName = f.name;
        this.restoreForm.file = f;
      },
      async doRestore() {
        if (!this.restoreForm.file) { this.restoreForm.err = T('Please choose a file'); return; }
        if (!this.restoreForm.password) { this.restoreForm.err = T('Please enter your password'); return; }
        if (this.restoreForm.mode === 'overwrite' && !this.restoreForm.confirm) { this.restoreForm.err = T('Please check the confirmation box'); return; }
        this.restoreForm.busy = true; this.restoreForm.err = '';
        try {
          const fd = new FormData();
          fd.append('password', this.restoreForm.password);
          if (this.restoreForm.archive) fd.append('archive_password', this.restoreForm.archive);
          fd.append('mode', this.restoreForm.mode);
          fd.append('backup', this.restoreForm.file, this.restoreForm.fileName || 'backup.zip');
          // no Content-Type here: the browser sets multipart/form-data with its boundary
          const res = await api('restore', { method: 'POST', headers: { 'requesttoken': TOKEN }, body: fd });
          this.modal = null;
          this.showToast(T('Restored') + this.paren(TN('Imported {n} items', res.records, 'Imported {n} item')));
          if (res.attachments_failed) alert(TN('{n} attachment(s) in the backup could not be restored.', res.attachments_failed, '{n} attachment in the backup could not be restored.', '{n} attachments in the backup could not be restored.'));
          await this.reloadAfterRestore();
        } catch (e) { this.restoreForm.err = e.message || String(e); }
        finally { this.restoreForm.busy = false; }
      },
      async reloadAfterRestore() {
        encKey = null; collKeys = {};
        const s = await api('settings');
        this.settingsForm = s; this.theme = s.theme || 'auto';
        this.languages = s.languages || this.languages;
        await this.applyLanguage(s.language || 'auto');
        this.applyTheme();
        this.enc = { enabled: !!s.enc_enabled, unlocked: false, salt: s.enc_salt || '', verifier: s.enc_verifier || '', iter: Number(s.enc_kdf_iter) || rbcrypto.KDF_LEGACY, id: s.enc_key_id || '' };
        this.templates = []; // re-fetched lazily when the New collection picker next opens
        this.current = null; this.records = []; this.clearSelection();
        await this.loadCollections();
      },
      async openTemplatePicker() {
        this.modal = { type: 'template' };
        if (!this.templates.length) {
          this.templatesLoading = true;
          try { this.templates = await api('templates'); }
          catch (e) { /* keep empty; modal shows nothing to pick */ }
          finally { this.templatesLoading = false; }
        }
      },
      async createFromTemplate(tpl, read) {
        if (!read && tpl.guide && tpl.guide.length) { this.modal = { type: 'tplGuide', tpl }; return; }
        const body = { name: tpl.name, icon: tpl.icon, color: tpl.color, description: tpl.description, fields: tpl.fields };
        await this.createCollectionWithConflictCheck(body);
      },
      // POST a new collection. If its save folder would clash with another
      // collection's, the server replies { folder_conflict } instead of creating;
      // we then ask the user (reuse the folder / add a number). `choice` carries
      // that answer on the retry.
      async createCollectionWithConflictCheck(body, choice) {
        this.busy = true;
        try {
          const payload = choice ? { ...body, folder_choice: choice } : body;
          const c = await api('collections', { method: 'POST', body: JSON.stringify(payload) });
          if (c && c.folder_conflict) {
            this.pendingCreate = { body, folder: c.folder };
            this.modal = { type: 'folderConflict' };
            return;
          }
          this.modal = null; await this.loadCollections(); await this.selectCollection(c.id);
          this.showToast(T('Collection created'));
        } catch (e) { alert(T('Failed to save') + ': ' + (e.message || e)); } finally { this.busy = false; }
      },
      // Answer the folder-name conflict prompt: reuse=true keeps the same folder,
      // reuse=false creates with a number appended.
      async resolveFolderConflict(reuse) {
        const pc = this.pendingCreate;
        this.pendingCreate = null;
        if (!pc) { this.modal = null; return; }
        await this.createCollectionWithConflictCheck(pc.body, reuse ? 'reuse' : 'suffix');
      },
      cancelFolderConflict() { this.pendingCreate = null; this.modal = null; },
      // The guide for AIs on GitHub, in the user's language when there is one
      aiGuideUrl() {
        const have = ['ja', 'en', 'de', 'fr', 'es', 'it', 'pt_BR', 'ru', 'zh_CN', 'ko'];
        const l = String(pluralLang || (typeof OC !== 'undefined' && OC.getLanguage && OC.getLanguage()) || 'en').replace('-', '_');
        const g = have.includes(l) ? l : (have.find((x) => x.split('_')[0] === l.split('_')[0]) || 'en');
        return 'https://github.com/ktec-nc-apps/RegiBase/blob/main/docs/ai-guide/' + g + '.md';
      },
      async refreshTemplates() {
        this.templatesLoading = true;
        try { this.templates = await api('templates'); }
        catch (e) { /* keep previous */ }
        finally { this.templatesLoading = false; }
      },
      // ---- collection duplication ----
      openDuplicate() {
        if (!this.current) return;
        this.dupForm = { name: (this.current.name + ' ' + T('(copy)')).trim(), withRecords: false, busy: false };
        this.modal = { type: 'duplicate' };
      },
      async commitDuplicate() {
        if (!this.current || !this.dupForm.name.trim()) return;
        this.dupForm.busy = true;
        try {
          const c = await api('collections/' + this.current.id + '/duplicate', {
            method: 'POST',
            body: JSON.stringify({ with_records: this.dupForm.withRecords, name: this.dupForm.name.trim() }),
          });
          this.modal = null; await this.loadCollections(); await this.selectCollection(c.id);
          this.showToast(T('Collection duplicated'));
        } catch (e) { this.showToast(e.message || String(e)); }
        finally { this.dupForm.busy = false; }
      },
      // ---- templates: save-as / edit / delete / reset ----
      async saveAsTemplate() {
        if (!this.current) return;
        try {
          await api('templates', { method: 'POST', body: JSON.stringify({ from_collection: this.current.id }) });
          this.templates = [];
          this.showToast(T('Saved as template'));
        } catch (e) { this.showToast(e.message || String(e)); }
      },
      openTemplateEditor(tpl) {
        this.schemaMode = 'template';
        this.tplEdit = {
          row_id: tpl.row_id || null,
          key: tpl.key,
          builtin_key: tpl.builtin ? tpl.key : null,
          name: tpl.name || '', icon: tpl.icon || '📁', color: tpl.color || '#3b82f6',
          description: tpl.description || '', busy: false,
        };
        this.schemaFields = this.fieldsToSchemaRows(tpl.fields || []);
        this.modal = { type: 'schema' };
      },
      closeSchemaEditor() {
        this.stopAutoScroll();
        const wasTemplate = this.schemaMode === 'template';
        this.schemaMode = 'collection';
        this.modal = wasTemplate ? { type: 'template' } : null;
      },
      async saveTemplate() {
        const fields = this.serializeSchemaFields();
        if (!fields.length) { alert(T('Keep at least one field')); return; }
        if (!fields.some((f) => f.is_title)) fields[0].is_title = true;
        const name = (this.tplEdit.name || '').trim();
        if (!name) { alert(T('Enter a template name')); return; }
        const body = { name, icon: this.tplEdit.icon || '📁', color: this.tplEdit.color || '#3b82f6', description: this.tplEdit.description || '', fields };
        try {
          if (this.tplEdit.row_id) {
            await api('templates/' + this.tplEdit.row_id, { method: 'PUT', body: JSON.stringify(body) });
          } else if (this.tplEdit.builtin_key) {
            await api('templates/builtin/' + encodeURIComponent(this.tplEdit.builtin_key), { method: 'POST', body: JSON.stringify(body) });
          } else {
            await api('templates', { method: 'POST', body: JSON.stringify(body) });
          }
          this.schemaMode = 'collection'; this.templates = [];
          this.showToast(T('Template saved'));
          await this.openTemplatePicker();
        } catch (e) { this.showToast(e.message || String(e)); }
      },
      async deleteTemplate(tpl) {
        if (!tpl.row_id) return;
        if (!confirm(T('Delete the template “{name}”?', { name: tpl.name }))) return;
        try {
          await api('templates/' + tpl.row_id, { method: 'DELETE' });
          this.templates = []; await this.openTemplatePicker();
          this.showToast(T('Template deleted'));
        } catch (e) { this.showToast(e.message || String(e)); }
      },
      async resetTemplate(tpl) {
        if (!confirm(T('Reset “{name}” to the built-in default?', { name: tpl.name }))) return;
        try {
          await api('templates/builtin/' + encodeURIComponent(tpl.key), { method: 'DELETE' });
          this.templates = []; await this.openTemplatePicker();
          this.showToast(T('Reset to default'));
        } catch (e) { this.showToast(e.message || String(e)); }
      },
      goHome(push = true) {
        this.current = null; this.records = []; this.search = ''; this.sidebarOpen = false; this.selectedIds = [];
        try { localStorage.removeItem('rb-open-coll'); } catch (e) { /* ignore */ }
        if (this.modal) this.modal = null;
        if (push) this.pushNav({ cid: null });
      },
      /** tab: which tab to open on ("share" from the list menu's Share settings, Issue #1). */
      openCollSettings(tab) {
        this.collForm = { name: this.current.name, icon: this.current.icon, color: this.current.color, description: this.current.description || '', locked: !!this.current.locked, key_head: !!this.current.key_head, key_sep: this.current.key_sep || 'space', key_sep_char: this.current.key_sep_char || '', files_folder: this.current.files_folder || '', map_provider: this.current.map_provider || '', secret: !!this.current.secret, secret_pin: '' };
        // A temporary share password is put in the box; the owner may change it (owner, 2026-09-24).
        this.sharePanel = { shares: [], q: '', results: [], searching: false, recipient: null, recipientName: '', recipientType: 'user', perm: 'view', password: rbcrypto.tempPassword(), expires: '', shareSecrets: true, notice: '', err: '', busy: false };
        this.modal = { type: 'collSettings' };
        this.permOpen = false;
        this.iconPickerOpen = false;
        this.collCat = this.catMap[this.current.id] || '';
        this.collTab = this.collTabs.some((x) => x.id === tab) ? tab : (this.collTabs[0] || { id: 'data' }).id;
        if (this.isOwner) this.loadShares();
        this.refreshUndo(); // load this collection's snapshot count
        this.loadSessVersions();
        api('settings').then((s) => { if (s) this.settingsForm = s; }).catch(() => {}); // for the keep-limit field
      },
      // ---- icon (emoji) picker ----
      // The Unicode set is ~150 KB with its names, so it is loaded on first use only.
      async loadEmoji() {
        if (this.emoji.groups.length || this.emojiLoading) return;
        this.emojiLoading = true;
        try {
          const r = await api('emoji/' + encodeURIComponent((this.settingsForm && this.settingsForm.language) || 'auto'));
          this.emoji = { groups: r.groups || [], names: r.names || {} };
        } catch (e) { /* the recommended tab still works without it */ }
        this.emojiLoading = false;
      },
      openIconPicker(target) {
        this.iconPickerOpen = !(this.iconPickerOpen && this.iconTarget === target);
        this.iconTarget = target;
        if (!this.iconPickerOpen) return;
        this.emojiQuery = '';
        this.loadEmoji();
      },
      pickIcon(em) {
        const form = this[this.iconTarget];
        if (form) form.icon = em;
        this.iconPickerOpen = false;
      },
      // CLDR short name for the tooltip; the stored value is "name|keyword keyword".
      emojiName(em) {
        const n = this.emoji.names[em];
        return n ? n.split('|')[0] : em;
      },
      // ---- internal sharing (owner side) ----
      shareBadge(c) { if (!c) return ''; if (c.shared_by_me) return '🔗'; if (c.shared_with_me) return '👥'; return ''; },
      shareBadgeTitle(c) { if (!c) return ''; if (c.shared_by_me) return T('Shared by you'); if (c.shared_with_me) return T('Shared with you'); return ''; },
      async loadShares() {
        try {
          const r = await api('collections/' + this.current.id + '/shares');
          this.sharePanel.shares = r.shares || [];
        } catch (e) {
          // said on the screen, where an empty list used to hide it (Issue #1, 2026-11-08)
          this.sharePanel.err = T('The existing shares could not be loaded: {error}', { error: (e && e.message) || String(e) });
        }
      },
      async searchShareUsers() {
        const q = this.sharePanel.q.trim();
        if (!q) { this.sharePanel.results = []; return; }
        this.sharePanel.searching = true;
        try {
          const r = await api('users/search?q=' + encodeURIComponent(q));
          const already = new Set(this.sharePanel.shares.map((s) => (s.recipient_type || 'user') + ':' + s.recipient_uid));
          const all = [...(r.users || []), ...(r.groups || [])];
          this.sharePanel.results = all.filter((u) => !already.has((u.type || 'user') + ':' + u.uid));
          this.sharePanel.searched = q;
        } catch (e) {
          this.sharePanel.results = [];
          this.sharePanel.err = T('The search failed: {error}', { error: (e && e.message) || String(e) });
        }
        finally { this.sharePanel.searching = false; }
      },
      pickShareUser(u) { this.sharePanel.recipient = u.uid; this.sharePanel.recipientName = u.name; this.sharePanel.recipientType = u.type || 'user'; this.sharePanel.results = []; this.sharePanel.q = ''; },
      clearShareRecipient() { this.sharePanel.recipient = null; this.sharePanel.recipientName = ''; this.sharePanel.recipientType = 'user'; },
      // The collection's own key, made the first time it is shared with its secrets: its
      // secret values move from the master key to this key in one go (nothing is written
      // if one of them cannot be read), and the owner keeps it wrapped with the master key.
      // The master key itself is never handed to anybody (owner, 2026-09-24; review K3).
      async ensureCollKey(c) {
        if (c.key_wrap) { const k = await this.keyFor(c); if (!k) throw new Error(T('The collection key could not be opened.')); return k; }
        const dek = await rbcrypto.newKey();
        const wrap = await rbcrypto.encrypt(encKey, await rbcrypto.exportKeyB64(dek));
        const r = await api('secrets/owned?collection=' + c.id);
        if ((r.key_id || '') !== this.keyIdFor(c)) throw new Error(T('Please reload the page and try again.'));
        const same = rbcrypto.sameForSame(async (v) => rbcrypto.encrypt(dek, rbcrypto.isEnc(v) ? await rbcrypto.decrypt(encKey, v) : String(v)), new Map());
        const items = []; const failed = [];
        for (const it of (r.items || [])) {
          if (Number(it.collection) !== Number(c.id)) continue;
          const data = {};
          for (const k of Object.keys(it.data || {})) {
            const v = it.data[k]; let nv = null;
            try { nv = await same(it, k, v); } catch (e) { nv = null; }
            if (nv == null) { failed.push('#' + it.id + ' (' + k + ')'); continue; }
            data[k] = nv;
          }
          items.push({ id: it.id, data });
        }
        if (failed.length) throw new Error(TN('{n} value(s) could not be decrypted, so nothing was changed: {list}', failed.length, '{n} value could not be decrypted, so nothing was changed: {list}', '{n} values could not be decrypted, so nothing was changed: {list}', { list: failed.slice(0, 20).join(', ') }));
        // The collection's versions and undo history go under its new key too; they stayed under
        // the master key and were then read with the wrong one (review, second look). A value that
        // does not open is left as it is, as in a key change.
        const side = { vers: [], hist: [] };
        for (const name of ['vers', 'hist']) {
          for (const it of (r[name] || [])) {
            if (String(it.collection) !== String(c.id)) continue;
            const data = {}; let changed = false;
            for (const k of Object.keys(it.data || {})) {
              const v = it.data[k];
              try { data[k] = await same(it, k, v); changed = true; } catch (e) { /* left as it is */ }
            }
            if (changed) side[name].push({ ref: it.ref, data });
          }
        }
        await api('secrets/rekey', { method: 'POST', body: JSON.stringify({ items, vers: side.vers, hist: side.hist, collection: c.id, settings: { coll_wraps: { [c.id]: wrap } }, stamp: r.stamp || '' }) });
        const now = await api('collections/' + c.id);   // the server has given the key its name
        if (now.key_wrap !== wrap) throw new Error(T('Please reload the page and try again.'));
        c.key_wrap = wrap; c.key_id = now.key_id; collKeys[c.id] = { id: now.key_id, key: dek };
        const inList = (this.collections || []).find((x) => x.id === c.id); if (inList) { inList.key_wrap = wrap; inList.key_id = now.key_id; }
        if (this.current && this.current.id === c.id) { this.current.key_wrap = wrap; this.current.key_id = now.key_id; await this.loadRecords(); }
        return dek;
      },
      // The collection key wrapped with a share password, for one share.
      async wrapForShare(pw) {
        const dek = await this.ensureCollKey(this.current);
        const encSalt = rbcrypto.randSaltB64();
        const wk = await rbcrypto.deriveKey(pw, encSalt);
        return { enc_key: await rbcrypto.encrypt(wk, await rbcrypto.exportKeyB64(dek)), enc_salt: encSalt, _key: this.keyIdFor(this.current) };
      },
      async addShare() {
        const sp = this.sharePanel;
        sp.err = ''; sp.notice = '';
        if (!sp.recipient) return;
        const pw = String(sp.password || '').trim();
        const body = { recipient: sp.recipient, recipient_type: sp.recipientType || 'user', perm: sp.perm, expires_at: sp.expires || '' };
        const withSecrets = this.collectionHasSecret && this.enc.enabled && sp.shareSecrets;
        if (withSecrets && !pw) { sp.err = T('Set a share password to share secret fields.'); return; }
        if (withSecrets && !encKey) { sp.err = T('Unlock with your master key first to share the secret fields.'); return; }
        sp.busy = true;
        try {
          if (pw) {
            // The password itself never goes to the server: only a value derived from it.
            const authSalt = rbcrypto.randSaltB64();
            body.auth = await rbcrypto.authOf(pw, authSalt); body.auth_salt = authSalt;
            if (withSecrets) Object.assign(body, await this.wrapForShare(pw));
          }
          const s = await api('collections/' + this.current.id + '/shares', { method: 'POST', body: JSON.stringify(body) });
          this.sharePanel.shares.push(s);
          const who = sp.recipientName || sp.recipient;
          this.clearShareRecipient();
          if (pw) sp.notice = T('Share password for {name}: {password} — tell it to them yourself; it is not kept anywhere.', { name: who, password: pw });
          sp.perm = 'view'; sp.password = rbcrypto.tempPassword(); sp.expires = '';
          await this.loadCollections();
          if (withSecrets) await this.loadRecords();
          this.showToast(T('Shared'));
        } catch (e) { sp.err = e.message || String(e); }
        finally { sp.busy = false; }
      },
      async changeShareExpiry(s, date) {
        const qs = '?recipient_type=' + encodeURIComponent(s.recipient_type || 'user');
        try { const r = await api('collections/' + this.current.id + '/shares/' + encodeURIComponent(s.recipient_uid) + qs, { method: 'PATCH', body: JSON.stringify({ expires_at: date || '' }) }); Object.assign(s, r); }
        catch (e) { this.showToast(e.message || String(e)); }
      },
      // A new share password for an existing share (the old wrapped key goes with the old one).
      async renewSharePassword(s) {
        const pw = window.prompt(T('New share password for {name} (you may change it):', { name: s.recipient_name || s.recipient_uid }), rbcrypto.tempPassword());
        if (pw == null) return;
        const p = String(pw).trim();
        const body = {};
        try {
          if (p) {
            const authSalt = rbcrypto.randSaltB64();
            body.auth = await rbcrypto.authOf(p, authSalt); body.auth_salt = authSalt;
            if (this.collectionHasSecret && this.enc.enabled && encKey) Object.assign(body, await this.wrapForShare(p));
          } else { body.auth = ''; }
          const qs = '?recipient_type=' + encodeURIComponent(s.recipient_type || 'user');
          const r = await api('collections/' + this.current.id + '/shares/' + encodeURIComponent(s.recipient_uid) + qs, { method: 'PATCH', body: JSON.stringify(body) });
          Object.assign(s, r);
          if (p) this.sharePanel.notice = T('Share password for {name}: {password} — tell it to them yourself; it is not kept anywhere.', { name: s.recipient_name || s.recipient_uid, password: p });
        } catch (e) { this.showToast(e.message || String(e)); }
      },
      async changeSharePerm(s, perm) {
        const qs = '?recipient_type=' + encodeURIComponent(s.recipient_type || 'user');
        try { const r = await api('collections/' + this.current.id + '/shares/' + encodeURIComponent(s.recipient_uid) + qs, { method: 'PATCH', body: JSON.stringify({ perm }) }); s.perm = r.perm; }
        catch (e) { this.showToast(e.message || String(e)); }
      },
      async removeShare(s) {
        if (!confirm(T('Stop sharing with {name}?', { name: s.recipient_name || s.recipient_uid }))) return;
        const type = s.recipient_type || 'user';
        try {
          await api('collections/' + this.current.id + '/shares/' + encodeURIComponent(s.recipient_uid) + '?recipient_type=' + encodeURIComponent(type), { method: 'DELETE' });
          this.sharePanel.shares = this.sharePanel.shares.filter((x) => !(x.recipient_uid === s.recipient_uid && (x.recipient_type || 'user') === type));
          await this.loadCollections();
        } catch (e) { this.showToast(e.message || String(e)); }
      },
      // ---- recipient unlock (share password) ----
      promptShareUnlock(cid, name, next) {
        this.shareUnlock = { open: true, cid, name: name || '', hasSecrets: false, password: '', err: '', busy: false, next };
      },
      cancelShareUnlock() { this.shareUnlock = { open: false, cid: null, name: '', hasSecrets: false, password: '', err: '', busy: false, next: null }; },
      async doShareUnlock() {
        const su = this.shareUnlock;
        su.err = ''; su.busy = true;
        try {
          const coll = (this.collections || []).find((x) => x.id === su.cid) || {};
          const auth = coll.auth_salt ? await rbcrypto.authOf(su.password, coll.auth_salt) : '';
          const res = await api('collections/' + su.cid + '/unlock', { method: 'POST', body: JSON.stringify({ auth }) });
          sharedUnlocked[su.cid] = true;
          if (res.enc_key && res.enc_salt) {
            try {
              const wrapKey = await rbcrypto.deriveKey(su.password, res.enc_salt);
              const raw = await rbcrypto.decrypt(wrapKey, res.enc_key);
              sharedKeys[su.cid] = await rbcrypto.importKeyB64(raw); sharedKeyIds[su.cid] = res.key_id || '';
            } catch (e) { /* secrets stay masked if unwrap fails */ }
          }
          const next = su.next;
          this.cancelShareUnlock();
          if (next) await next();
        } catch (e) { su.err = T('Incorrect share password'); su.busy = false; }
      },
      exportCollection(format) {
        if (!this.current) return;
        const url = BASE + 'api/collections/' + this.current.id + '/export?format=' + format;
        const a = document.createElement('a');
        a.href = url; a.download = ''; a.rel = 'noopener';
        document.body.appendChild(a); a.click(); a.remove();
        this.showToast(T('Exported {fmt}', { fmt: format === 'json' ? 'JSON' : 'CSV' }));
      },
      async saveCollSettings() {
        const wasSecret = !!this.current.secret;
        const pin = String(this.collForm.secret_pin || '').trim();
        if (this.collForm.secret) {
          if (pin !== '' && !/^\d{6}$/.test(pin)) { alert(T('The secret key must be exactly 6 digits.')); return; }
          if (!wasSecret && pin === '') { alert(T('Set a 6-digit secret key to make this collection secret.')); return; }
        }
        // When the title changed and the attachment folder is still the auto-derived
        // one (its last path segment matches the old title) and wasn't hand-edited,
        // ask — with a dedicated in-app dialog — whether to rename that folder too.
        // Any other case (custom folder, no title change): save straight away.
        const oldName = String(this.current.name || '');
        const newName = String(this.collForm.name || '').trim();
        const curFolder = String(this.current.files_folder || '');
        const lastSeg = curFolder.includes('/') ? curFolder.slice(curFolder.lastIndexOf('/') + 1) : curFolder;
        const folderUnchanged = String(this.collForm.files_folder || '') === curFolder;
        if (newName && newName !== oldName && folderUnchanged && lastSeg === oldName) {
          const parent = curFolder.includes('/') ? curFolder.slice(0, curFolder.lastIndexOf('/') + 1) : '';
          this.folderAsk = { open: true, busy: false, from: curFolder, to: parent + newName };
          return;
        }
        await this.commitCollSettings(false);
      },
      // Cancel the folder-rename question and return to the settings dialog (nothing saved).
      cancelFolderAsk() { this.folderAsk = { open: false }; },
      // Persist the collection settings. renameFolder tells the backend whether to also
      // rename the attachment folder (only set true from the dedicated dialog's confirm).
      async commitCollSettings(renameFolder) {
        const pin = String(this.collForm.secret_pin || '').trim();
        const body = { ...this.collForm, secret_pin: pin };
        if (renameFolder) body.rename_folder = true;
        if (this.folderAsk.open) this.folderAsk.busy = true;
        let c;
        try {
          c = await api('collections/' + this.current.id, { method: 'PATCH', body: JSON.stringify(body) });
        } catch (e) { this.folderAsk = { open: false }; alert(T('Failed') + ': ' + (e.message || e)); return; }
        this.current = { ...this.current, ...c };
        // Keep a just-made-secret collection visible for this session (so it doesn't
        // vanish from the list the moment you save it), using the key you just set.
        if (this.collForm.secret && pin) { secretPins.add(pin); this.secretShown = true; }
        this.folderAsk = { open: false };
        const cat = String(this.collCat || '').replace(/\s+/g, ' ').trim();
        if (cat !== (this.catMap[this.current.id] || '')) await this.setCategory(this.current.id, cat);
        await this.loadCollections(); this.modal = null; this.showToast(T('Saved'));
      },
      deleteCollection() {
        if (!this.isOwner || !this.current) return;
        // Open a confirm dialog that also asks whether to trash the save folder
        // (default off — the folder is kept unless the user opts in).
        this.modal = { type: 'delColl', deleteFolder: false, busy: false, folderHasData: false };
        this.checkDeleteFolderData();
      },
      // Does this collection's save folder actually hold any files? Used to show
      // the "data will be moved to the trash" note only when there is data.
      async checkDeleteFolderData() {
        const folder = String((this.current && this.current.files_folder) || '').trim();
        if (!folder) return;
        try {
          const r = await api('files/browse?path=' + encodeURIComponent(folder));
          const n = Array.isArray(r.entries) ? r.entries.length : 0;
          if (this.modal && this.modal.type === 'delColl') this.modal.folderHasData = n > 0;
        } catch (e) { /* folder missing / unreadable → treat as empty */ }
      },
      async doDeleteCollection() {
        if (!this.isOwner || !this.current || !this.modal) return;
        const del = !!this.modal.deleteFolder;
        this.modal.busy = true;
        try {
          await api('collections/' + this.current.id + (del ? '?delete_folder=1' : ''), { method: 'DELETE' });
        } catch (e) {
          this.modal.busy = false;
          this.showToast(T('Could not delete the collection'));
          return;
        }
        this.modal = null; this.current = null; this.records = []; await this.loadCollections(); this.showToast(T('Deleted'));
      },
      // "records with data / total" for a field, shown at the bottom-right of its
      // editor row. Unsaved fields (no key yet) count as 0.
      fieldFill(f) {
        const total = this.records.length;
        const k = f.key;
        if (!k) return '0/' + total;
        let n = 0;
        for (const r of this.records) { const v = r.data ? r.data[k] : null; if (v != null && v !== '') n++; }
        return n + '/' + total;
      },
      fieldsToSchemaRows(fields) {
        const rows = (fields || []).map((f) => {
          const o = (f.options && typeof f.options === 'object' && !Array.isArray(f.options)) ? f.options : {};
          return {
            ...f,
            list_show: f.list_show !== false,
            table_show: f.table_show !== false,
            card_show: f.card_show !== false,
            options: (CHOICE_TYPES.includes(f.type) && Array.isArray(f.options)) ? f.options.join('\n') : '',
            _orig: f.type === 'image' ? o.max === 0 : false,
            _max: (f.type === 'image' && o.max > 0) ? o.max : 1600,
            _ratio: f.type === 'image_crop' ? (o.ratio || '1:1') : '1:1',
            _out: (f.type === 'image_crop' && o.out > 0) ? o.out : 600,
            _format: o.format || 'jpeg',
            _charset: (RULE_TYPES.includes(f.type) && o.charset) ? o.charset : 'none',
            _pattern: (RULE_TYPES.includes(f.type) && o.pattern) ? o.pattern : '',
            _rmin: (RULE_TYPES.includes(f.type) && o.min > 0) ? o.min : '',
            _rmax: (RULE_TYPES.includes(f.type) && o.max > 0) ? o.max : '',
            _kdbx: o.kdbx || null,
            _uid: this.uidCounter++,
            _cnext: 0,                              // _uid of the next field to append (chain)
            _csep: (f.concat_sep || 'space'),       // separator placed after this field
            _csepChar: (f.concat_sep_char || ''),
          };
        });
        // Rebuild the forward chain from stored group numbers: within each group,
        // link every field to the next one in field order (A→B→C).
        const groups = {};
        rows.forEach((r) => { const g = r.concat || 0; if (g) (groups[g] = groups[g] || []).push(r); });
        Object.values(groups).forEach((members) => {
          for (let i = 0; i < members.length - 1; i++) members[i]._cnext = members[i + 1]._uid;
        });
        return rows;
      },
      // Fields row f can concatenate into: the fields AFTER it (a rear column).
      concatTargets(f) {
        const idx = this.schemaFields.indexOf(f);
        return this.schemaFields.filter((g, gi) => gi > idx && (g.label || '').trim());
      },
      // Label of the field that concatenates INTO f (f is someone's next). "連結元".
      concatSourceLabel(f) {
        const src = this.schemaFields.find((g) => g._cnext === f._uid);
        return src ? ((src.label || '').trim() || T('(no name)')) : '';
      },
      // Resolve a field's own separator (used before its _cnext target).
      rowSep(f) {
        switch (f._csep) {
          case 'none': return '';
          case 'fullspace': return '　';
          case 'custom': return f._csepChar || '';
          default: return ' ';
        }
      },
      serializeSchemaFields() {
        const rows = this.schemaFields.filter((f) => (f.label || '').trim());
        // Resolve concat chains (_cnext) into group numbers via union-find, so a
        // field and everything it chains to share one group. Numbered by earliest
        // column so the ids track column order.
        const uf = {}; rows.forEach((r) => { uf[r._uid] = r._uid; });
        const find = (u) => { while (uf[u] !== u) { u = uf[u] = uf[uf[u]]; } return u; };
        rows.forEach((r) => { if (r._cnext && uf[r._cnext] !== undefined) { const a = find(r._uid), b = find(r._cnext); if (a !== b) uf[a] = b; } });
        const byRoot = {}; rows.forEach((r) => { const root = find(r._uid); (byRoot[root] = byRoot[root] || []).push(r); });
        const groupNum = {}; let gn = 0;
        Object.values(byRoot).filter((g) => g.length >= 2)
          .sort((a, b) => Math.min(...a.map((x) => rows.indexOf(x))) - Math.min(...b.map((x) => rows.indexOf(x))))
          .forEach((g) => { gn++; g.forEach((x) => { groupNum[x._uid] = gn; }); });
        // Reserve every existing (non-empty) key up front, then emit it verbatim.
        // Reordering rows or adding a field must NEVER rename or reassign an
        // existing field's key: record data is stored under the field key, so a
        // changed key makes the server-side migration treat the field as removed
        // and prune its data. Only blank keys (brand-new fields) get a freshly
        // generated, collision-free key derived from the label.
        const seen = new Set();
        rows.forEach((f) => { const k = (f.key || '').trim(); if (k) seen.add(k); });
        const freshKey = (base) => {
          let key = base, n = 2;
          while (seen.has(key)) { key = base + '_' + n; n++; }
          seen.add(key);
          return key;
        };
        return rows.map((f) => {
          let options;
          if (CHOICE_TYPES.includes(f.type)) options = (f.options || '').split('\n').map((s) => s.trim()).filter(Boolean);
          else if (f.type === 'image') options = { max: f._orig ? 0 : (Number(f._max) || 1600), format: f._format || 'jpeg' };
          else if (f.type === 'image_crop') options = { ratio: f._ratio || '1:1', out: Number(f._out) || 600, format: f._format || 'jpeg' };
          else if (RULE_TYPES.includes(f.type)) {
            const rule = {};
            if (f._charset && f._charset !== 'none') rule.charset = f._charset;
            if (f._charset === 'custom' && f._pattern) rule.pattern = f._pattern;
            if (Number(f._rmin) > 0) rule.min = Number(f._rmin);
            if (Number(f._rmax) > 0) rule.max = Number(f._rmax);
            options = Object.keys(rule).length ? rule : undefined;
          }
          if (f._kdbx) options = { ...(options || {}), kdbx: f._kdbx }; // where the KeePass file is (kp_uuid): kept when the fields are edited
          const existing = (f.key || '').trim();
          return {
            key: existing || freshKey(slug(f.label)),
            label: f.label.trim(), type: f.type, options,
            required: !!f.required, secret: !!f.secret, is_title: !!f.is_title, list_show: f.list_show !== false, table_show: f.table_show !== false, card_show: f.card_show !== false, concat: groupNum[f._uid] || 0,
            concat_sep: f._csep || 'space', concat_sep_char: f._csepChar || undefined, placeholder: f.placeholder || undefined,
          };
        });
      },
      openSchemaEditor() {
        this.schemaMode = 'collection';
        this.schemaFields = this.fieldsToSchemaRows(this.current.fields);
        this.schemaSep = this.current.key_sep || 'space';
        this.schemaSepChar = this.current.key_sep_char || '';
        this.modal = { type: 'schema' };
      },
      addSchemaField() { this.schemaFields.push({ key: '', label: '', type: 'text', options: '', required: false, secret: false, is_title: false, list_show: true, table_show: true, card_show: true, concat: 0, placeholder: '', _orig: false, _max: 1600, _ratio: '1:1', _out: 600, _format: 'jpeg', _charset: 'none', _pattern: '', _rmin: '', _rmax: '', _uid: this.uidCounter++, _cnext: 0, _csep: 'space', _csepChar: '' }); },
      removeSchemaField(i) { this.schemaFields.splice(i, 1); },
      moveField(i, d) { const j = i + d; if (j < 0 || j >= this.schemaFields.length) return; const a = this.schemaFields; [a[i], a[j]] = [a[j], a[i]]; },
      onFieldDragStart(i, e) {
        // Commit and drop focus from any field being edited BEFORE the reorder.
        // Dragging while an input is focused (e.g. right after renaming a field)
        // lets the browser's blur/move reset that input as the DOM node is
        // relocated, silently mangling the row — and on save, the mismatched
        // field is treated as removed and its record data is pruned. Blurring
        // flushes the pending value and detaches focus so the move is clean.
        try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (_) { /* ignore */ }
        this.dragIndex = i;
        try {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(i));
          const row = e.target.closest && e.target.closest('.schema-row');
          if (row) e.dataTransfer.setDragImage(row, 12, 12);
        } catch (_) { /* ignore */ }
      },
      onFieldDragOver(i) { if (this.dragIndex !== null) this.dragOverIndex = i; },
      onFieldDragLeave(i) { if (this.dragOverIndex === i) this.dragOverIndex = null; },
      onFieldDrop(i) { this.moveFieldTo(this.dragIndex, i); this.dragIndex = null; this.dragOverIndex = null; this.stopAutoScroll(); },
      onFieldDragEnd() { this.dragIndex = null; this.dragOverIndex = null; this.stopAutoScroll(); },
      // Keep the field list scrolling while a row is dragged near the top/bottom
      // edge of the modal body (native HTML5 drag does not auto-scroll).
      onSchemaAutoScroll(e) {
        if (this.dragIndex === null) return;
        const el = e.currentTarget;
        const r = el.getBoundingClientRect();
        const edge = 56;             // px hot-zone at each edge
        const maxStep = 16;          // px per tick at the very edge
        const y = e.clientY;
        let dir = 0;
        if (y < r.top + edge) {
          dir = -Math.ceil(((r.top + edge - y) / edge) * maxStep);
        } else if (y > r.bottom - edge) {
          dir = Math.ceil(((y - (r.bottom - edge)) / edge) * maxStep);
        }
        this.autoScroll.dir = dir;
        this.autoScroll.el = el;
        if (dir !== 0 && !this.autoScroll.timer) {
          this.autoScroll.timer = setInterval(() => {
            const s = this.autoScroll;
            if (!s.el || !s.dir) return;
            s.el.scrollTop += s.dir;
          }, 16);
        }
      },
      stopAutoScroll() {
        if (this.autoScroll.timer) { clearInterval(this.autoScroll.timer); }
        this.autoScroll.timer = null;
        this.autoScroll.dir = 0;
        this.autoScroll.el = null;
      },
      /**
       * The ▲ and ▼ of a row on a phone, where nothing can be dragged with ease: one place up or down.
       * The list is scrolled by as much as the row moved, so that the button stays under the finger.
       */
      stepRow(what, i, by, e) {
        const btn = e.currentTarget; const top = btn.getBoundingClientRect().top;
        try { if (document.activeElement && document.activeElement !== btn) document.activeElement.blur(); } catch (_) { /* ignore */ }
        if (what === 'field') this.moveFieldTo(i, i + by);
        else { this.reorder.from = i; this.rDrop(i + by); }
        this.$nextTick(() => {
          let box = btn.parentElement;
          while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
          if (box) box.scrollTop += btn.getBoundingClientRect().top - top;
        });
      },
      moveFieldTo(from, to) {
        if (from === null || to === null || from === to) return;
        const a = this.schemaFields;
        const [it] = a.splice(from, 1);
        a.splice(to, 0, it);
        // Concat chains only point forward (to a later field); drop any link that
        // now points to an earlier-or-same position after the move.
        a.forEach((f, i) => { if (f._cnext) { const ti = a.findIndex((g) => g._uid === f._cnext); if (ti <= i) f._cnext = 0; } });
      },
      // ---- sidebar collection hover: description popup ----
      showCollTip(c, e) {
        const desc = ((c && c.description) || '').trim();
        if (!desc) { this.hideCollTip(); return; }
        // Beside the pointer, not beside the item: a tip put at the item's edge ended up under the
        // pointer (and over the records' text) when the pointer was near that edge (the owner, 2026-12-17).
        // With the keyboard there is no pointer: it goes beside the item as it did.
        const el = e && e.currentTarget;
        const r = (el && el.getBoundingClientRect) ? el.getBoundingClientRect() : { right: 0, top: 0 };
        const mouse = e && typeof e.clientX === 'number' && e.type !== 'focus';
        this.collTip = { show: true, name: (c.name || ''), desc, x: Math.round(r.right + 8), y: Math.max(8, Math.min(Math.round(r.top), (window.innerHeight || 800) - 140)), mouse: !!mouse };
        if (mouse) this.placeCollTip(e.clientX, e.clientY);
      },
      moveCollTip(e) { if (this.collTip.show && this.collTip.mouse) this.placeCollTip(e.clientX, e.clientY); },
      /** 16px right of and 22px below the pointer, as a browser's own tip sits; at the right or the
       *  bottom edge of the window it goes to the left of / above the pointer instead. */
      placeCollTip(px, py) {
        const el = document.querySelector('#regibase-root .coll-tip');
        const w = el ? el.offsetWidth : 300, h = el ? el.offsetHeight : 80;
        const at = this.tipSpot(px, py, w, h);
        this.collTip.x = at.x; this.collTip.y = at.y;
        if (!el) this.$nextTick(() => { if (this.collTip.show) this.placeCollTip(px, py); });
      },
      /**
       * Where a hint of w x h goes for a pointer at (px, py): just right of the hand pointer, level
       * with it, as a browser's own sits but clear of it. The hand, measured on the owner's screen
       * (2026-12-17), reaches about 10px left of the fingertip (the point), 22px right and 37px
       * below; 8px are left over. With no room on the right it goes below the hand instead, and
       * above the pointer when it would run off the bottom of the window.
       */
      tipSpot(px, py, w, h) {
        const W = window.innerWidth || 1200, Hh = window.innerHeight || 800;
        let x = px + 30, y = py + 8;
        if (x + w > W - 8) { x = Math.max(8, Math.min(px - 8, W - 8 - w)); y = py + 44; }
        if (y + h > Hh - 8) y = Math.max(8, py - 14 - h);
        return { x: Math.round(x), y: Math.round(y) };
      },
      // ---- the hints of the title attributes, shown by the app (the owner, 2026-12-17) ----
      // The browser shows a title at the pointer, and the hand pointer lay over its first letters
      // ("テーブル型" read "ーブル型"). While the pointer is on an element with a title, the title is
      // taken off it (and put back when the pointer leaves) and shown by the app after a short
      // wait, below the pointer. The element keeps its name for a screen reader as aria-label.
      tipInstall() {
        const root = document.getElementById('regibase-root');
        if (!root || root.__rbTip) return;
        root.__rbTip = true;
        const pos = (e) => { this._tipX = e.clientX; this._tipY = e.clientY; };
        root.addEventListener('mouseover', (e) => { pos(e); this.tipOver(e); });
        root.addEventListener('mousemove', (e) => { pos(e); if (this.tip.show) this.tipMove(); });
        root.addEventListener('mouseout', (e) => { if (!this._tipEl || (e.relatedTarget && this._tipEl.contains(e.relatedTarget))) return; this.tipEnd(); });
        root.addEventListener('mousedown', () => this.tipEnd(), true);
        document.addEventListener('scroll', () => this.tipEnd(), true);
        document.addEventListener('keydown', () => this.tipEnd(), true);
        window.addEventListener('blur', () => this.tipEnd());
      },
      tipOver(e) {
        const el = e.target && e.target.closest ? e.target.closest('[title]') : null;
        if (!el || el === this._tipEl) return;
        this.tipEnd();
        const text = (el.getAttribute('title') || '').trim();
        if (!text || !el.closest('#regibase-root')) return;
        // an element whose only name is its title keeps it as a name
        if (!el.hasAttribute('aria-label') && !(el.textContent || '').trim()) el.setAttribute('aria-label', text);
        this._tipEl = el; this._tipText = el.getAttribute('title');
        el.removeAttribute('title');
        clearTimeout(this._tipTimer);
        this._tipTimer = setTimeout(() => {
          if (this._tipEl !== el) return;
          this.tip.text = text; this.tip.show = true;
          this.tipMove();
          this.$nextTick(() => this.tipMove());
        }, 450);
      },
      tipMove() {
        const el = document.querySelector('#regibase-root .rb-tip');
        const at = this.tipSpot(this._tipX || 0, this._tipY || 0, el ? el.offsetWidth : 240, el ? el.offsetHeight : 28);
        this.tip.x = at.x; this.tip.y = at.y;
      },
      /** The hint goes and the element gets its title back (unless the page has set one meanwhile). */
      tipEnd() {
        clearTimeout(this._tipTimer);
        const el = this._tipEl;
        this._tipEl = null;
        if (this.tip.show) this.tip.show = false;
        if (el && !el.hasAttribute('title') && this._tipText != null) el.setAttribute('title', this._tipText);
      },
      hideCollTip() { this.collTip.show = false; },
      // ---- sidebar collection drag & drop reordering (own collections only) ----
      cDragStart(i, e) {
        const c = this.collections[i];
        if (!c) { if (e) e.preventDefault(); return; }
        this.hideCollTip();
        this.collDrag.from = i;
        try {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(c.id));
        } catch (_) { /* ignore */ }
      },
      cDragOver(i) {
        if (this.collDrag.from === null) return;
        this.collDrag.overCat = null;
        this.collDrag.over = this.collections[i] ? i : null;
      },
      cDragLeave(i) { if (this.collDrag.over === i) this.collDrag.over = null; },
      cDrop(i) {
        const from = this.collDrag.from;
        this.collDrag.from = null; this.collDrag.over = null; this.collDrag.overCat = null;
        if (from === null || i === null || from === i) return;
        const target = this.collections[i], moved = this.collections[from];
        if (!target || !moved) return;
        // dropped among another category's collections: it joins that category
        const cat = this.catMap[target.id] || '';
        if ((this.catMap[moved.id] || '') !== cat) this.setCategory(moved.id, cat);
        if (target.is_owner === false || moved.is_owner === false) return; // the order is the owner's: only their own move
        const a = this.collections;
        const [it] = a.splice(from, 1);
        a.splice(i, 0, it);
        this.saveCollOrder();
      },
      cDragEnd() { this.collDrag.from = null; this.collDrag.over = null; this.collDrag.overCat = null; },
      async saveCollOrder() {
        const ids = this.collections.filter((c) => c.is_owner !== false).map((c) => c.id);
        try {
          await api('collection-order', { method: 'PUT', body: JSON.stringify({ ids }) });
        } catch (e) {
          this.showToast(T('Could not save the order'));
          this.loadCollections();
        }
      },
      // ---- record reorder (registration order) ----
      openReorder() {
        if (!this.canEdit || this.records.length < 2) return;
        const fields = this.reorderFields;
        this.reorder = {
          list: this.records.map((r) => ({ id: r.id, title: r.title, data: r.data || {} })),
          keys: [{ field: fields.length ? fields[0].key : '', dir: 'asc' }],
          from: null, over: null, busy: false,
        };
        this.modal = { type: 'reorder' };
      },
      addReorderKey() {
        if (this.reorder.keys.length < 5) this.reorder.keys.push({ field: '', dir: 'asc' });
      },
      removeReorderKey(i) {
        this.reorder.keys.splice(i, 1);
        if (!this.reorder.keys.length) this.reorder.keys.push({ field: '', dir: 'asc' });
      },
      fieldLabel(key) {
        const f = (this.current && this.current.fields || []).find((x) => x.key === key);
        return f ? f.label : key;
      },
      reorderTitle(r) {
        const t = (r.title == null ? '' : String(r.title)).trim();
        if (t !== '' && !t.startsWith('rbenc1:')) return t;
        // fall back to the first readable non-secret field value
        for (const f of this.reorderFields) {
          const v = r.data ? r.data[f.key] : '';
          if (v != null && String(v).trim() !== '') return String(v);
        }
        return T('(untitled)');
      },
      // Secondary line: the values of the selected sort fields, so choosing a
      // column immediately shows that column's content on every row.
      reorderRowSummary(r) {
        const keys = this.reorder.keys.filter((k) => k.field);
        const parts = [];
        for (const k of keys) {
          const v = r.data ? r.data[k.field] : '';
          const sv = (v == null ? '' : String(v)).trim();
          parts.push(this.fieldLabel(k.field) + ': ' + (sv || '—'));
        }
        return parts.join('  ·  ');
      },
      _cmpVals(a, b) {
        a = (a == null ? '' : String(a)).trim();
        b = (b == null ? '' : String(b)).trim();
        if (a === '' && b === '') return 0;
        if (a === '') return 1;   // empties sink to the bottom
        if (b === '') return -1;
        // A real number has at most one decimal point (after stripping thousands
        // separators). Strings like IP addresses "10.0.0.1" must NOT be treated as
        // numbers — parseFloat() would stop at the 2nd dot and read every
        // "10.0.0.x" as 10, collapsing them to equal so they never sort. Those
        // fall through to the numeric-aware locale compare below, which orders
        // each dotted segment correctly (10.0.0.2 before 10.0.0.10).
        const isNum = (s) => { const t = s.replace(/,/g, ''); return /^-?\d+(\.\d+)?$/.test(t) && isFinite(parseFloat(t)); };
        if (isNum(a) && isNum(b)) return parseFloat(a.replace(/,/g, '')) - parseFloat(b.replace(/,/g, ''));
        return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
      },
      applyReorderSort() {
        const keys = this.reorder.keys.filter((k) => k.field);
        if (!keys.length) return;
        this.reorder.list.sort((x, y) => {
          for (const k of keys) {
            const c = this._cmpVals(x.data ? x.data[k.field] : '', y.data ? y.data[k.field] : '');
            if (c !== 0) return k.dir === 'desc' ? -c : c;
          }
          return 0;
        });
      },
      rDragStart(i, e) {
        this.reorder.from = i;
        try {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(i));
          const row = e.target.closest && e.target.closest('.reorder-row');
          if (row) e.dataTransfer.setDragImage(row, 12, 12);
        } catch (_) { /* ignore */ }
      },
      rDragOver(i) { if (this.reorder.from !== null) this.reorder.over = i; },
      rDragLeave(i) { if (this.reorder.over === i) this.reorder.over = null; },
      rDrop(i) {
        const from = this.reorder.from;
        if (from !== null && i !== null && from !== i) {
          const a = this.reorder.list;
          const [it] = a.splice(from, 1);
          a.splice(i, 0, it);
        }
        this.reorder.from = null; this.reorder.over = null;
      },
      rDragEnd() { this.reorder.from = null; this.reorder.over = null; },
      async saveReorder() {
        if (this.reorder.busy) return;
        this.reorder.busy = true;
        try {
          const ids = this.reorder.list.map((r) => r.id);
          await api('collections/' + this.current.id + '/record-order', { method: 'PUT', body: JSON.stringify({ ids }) });
          // Show the result: registration order, oldest (position 1) first.
          if (this.normSort(this.current.record_sort) !== 'created_asc') {
            if (this.canSettings) {
              try {
                const c = await api('collections/' + this.current.id, { method: 'PATCH', body: JSON.stringify({ record_sort: 'created_asc' }) });
                this.current.record_sort = c.record_sort;
                const inList = this.collections.find((x) => x.id === this.current.id);
                if (inList) inList.record_sort = c.record_sort;
              } catch (e) { this.current.record_sort = 'created_asc'; }
            } else {
              this.current.record_sort = 'created_asc';
            }
          }
          this.modal = null;
          await this.loadRecords();
          this.showToast(T('Order updated'));
        } catch (e) {
          alert(T('Could not save the new order'));
        } finally {
          this.reorder.busy = false;
        }
      },
      // Multiple fields may be titles; their values are joined (in field order)
      // to form the record title — e.g. tick "First name" + "Last name".
      setTitleField(i) { this.schemaFields[i].is_title = !this.schemaFields[i].is_title; },
      async saveSchema() {
        // Field names are required — do not silently drop unnamed fields.
        if (this.schemaFields.some((f) => !(f.label || '').trim())) { alert(T('Every field needs a name.')); return; }
        // A minimum longer than the maximum left the field impossible to fill (review J14).
        const mm = this.schemaFields.find((f) => Number(f._rmin) > 0 && Number(f._rmax) > 0 && Number(f._rmin) > Number(f._rmax));
        if (mm) { alert(T('The minimum length is larger than the maximum for {label}.', { label: mm.label || '' })); return; }
        const bad = this.schemaFields.find((f) => f._charset === 'custom' && checkPattern(f._pattern));
        if (bad) { alert(T('This pattern cannot be used:') + ' ' + (bad.label || '') + ' — ' + checkPattern(bad._pattern)); return; }
        const newFields = this.serializeSchemaFields();
        if (!newFields.length) { alert(T('Keep at least one field')); return; }
        if (!newFields.some((f) => f.is_title)) newFields[0].is_title = true;
        // Guard existing data against incompatible field edits. Records are stored
        // as JSON keyed by field key and are NOT touched by a schema change, so a
        // type/secret change can silently break display, lose data on next edit,
        // orphan attachment files, or expose ciphertext. We diff old vs new fields,
        // migrate every record's data accordingly, and confirm once before saving.
        const ATT = ['image', 'image_crop', 'file'];
        const oldByKey = {}; (this.current.fields || []).forEach((f) => { oldByKey[f.key] = f; });
        const newKeys = new Set(newFields.map((f) => f.key));
        const selOpt = {}; newFields.forEach((f) => { if (CHOICE_TYPES.includes(f.type)) selOpt[f.key] = (f.options || []).slice(); });
        const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v));
        const isMonth = (v) => /^\d{4}-\d{2}$/.test(String(v));
        const isDT = (v) => /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(String(v));
        const isNum = (v) => { const t = String(v).replace(/,/g, ''); return /^-?\d+(\.\d+)?$/.test(t) && isFinite(parseFloat(t)); };
        let records;
        try { records = await api('collections/' + this.current.id + '/records'); }
        catch (e) { alert(T('Failed') + ': ' + (e.message || e)); return; }
        const counts = { decrypt: 0, encrypt: 0, attCleared: 0, toAtt: 0, dateCleared: 0, numCleared: 0, pruned: 0, selectAdded: 0 };
        const selectExtra = {};
        let needUnlock = false;
        const changed = [];
        for (const r of records) {
          const data = { ...r.data }; let dirty = false;
          // 1) data left over from removed fields (attachments are trashed server-side
          //    when we PUT the record below, while the OLD schema is still in effect)
          for (const k of Object.keys(data)) {
            if (!newKeys.has(k)) { if (data[k] != null && data[k] !== '') counts.pruned++; delete data[k]; dirty = true; }
          }
          // 2) per-field changes for keys that already existed
          for (const nf of newFields) {
            const of = oldByKey[nf.key]; if (!of) continue;
            let v = data[nf.key]; if (v == null || v === '') continue;
            // secret turned OFF: decrypt so the value is not shown/saved as ciphertext
            if (of.secret && !nf.secret && rbcrypto.isEnc(v)) {
              const ck = await this.keyFor(this.current);
              if (!ck) { needUnlock = true; continue; }
              data[nf.key] = await rbcrypto.decrypt(ck, v); dirty = true; counts.decrypt++; v = data[nf.key];
            } else if (!of.secret && nf.secret && !rbcrypto.isEnc(v) && await this.keyFor(this.current)) {
              // secret turned ON: encrypt the existing plain-text value
              data[nf.key] = await rbcrypto.encrypt(await this.keyFor(this.current), String(v)); dirty = true; counts.encrypt++; continue;
            }
            // type change: keep compatible values, clean up the rest
            if (of.type !== nf.type) {
              const from = of.type, to = nf.type;
              // A field that stays secret: what the value says is looked at, not its ciphertext, which
              // is no date and no number and was cleared for it. One that cannot be opened stays.
              let sealKey = null;
              if (rbcrypto.isEnc(v) && !ATT.includes(from) && !ATT.includes(to)) {
                sealKey = await this.keyFor(this.current);
                try { v = sealKey ? await rbcrypto.decrypt(sealKey, v) : null; } catch (e) { v = null; }
                if (v === null) continue;
              }
              if (ATT.includes(from) && !ATT.includes(to)) { delete data[nf.key]; dirty = true; counts.attCleared++; }
              else if (!ATT.includes(from) && ATT.includes(to)) { delete data[nf.key]; dirty = true; counts.toAtt++; }
              else if (to === 'date') { if (isDate(v)) { /* ok */ } else if (isDT(v)) { data[nf.key] = String(v).slice(0, 10); dirty = true; } else { delete data[nf.key]; dirty = true; counts.dateCleared++; } }
              else if (to === 'month') { if (isMonth(v)) { /* ok */ } else if (isDate(v) || isDT(v)) { data[nf.key] = String(v).slice(0, 7); dirty = true; } else { delete data[nf.key]; dirty = true; counts.dateCleared++; } }
              else if (to === 'datetime' || to === 'datetime_sec') {
                // a date gets 00:00, a year/month its first day; with seconds or without, as the new type says
                let d = null; const t = String(v);
                if (isDT(t)) d = t.slice(0, 10) + ' ' + t.slice(11, 16) + (t.length >= 19 ? t.slice(16, 19) : ':00');
                else if (isDate(t)) d = t + ' 00:00:00';
                else if (isMonth(t)) d = t + '-01 00:00:00';
                if (d === null) { delete data[nf.key]; dirty = true; counts.dateCleared++; }
                else { d = to === 'datetime' ? d.slice(0, 16) : d; if (d !== t) { data[nf.key] = d; dirty = true; } }
              }
              else if (to === 'number') { if (!isNum(v)) { delete data[nf.key]; dirty = true; counts.numCleared++; } }
              else if (CHOICE_TYPES.includes(to)) { const opts = selOpt[nf.key] || []; const parts = (to === 'checkbox') ? String(v).split(', ').map((s) => s.trim()).filter(Boolean) : [v]; for (const p of parts) { if (!sealKey && !opts.includes(p)) (selectExtra[nf.key] = selectExtra[nf.key] || new Set()).add(p); } }
              if (sealKey && data[nf.key] != null && !rbcrypto.isEnc(data[nf.key])) data[nf.key] = await rbcrypto.encrypt(sealKey, data[nf.key]);
            }
          }
          if (dirty) changed.push({ id: r.id, data, was: r.data, base: r.updated_at || '' });
        }
        if (needUnlock) { alert(T('Turning off Secret requires unlocking encryption first. Unlock it in Settings and try again.')); return; }
        // keep out-of-range values by adding them to the choices — never silently drop (an encrypted
        // one is kept as it is: the choices are not encrypted)
        for (const nf of newFields) { if (CHOICE_TYPES.includes(nf.type) && selectExtra[nf.key]) { const add = [...selectExtra[nf.key]]; nf.options = [...(nf.options || []), ...add]; counts.selectAdded += add.length; } }
        // Split effects into data-destroying vs. safe. Anything that deletes a file
        // or clears/removes a value is DESTRUCTIVE and must pass a stricter, gated
        // confirmation (a checkbox the user has to tick) rather than a one-click OK.
        const destructive = [], safe = [];
        if (counts.attCleared) destructive.push(TN('Delete {n} attached file(s) (field is no longer an attachment type)', counts.attCleared, 'Delete {n} attached file (field is no longer an attachment type)', 'Delete {n} attached files (field is no longer an attachment type)'));
        if (counts.toAtt) destructive.push(TN('Clear {n} value(s) that are not compatible with an attachment field', counts.toAtt, 'Clear {n} value that is not compatible with an attachment field', 'Clear {n} values that are not compatible with an attachment field'));
        if (counts.dateCleared) destructive.push(TN('Clear {n} value(s) that are not valid dates', counts.dateCleared, 'Clear {n} value that is not a valid date', 'Clear {n} values that are not valid dates'));
        if (counts.numCleared) destructive.push(TN('Clear {n} value(s) that are not numbers', counts.numCleared, 'Clear {n} value that is not a number', 'Clear {n} values that are not numbers'));
        if (counts.pruned) destructive.push(TN('Remove leftover data of {n} value(s) from deleted fields', counts.pruned, 'Remove leftover data of {n} value from deleted fields', 'Remove leftover data of {n} values from deleted fields'));
        if (counts.decrypt) safe.push(TN('Decrypt {n} value(s) back to plain text (Secret turned off)', counts.decrypt, 'Decrypt {n} value back to plain text (Secret turned off)', 'Decrypt {n} values back to plain text (Secret turned off)'));
        if (counts.encrypt) safe.push(TN('Encrypt {n} value(s) (Secret turned on)', counts.encrypt, 'Encrypt {n} value (Secret turned on)', 'Encrypt {n} values (Secret turned on)'));
        if (counts.selectAdded) safe.push(TN('Add {n} existing value(s) to the choices so nothing is lost', counts.selectAdded, 'Add {n} existing value to the choices so nothing is lost', 'Add {n} existing values to the choices so nothing is lost'));
        if (destructive.length) {
          // deletion involved → open the strict, checkbox-gated confirmation modal
          this.schemaPlan = { destructive, safe, fields: newFields, changed };
          this.schemaAck = false;
          this.modal = { type: 'schemaMigrate' };
          return;
        }
        if (safe.length && !confirm(T('This field change affects existing data:') + '\n\n- ' + safe.join('\n- ') + '\n\n' + T('Continue?'))) return;
        await this.commitSchema(newFields, changed);
      },
      // Apply the staged record migrations, then save the new field schema. Record
      // updates go FIRST, while the OLD schema is still active, so the server trashes
      // attachment files that are being removed or retyped.
      async commitSchema(newFields, changed) {
        // One undo group so the whole schema save (record migrations + field change)
        // reverts as a single Undo step.
        const grp = this.newGrp('schema', this.current.id);
        // Fields being removed or changing type: their values are taken out below, so the
        // server must not hold them as required meanwhile.
        const typeNow = new Map(newFields.map((f) => [f.key, f.type]));
        const released = (this.current.fields || []).filter((f) => f.required && typeNow.get(f.key) !== f.type).map((f) => f.key);
        const cid = this.current.id; const _key = this.keyIdFor(this.current); const done = [];
        const wasOpen = new Set((this.current.fields || []).filter((f) => !f.secret).map((f) => f.key));
        const madeSecret = newFields.some((f) => f.secret && wasOpen.has(f.key));
        const put = (id, data, base) => api('records/' + id, { method: 'PUT', body: JSON.stringify({ data, _key, _base: base, _undoGroup: grp, _released: released }) });
        // the fields stay as they are, so what was already written goes back to what it was
        const back = async () => { for (const [cr, base] of done) { try { await put(cr.id, cr.was, base); } catch (e2) { /* it is in the snapshots */ } } };
        const failed = async (e) => { alert(T('Failed') + ': ' + (e.message || e)); await this.loadRecords(); return false; };
        try {
          // somebody saved one of them since they were read: found out before any is written
          if (changed.length) {
            const now = new Map((await api('collections/' + cid + '/records')).map((r) => [r.id, r.updated_at || '']));
            if (changed.some((cr) => now.has(cr.id) && now.get(cr.id) !== cr.base)) throw new Error(T('Somebody else saved this record after you opened it.'));
          }
          for (const cr of changed) { const r = await put(cr.id, cr.data, cr.base); done.push([cr, r.updated_at || '']); }
        } catch (e) { await back(); return failed(e); }
        let c;
        try { c = await api('collections/' + cid + '/fields', { method: 'PUT', body: JSON.stringify({ fields: newFields, _undoGroup: grp }) }); } catch (e) {
          // The records are already made for the new fields. They go back too, unless only the
          // answer was lost and the fields are the new ones.
          const sig = (fs) => JSON.stringify((fs || []).map((f) => [f.key, f.type, !!f.secret]));
          let now = null; try { now = await api('collections/' + cid); } catch (e2) { /* no connection: they are in the snapshots */ }
          if (now && sig(now.fields) === sig(this.current.fields)) await back();
          if (now) this.current = now;
          return failed(e);
        }
        this.current = c; this.modal = null; this.schemaPlan = null; this.schemaAck = false;
        // what the field held before is in the versions and the history as plain text
        if (madeSecret) { try { await this.sealCollection(c, false); } catch (e) { alert(T('Failed') + ': ' + (e.message || e)); } }
        await this.loadRecords(); this.showToast(T('Fields updated'));
        return true;
      },
      async confirmSchemaMigrate() {
        if (!this.schemaPlan || !this.schemaAck || this.busy) return;
        this.busy = true;
        try { await this.commitSchema(this.schemaPlan.fields, this.schemaPlan.changed); }
        finally { this.busy = false; }
      },
      // Cancel returns to the field editor (keeping the user's unsaved edits intact).
      cancelSchemaMigrate() { this.schemaPlan = null; this.schemaAck = false; this.modal = { type: 'schema' }; },
      openNewRecord() {
        if (!this.canEdit) return;
        this.form = {}; this.reveal = {}; this.editingRecordId = null; this.editingOrig = null;
        this.current.fields.forEach((f) => (this.form[f.key] = f.type === 'checkbox' ? [] : ''));
        this.formBaseline = JSON.stringify(this.form);
        this.modal = { type: 'record' };
      },
      openRecord(rec) { this.reveal = {}; this.openDecrypted = {}; this.preloadFileMetas(this.current.fields, rec.data); this.modal = { type: 'detail', rec }; this.decryptSecretsOf(rec); },
      // ---- ノート形式表示の操作 ----
      // 右の内容ペインにレコードを表示。openRecord と同じく reveal/添付/秘密の復号を
      // 用意する（モーダルは開かない）。
      selNoteRec(rec) {
        this.reveal = {}; this.openDecrypted = {};
        this.note.id = rec.id;
        this.preloadFileMetas(this.current.fields, rec.data);
        this.decryptSecretsOf(rec);
      },
      /** Back to the titles (a phone shows one pane at a time); nothing decrypted is left behind. */
      noteBack() { this.reveal = {}; this.openDecrypted = {}; this.note.id = null; },
      async editRecord(rec) {
        if (!this.canEdit) return;
        this.form = {}; this.reveal = {}; this.editingRecordId = rec.id; this.editingOrig = rec.data; this.editBroken = {};
        this.editingBase = rec.updated_at || '';   // when it was opened: another save since then is not overwritten unasked (review J18)
        this.editingCollectionId = this.current ? this.current.id : null;
        this.editingKey = this.recordsKey || '';
        const form = this.form;
        for (const f of this.current.fields) {
          // masked secrets in a shared collection: leave the field blank & read-only,
          // the original ciphertext is preserved on save (see saveRecord)
          if (f.secret && this.secretsMasked) { this.form[f.key] = ''; continue; }
          if (f.type === 'checkbox') { this.form[f.key] = this.cbSplit(rec.data[f.key], f); continue; }
          if (f.secret) {
            // A secret that could not be read (another key, a key change that stopped
            // half way) is not put in the form: saving put the words "(decryption
            // failed)" in its place, encrypted, and the real value was gone (review J4).
            // The field is left empty; left empty, the original is kept as it is.
            const plain = await this.secretPlain(rec.data[f.key]);
            if (this.form !== form) return;   // another record has been opened meanwhile
            if (plain === T('(decryption failed)')) { this.editBroken[f.key] = true; this.form[f.key] = ''; continue; }
            this.form[f.key] = plain;
            continue;
          }
          this.form[f.key] = rec.data[f.key] ?? '';
        }
        this.preloadFileMetas(this.current.fields, rec.data);
        this.formBaseline = JSON.stringify(this.form);
        this.modal = { type: 'record' };
      },
      // A record form closed with ✕, Cancel or Back threw away what was typed without a
      // word (review J7): the baseline taken when it opened is compared first.
      mayDiscardRecord() {
        if (!this.formBaseline || JSON.stringify(this.form) === this.formBaseline) return true;
        return window.confirm(T('Discard unsaved changes?'));
      },
      closeRecordForm() { if (this.mayDiscardRecord()) this.modal = null; },
      async saveRecord() {
        // One save at a time: pressing Save (or Enter) twice made the same record twice (review J3).
        if (this.recordSaving) return;
        // The record being edited must belong to the collection on screen (review J5).
        if (this.editingRecordId && this.editingCollectionId != null && this.current && this.editingCollectionId !== this.current.id) {
          this.modal = null; return;
        }
        this.recordSaving = true;
        // A save the server refused used to say nothing: the form stayed open, and nobody
        // could tell whether it had been saved (review J12).
        try { await this.saveRecordNow(); } catch (e) { alert(T('Failed to save') + ': ' + (e.message || e)); } finally { this.recordSaving = false; }
      },
      async saveRecordNow() {
        // Only the fields changed in this edit are checked. A value that broke a rule made
        // stricter later, or that came in by an import, kept every other field of the record
        // from being saved (review J15). A new record is checked in full.
        const base = (this.editingRecordId && this.formBaseline) ? JSON.parse(this.formBaseline) : null;
        const changed = {};
        for (const f of this.current.fields) changed[f.key] = !base || JSON.stringify(base[f.key] ?? '') !== JSON.stringify(this.form[f.key] ?? '');
        // A phone number typed with a Japanese input method comes as full-width digits and
        // dashes (－ ー ‐ −); they are made the plain ones before the check (review J1).
        for (const f of this.current.fields) {
          const o = this.fieldRule(f);
          if ((f.type === 'tel' || (o && o.charset === 'phone')) && typeof this.form[f.key] === 'string') {
            this.form[f.key] = this.form[f.key].normalize('NFKC').replace(/[‐‑‒–—―−ー－]/g, '-').trim();
          }
        }
        for (const f of this.current.fields) if (changed[f.key] && f.required && !String(this.form[f.key] ?? '').trim()) { alert(T('{label} is required', { label: f.label })); return; }
        for (const f of this.current.fields) { if (!changed[f.key]) continue; const err = this.validateField(f, this.form[f.key]); if (err) { alert(err); return; } }
        let data = {};
        for (const f of this.current.fields) { let v = this.form[f.key]; if (f.type === 'checkbox') v = this.cbJoin(v); if (v !== '' && v != null) data[f.key] = v; }
        // preserve masked secrets untouched (recipient can't see/change them)
        if (this.secretsMasked) {
          for (const f of this.current.fields) {
            if (!f.secret) continue;
            const orig = this.editingOrig ? this.editingOrig[f.key] : undefined;
            if (orig != null && orig !== '') data[f.key] = orig; else delete data[f.key];
          }
        }
        // A secret that could not be read keeps its original value unless a new one was typed (review J4).
        for (const k of Object.keys(this.editBroken || {})) {
          const orig = this.editingOrig ? this.editingOrig[k] : undefined;
          if ((this.form[k] ?? '') === '' && orig != null && orig !== '') data[k] = orig;
        }
        // a secret that was not touched stays the very value it is: nothing to encrypt again
        if (this.editingRecordId) for (const f of this.current.fields) {
          const orig = this.editingOrig ? this.editingOrig[f.key] : undefined;
          if (f.secret && !changed[f.key] && rbcrypto.isEnc(orig)) data[f.key] = orig;
        }
        // values kept as they are come from before the key was changed here: they would not open again
        if (this.editingRecordId && this.editingKey !== this.keyIdFor(this.current)) throw new Error(T('Please reload the page and try again.'));
        data = await this.encryptData(data);
        const _key = this.keyIdFor(this.current); const orig0 = this.editingOrig; const fields0 = this.current.fields;
        if (this.editingRecordId) {
          try {
            await api('records/' + this.editingRecordId, { method: 'PUT', body: JSON.stringify({ data, _key, _base: this.editingBase }) });
          } catch (e) {
            if (e.code !== 'conflict') throw e;
            if (!confirm(T('Somebody else saved this record after you opened it.') + '\n' + T('Save yours anyway and replace their changes? Choose Cancel to keep your form open; close it and open the record again to see their changes.'))) return;
            // Against the record as it is now: a third save made while this question was
            // open is not overwritten without a word either (review J18).
            const latest = await api('records/' + this.editingRecordId);
            await api('records/' + this.editingRecordId, { method: 'PUT', body: JSON.stringify({ data, _key, _base: (latest && latest.updated_at) || '' }) });
          }
          if (encKey) await this.sealAfter(orig0, fields0);
          this.showToast(T('Updated'));
        }
        else { await api('collections/' + this.current.id + '/records', { method: 'POST', body: JSON.stringify({ data, _key }) }); this.showToast(T('Registered')); }
        this.modal = null; await this.loadRecords(); await this.loadCollections();
      },
      async deleteRecord(rec) {
        if (!confirm(T('Delete this record?'))) return;
        await api('records/' + rec.id, { method: 'DELETE' });
        this.modal = null; await this.loadRecords(); await this.loadCollections(); this.showToast(T('Deleted'));
      },
      // ---- passwords in and out: KeePass (.kdbx) and other password managers (js/pwmanager.js) ----
      // Everything is read and made in the browser. The KeePass password, the key file and the
      // plain passwords stay here; the secret fields are encrypted with the RegiBase key before
      // they are sent, the way a record saved by hand is.
      openPwImport() {
        this.pw = { step: 1, file: null, fileName: '', ncPath: '', isKdbx: false, password: '', keyFile: null, keyFileName: '', busy: false, err: '', result: null, notes: [], groups: 0, collName: '', progress: 0, total: 0 };
        this.modal = { type: 'pwimport' };
      },
      closePwImport() { if (this.pw.busy && this.pw.step === 2) return; this.pw = { ...this.pw, password: '', file: null, keyFile: null, result: null }; this.modal = null; },
      async onPwFile(ev) {
        const f = ev.target.files && ev.target.files[0];
        this.pw.err = '';
        if (!f) return;
        if (f.size > 200 * 1024 * 1024) { this.pw.err = T('This file is too large.'); return; }
        this.pw.fileName = f.name; this.pw.ncPath = ''; this.pw.isKdbx = /\.kdbx$/i.test(f.name);
        this.pw.file = this.pw.isKdbx ? await f.arrayBuffer() : await f.text();
        this.pw.password = ''; this.pw.keyFile = null; this.pw.keyFileName = '';
      },
      async onPwKeyFile(ev) {
        const f = ev.target.files && ev.target.files[0];
        if (!f) { this.pw.keyFile = null; this.pw.keyFileName = ''; return; }
        if (f.size > 10 * 1024 * 1024) { this.pw.err = T('This file is too large.'); return; }
        this.pw.keyFile = await f.arrayBuffer(); this.pw.keyFileName = f.name;
      },
      pwError(e) {
        const m = {
          badkey: T('The master password (or key file) is not right, or the file is damaged.'),
          notkdbx: T('This is not a KeePass 2 (.kdbx) file. A KeePass 1 (.kdb) file has to be opened in KeePass 2 and saved as .kdbx first.'),
          corrupt: T('The file is damaged.'),
          unsupported: T('This file uses an option of KeePass that is not supported here.'),
          encrypted: T('This Bitwarden export is encrypted. Export it again as an unencrypted .json file.'),
          nolib: T('The part that reads KeePass files did not load. Reload the page and try again.'),
          insecure: T('This page is not on a secure connection (https), so the browser does not allow the cryptography KeePass files need.'),
        };
        return m[e && e.code] || ((e && e.message) || String(e));
      },
      async readPw() {
        if (this.pw.busy || !this.pw.file) return;
        if (!window.RBPw) { this.pw.err = this.pwError({ code: 'nolib' }); return; }
        this.pw.busy = true; this.pw.err = '';
        try {
          let res;
          if (this.pw.isKdbx) res = await window.RBPw.readKdbx(this.pw.file, this.pw.password, this.pw.keyFile);
          else {
            res = window.RBPw.fromText(this.pw.fileName, this.pw.file);
            if (!res) { this.pw.err = T('This file is not in a format RegiBase knows. For other files, use “Import from CSV / JSON file”.'); return; }
          }
          if (!res.entries.length) { this.pw.err = T('There is nothing to import in this file.'); return; }
          const notes = []; const sk = res.skipped || {};
          if (sk.attachments) notes.push(TN('{n} attachments are not imported.', sk.attachments, '{n} attachment is not imported.', '{n} attachments are not imported.', { n: sk.attachments }));
          if (sk.history) notes.push(T('The older versions kept by KeePass are not imported.'));
          if (sk.recycle) notes.push(TN('{n} entries in the recycle bin are left out.', sk.recycle, '{n} entry in the recycle bin is left out.', '{n} entries in the recycle bin are left out.', { n: sk.recycle }));
          for (const w of res.warnings || []) if (w.code === 'notLogin') notes.push(TN('{n} items are cards, identities or notes: they are brought in with their details as extra fields.', w.n, '{n} item is a card, an identity or a note: it is brought in with its details as extra fields.', '{n} items are cards, identities or notes: they are brought in with their details as extra fields.', { n: w.n }));
          const cust = new Set(); res.entries.forEach((e) => e.custom.forEach((c) => cust.add(c.name)));
          if (cust.size > 40) notes.push(T('There are more than 40 kinds of extra fields; those past the 40th are put into the notes.'));
          this.pw.result = res; this.pw.notes = notes;
          this.pw.groups = new Set(res.entries.map((e) => e.group).filter(Boolean)).size;
          this.pw.collName = (res.name || (this.pw.fileName || '').replace(/\.[^.]*$/, '') || res.label).slice(0, 120);
          this.pw.password = ''; this.pw.step = 2;
        } catch (e) { this.pw.err = this.pwError(e); }
        finally { this.pw.busy = false; }
      },
      async commitPwImport() {
        if (this.pw.busy || !this.pw.result) return;
        if (this.enc.enabled && !this.enc.unlocked) { this.pw.err = T('The master key is locked. Unlock it first, so the passwords can be encrypted.'); return; }
        const L = { title: T('Title'), group: T('Group'), url: 'URL', username: T('Username / ID'), password: T('Password'), totp: T('One-time password (TOTP)'), notes: T('Memo'), tags: T('Tags') };
        L.kpid = T('KeePass ID');
        const spec = window.RBPw.toCollection(this.pw.result.entries, L, this.pw.ncPath && this.pw.isKdbx ? { path: this.pw.ncPath } : null);
        this.pw.busy = true; this.pw.err = ''; this.pw.progress = 0; this.pw.total = spec.records.length;
        let coll = null;
        try {
          coll = await api('collections', { method: 'POST', body: JSON.stringify({ name: (this.pw.collName || '').trim() || this.pw.result.label, icon: '🔑', fields: spec.fields, folder_choice: 'suffix' }) });
          const key = await this.keyFor({ ...coll, is_owner: true });
          const secretKeys = spec.fields.filter((f) => f.secret).map((f) => f.key);
          let next = 0;
          const worker = async () => {
            while (next < spec.records.length) {
              const i = next++; const data = { ...spec.records[i] };
              if (key) for (const k of secretKeys) if (data[k]) data[k] = await rbcrypto.encrypt(key, String(data[k]));
              await api('collections/' + coll.id + '/records', { method: 'POST', body: JSON.stringify({ data, _key: this.keyIdFor({ ...coll, is_owner: true }) }) });
              this.pw.progress++;
            }
          };
          await Promise.all([worker(), worker(), worker(), worker()]);
          await this.loadCollections(); await this.selectCollection(coll.id);
          this.showToast(TN('Imported {n} entries', spec.records.length, 'Imported {n} entry', 'Imported {n} entries', { n: spec.records.length }));
          this.pw = { ...this.pw, result: null, file: null, keyFile: null, busy: false }; this.modal = null;
        } catch (e) {
          this.pw.err = T('Import failed') + ': ' + (e.message || e) + (coll ? ' — ' + TN('{n} entries were saved before it stopped, in the collection “{name}”.', this.pw.progress, '{n} entry was saved before it stopped, in the collection “{name}”.', '{n} entries were saved before it stopped, in the collection “{name}”.', { n: this.pw.progress, name: coll.name }) : '');
          this.pw.busy = false;
          if (coll) this.loadCollections();
        }
      },
      // A file chosen in the Nextcloud picker for the import (st = this.pw) or the refresh (this.pwr).
      // keep: the password and key file typed in stay (the refresh reads the remembered file again).
      async pwFromNc(st, x, keep) {
        st.err = '';
        if (x.size > 200 * 1024 * 1024) { st.err = T('This file is too large.'); return; }
        st.busy = true;
        try {
          const { buf, etag } = await davRead(x.path);
          st.etag = etag;
          st.isKdbx = /\.kdbx$/i.test(x.name);
          st.file = st.isKdbx ? buf : new TextDecoder().decode(buf);
          st.fileName = x.name; st.ncPath = x.path;
          if (!keep) { st.password = ''; st.keyFile = null; st.keyFileName = ''; }
        } catch (e) { st.err = T('The file could not be read from Nextcloud.') + (e.status ? ' (' + e.status + ')' : ''); }
        finally { st.busy = false; }
      },
      // ---- refresh a collection from its KeePass file (KeePass is the master; the file is only read) ----
      openPwRefresh(mode) {
        if (!this.current || !this.pwRefreshable) return;
        const path = this.kdbxPath; pwrRaw = null;
        this.pwr = { mode: mode === 'sync' ? 'sync' : 'refresh', step: 1, file: null, fileName: path ? path.split('/').pop() : '', ncPath: path, etag: '', isKdbx: !path || /\.kdbx$/i.test(path), password: '', keyFile: null, keyFileName: '', busy: false, err: '', plan: null, notes: [], delGone: false, delKp: false, delRb: false, winners: {}, progress: 0, total: 0, recs: null };
        this.modal = { type: 'pwrefresh' };
      },
      closePwRefresh() { if (this.pwr.busy && this.pwr.step === 2) return; pwrRaw = null; this.pwr = { ...this.pwr, password: '', file: null, keyFile: null, plan: null, recs: null }; this.modal = null; },
      fmtPwsTime(ms) { if (!ms) return ''; try { return new Date(ms).toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } },
      async onPwrFile(ev) {
        const f = ev.target.files && ev.target.files[0];
        this.pwr.err = '';
        if (!f) return;
        if (f.size > 200 * 1024 * 1024) { this.pwr.err = T('This file is too large.'); return; }
        this.pwr.fileName = f.name; this.pwr.ncPath = ''; this.pwr.isKdbx = /\.kdbx$/i.test(f.name);
        this.pwr.file = this.pwr.isKdbx ? await f.arrayBuffer() : await f.text();
        this.pwr.password = ''; this.pwr.keyFile = null; this.pwr.keyFileName = '';
      },
      async onPwrKeyFile(ev) {
        const f = ev.target.files && ev.target.files[0];
        if (!f) { this.pwr.keyFile = null; this.pwr.keyFileName = ''; return; }
        if (f.size > 10 * 1024 * 1024) { this.pwr.err = T('This file is too large.'); return; }
        this.pwr.keyFile = await f.arrayBuffer(); this.pwr.keyFileName = f.name;
      },
      pwrTitle(d) { const f = (this.current.fields || []).find((x) => x.is_title) || { key: 'title' }; return (d && (d[f.key] || d.title)) || '(no title)'; },
      async readPwr() {
        const st = this.pwr;
        if (st.busy || !this.current) return;
        if (!window.RBPw) { st.err = this.pwError({ code: 'nolib' }); return; }
        if (this.enc.enabled && !this.enc.unlocked) { st.err = T('The master key is locked. Unlock it first, so the passwords can be encrypted.'); return; }
        // the remembered file is read fresh every time, so the newest version is compared
        if (st.ncPath) { const name = st.ncPath.split('/').pop(); await this.pwFromNc(st, { path: st.ncPath, name, size: 0 }, true); if (st.err) return; }
        if (!st.file) return;
        st.busy = true; st.err = '';
        try {
          let res;
          if (st.isKdbx) res = await window.RBPw.readKdbx(st.file, st.password, st.keyFile);
          else {
            res = window.RBPw.fromText(st.fileName, st.file);
            if (!res) { st.err = T('This file is not in a format RegiBase knows. For other files, use “Import from CSV / JSON file”.'); return; }
          }
          const coll = this.current; const key = await this.keyFor(coll);
          const secretKeys = (coll.fields || []).filter((f) => f.secret).map((f) => f.key);
          const recs = [];
          for (const r of await api('collections/' + coll.id + '/records')) {
            const d = { ...(r.data || {}) };
            for (const k of secretKeys) {
              if (d[k] == null || d[k] === '' || !rbcrypto.isEnc(d[k])) continue;
              if (!key) throw new Error(T('A secret field could not be read: the key for it is not available.'));
              try { d[k] = await rbcrypto.decrypt(key, d[k]); } catch (e) { throw new Error(T('A secret field could not be decrypted, so nothing was changed.')); }
            }
            recs.push({ id: r.id, data: d, updated_at: r.updated_at || '' });
          }
          const L = { kpid: T('KeePass ID'), group: T('Group'), username: T('Username / ID'), password: T('Password'), totp: T('One-time password (TOTP)'), notes: T('Memo'), tags: T('Tags'),
            source: st.ncPath && st.isKdbx ? { path: st.ncPath } : null };
          if (st.mode === 'sync') {
            if (!res.db) throw new Error(T('Only a KeePass file (.kdbx) can be synced.'));
            const raw = window.RBPw.planSync(coll.fields || [], recs, res, L);
            pwrRaw = raw;
            const plan = JSON.parse(JSON.stringify(raw));   // what the screen shows; the opened database stays in pwrRaw
            const notes = [];
            if (raw.byName) notes.push(TN('{n} records imported before were matched by group, title and user name; they get their KeePass ID now.', raw.byName, '{n} record imported before was matched by group, title and user name; it gets its KeePass ID now.', '{n} records imported before were matched by group, title and user name; they get their KeePass ID now.', { n: raw.byName }));
            if (raw.newFields.length) notes.push(T('New fields:') + ' ' + raw.newFields.join(', '));
            if (raw.conflicts.some((c) => c.first)) notes.push(T('This collection was not synced before, so a record that differs from its entry cannot be told apart as changed on one side: it is shown as changed on both sides.'));
            const winners = {}; for (const c of raw.conflicts) winners[c.id] = c.winner;
            st.plan = plan; st.notes = notes; st.recs = null; st.winners = winners; st.delKp = false; st.delRb = false; st.password = ''; st.step = 2;
            return;
          }
          const plan = window.RBPw.planRefresh(coll.fields || [], recs, res.entries, L);
          const notes = []; const sk = res.skipped || {};
          if (plan.byName) notes.push(TN('{n} records imported before were matched by group, title and user name; they get their KeePass ID now.', plan.byName, '{n} record imported before was matched by group, title and user name; it gets its KeePass ID now.', '{n} records imported before were matched by group, title and user name; they get their KeePass ID now.', { n: plan.byName }));
          if (plan.newFields.length) notes.push(T('New fields:') + ' ' + plan.newFields.join(', '));
          if (sk.attachments) notes.push(TN('{n} attachments are not imported.', sk.attachments, '{n} attachment is not imported.', '{n} attachments are not imported.', { n: sk.attachments }));
          if (sk.recycle) notes.push(TN('{n} entries in the recycle bin are left out.', sk.recycle, '{n} entry in the recycle bin is left out.', '{n} entries in the recycle bin are left out.', { n: sk.recycle }));
          st.plan = plan; st.notes = notes; st.recs = recs; st.delGone = false; st.password = ''; st.step = 2;
        } catch (e) { st.err = this.pwError(e); }
        finally { st.busy = false; }
      },
      async commitPwr() {
        const st = this.pwr; const plan = st.plan;
        if (st.busy || !plan || !this.current) return;
        if (this.enc.enabled && !this.enc.unlocked) { st.err = T('The master key is locked. Unlock it first, so the passwords can be encrypted.'); return; }
        const cid = this.current.id;
        const grp = this.newGrp('kprefresh', cid);   // the changes are undone as one step
        const gone = st.delGone ? plan.gone.map((g) => g.id) : [];
        st.busy = true; st.err = ''; st.progress = 0; st.total = plan.add.length + plan.update.length + (gone.length ? 1 : 0);
        const done = { add: 0, update: 0, del: 0 };
        try {
          if (plan.fields) this.current = await api('collections/' + cid + '/fields', { method: 'PUT', body: JSON.stringify({ fields: plan.fields, _undoGroup: grp }) });
          const coll = this.current; const key = await this.keyFor(coll);
          const secretKeys = (coll.fields || []).filter((f) => f.secret).map((f) => f.key);
          const enc = async (d) => { const o = { ...d }; if (key) for (const k of secretKeys) if (o[k] != null && o[k] !== '' && !rbcrypto.isEnc(o[k])) o[k] = await rbcrypto.encrypt(key, String(o[k])); return o; };
          const _key = this.keyIdFor(coll); const baseOf = {}; for (const r of (st.recs || [])) baseOf[r.id] = r.updated_at;
          const jobs = plan.update.map((u) => async () => { await api('records/' + u.id, { method: 'PUT', body: JSON.stringify({ data: await enc(u.data), _key, _undoGroup: grp, _base: baseOf[u.id] || '' }) }); done.update++; })
            .concat(plan.add.map((a) => async () => { await api('collections/' + cid + '/records', { method: 'POST', body: JSON.stringify({ data: await enc(a), _key }) }); done.add++; }));
          let next = 0;
          const worker = async () => { while (next < jobs.length) { const j = jobs[next++]; await j(); st.progress++; } };
          await Promise.all([worker(), worker(), worker(), worker()]);
          if (gone.length) { const r = await api('records/delete', { method: 'POST', body: JSON.stringify({ ids: gone }) }); done.del = (r && r.deleted) || 0; st.progress++; }
          await this.loadRecords();
          this.showToast(T('Refreshed from KeePass: {a} added, {u} updated, {d} deleted', { a: done.add, u: done.update, d: done.del }));
          this.pwr = { ...this.pwr, plan: null, recs: null, file: null, keyFile: null, busy: false }; this.modal = null;
        } catch (e) {
          const msg = e && e.code === 'conflict' ? T('A record was changed in RegiBase after it was compared.') : (e.message || e);
          st.err = T('The refresh stopped') + ': ' + msg + ' — ' + T('Done before it stopped: {a} added, {u} updated, {d} deleted', { a: done.add, u: done.update, d: done.del });
          st.busy = false;
          this.loadRecords();
        }
      },
      // ---- sync with the KeePass file, both ways: the file is written first (only if nobody changed it since it was read), then the records ----
      async commitPws() {
        const st = this.pwr; const raw = pwrRaw;
        if (st.busy || !raw || !this.current || st.mode !== 'sync') return;
        if (this.enc.enabled && !this.enc.unlocked) { st.err = T('The master key is locked. Unlock it first, so the passwords can be encrypted.'); return; }
        const cid = this.current.id;
        const grp = this.newGrp('kpsync', cid);   // RegiBase's changes are undone as one step
        st.busy = true; st.err = ''; st.progress = 0;
        const done = { kp: 0, add: 0, update: 0, del: 0 }; let fileWritten = false;
        pwrRaw = null;   // the opened database is changed now: a second try needs a new comparison
        try {
          const applied = window.RBPw.syncApply(raw, { winners: { ...st.winners }, deleteKp: st.delKp, deleteRb: st.delRb });
          st.total = applied.update.length + applied.add.length + (applied.del.length ? 1 : 0) + 2;
          if (raw.fields) this.current = await api('collections/' + cid + '/fields', { method: 'PUT', body: JSON.stringify({ fields: raw.fields, _undoGroup: grp }) });
          // 1. the KeePass file
          done.kp = applied.kpChanged + applied.kpAdded + applied.kpDeleted;
          if (done.kp) {
            const buf = await window.RBPw.syncSave(raw.ctx.file);
            try { st.etag = await davWrite(st.ncPath, buf, st.etag); fileWritten = true; } catch (e) {
              if (e.status === 412) throw new Error(T('The KeePass file was changed (by KeePass or another device) after it was compared. Nothing was written. Compare again.'));
              if (e.status === 403 || e.status === 423) throw new Error(T('The KeePass file cannot be written (it is read-only or locked). Nothing was changed.') + ' (' + e.status + ')');
              throw new Error(T('The KeePass file could not be written. Nothing was changed.') + (e.status ? ' (' + e.status + ')' : ''));
            }
          }
          st.progress++;
          // 2. the records
          const coll = this.current; const key = await this.keyFor(coll);
          const secretKeys = (coll.fields || []).filter((f) => f.secret).map((f) => f.key);
          const enc = async (d) => { const o = { ...d }; if (key) for (const k of secretKeys) if (o[k] != null && o[k] !== '' && !rbcrypto.isEnc(o[k])) o[k] = await rbcrypto.encrypt(key, String(o[k])); return o; };
          const _key = this.keyIdFor(coll);
          const updatedAt = {}; for (const r of raw.ctx.records) updatedAt[r.id] = r.updated_at;
          const baseOf = {}; for (const r of raw.ctx.records) baseOf[r.id] = r.updated_at;
          const addedIds = new Array(applied.add.length);
          const jobs = applied.update.map((u) => async () => {
            const res = await api('records/' + u.id, { method: 'PUT', body: JSON.stringify({ data: await enc(u.data), _key, _undoGroup: grp, _base: baseOf[u.id] || '' }) });
            updatedAt[u.id] = res && res.updated_at; done.update++;
          }).concat(applied.add.map((a, i) => async () => {
            const res = await api('collections/' + cid + '/records', { method: 'POST', body: JSON.stringify({ data: await enc(a.data), _key }) });
            if (res && res.id != null) { addedIds[i] = res.id; updatedAt[res.id] = res.updated_at; }
            done.add++;
          }));
          let next = 0;
          const worker = async () => { while (next < jobs.length) { const j = jobs[next++]; await j(); st.progress++; } };
          await Promise.all([worker(), worker(), worker(), worker()]);
          if (applied.del.length) { const r = await api('records/delete', { method: 'POST', body: JSON.stringify({ ids: applied.del }) }); done.del = (r && r.deleted) || 0; st.progress++; }
          // 3. what is in step now, for the next sync (times and IDs only)
          const state = window.RBPw.syncStateAfter(applied, updatedAt, addedIds);
          const fields = (this.current.fields || []).map((f) => f.key === window.RBPw.UUID_KEY
            ? { ...f, options: { ...(f.options && typeof f.options === 'object' && !Array.isArray(f.options) ? f.options : {}), kdbx: { ...((f.options && f.options.kdbx) || {}), path: st.ncPath, sync: state } } } : f);
          this.current = await api('collections/' + cid + '/fields', { method: 'PUT', body: JSON.stringify({ fields, _undoGroup: grp }) });
          st.progress++;
          await this.loadRecords();
          this.showToast(T('Synced with KeePass: {k} entries written to KeePass; in RegiBase {a} added, {u} updated, {d} deleted', { k: done.kp, a: done.add, u: done.update, d: done.del }));
          this.pwr = { ...this.pwr, plan: null, recs: null, file: null, keyFile: null, busy: false }; this.modal = null;
        } catch (e) {
          const msg = e && e.code === 'conflict' ? T('A record was changed in RegiBase after it was compared.') : (e.message || String(e));
          st.err = T('The sync stopped') + ': ' + msg + (fileWritten ? ' — ' + T('The KeePass file was already written; RegiBase so far: {a} added, {u} updated, {d} deleted. Sync again to finish.', { a: done.add, u: done.update, d: done.del }) : '');
          st.busy = false; st.step = 1; st.plan = null;
          this.loadRecords();
        }
      },
      // ---- one-time passwords: the code for now, next to a TOTP field of the open record ----
      totpFields() {
        return ((this.current && this.current.fields) || []).filter((f) => f.secret && (f.key === 'totp' || f.key === 'otp' || /\b(totp|otp)\b/i.test(f.label || '')));
      },
      startTotp() {
        if (totpTimer) { clearInterval(totpTimer); totpTimer = null; }
        if (!window.RBPw || !this.totpFields().some((f) => this.openDecrypted[f.key])) { if (Object.keys(this.totpNow).length) this.totpNow = {}; return; }
        this.tickTotp();
        totpTimer = setInterval(() => this.tickTotp(), 1000);
      },
      async tickTotp() {
        // only while the record is on the screen (its window, or the note view)
        if (!((this.modal && this.modal.type === 'detail') || this.noteCur)) { this.totpNow = {}; if (totpTimer) { clearInterval(totpTimer); totpTimer = null; } return; }
        const out = {};
        for (const f of this.totpFields()) {
          const v = this.openDecrypted[f.key];
          if (!v || v === '••••••••') continue;
          try { out[f.key] = await window.RBPw.totpCode(v); } catch (e) { /* not a TOTP secret (recovery codes, for example): no code */ }
        }
        this.totpNow = out;
        if (!Object.keys(out).length && totpTimer) { clearInterval(totpTimer); totpTimer = null; }
      },
      openPwExport() {
        if (!this.current) return;
        if (this.enc.enabled && !this.enc.unlocked) { alert(T('The master key is locked. Unlock it first, so the passwords can be encrypted.')); return; }
        this.pwx = { password: '', password2: '', level: 'standard', busy: false, err: '' };
        this.modal = { type: 'pwexport' };
      },
      closePwExport() { if (this.pwx.busy) return; this.pwx = { ...this.pwx, password: '', password2: '' }; this.modal = null; },
      async commitPwExport() {
        if (this.pwx.busy || !this.current) return;
        if (!window.RBPw) { this.pwx.err = this.pwError({ code: 'nolib' }); return; }
        if (this.pwx.password !== this.pwx.password2) { this.pwx.err = T('The two passwords are not the same.'); return; }
        if (this.pwx.password.length < 8 && !confirm(T('This master password is short. A KeePass file can be copied and tried for ever, so a short password protects it poorly. Use it anyway?'))) return;
        this.pwx.busy = true; this.pwx.err = '';
        try {
          const coll = this.current; const key = await this.keyFor(coll);
          const recs = await api('collections/' + coll.id + '/records');
          const secretKeys = (coll.fields || []).filter((f) => f.secret).map((f) => f.key);
          const plain = [];
          for (const r of recs) {
            const d = { ...(r.data || {}) };
            for (const k of secretKeys) {
              if (d[k] == null || d[k] === '') continue;
              if (rbcrypto.isEnc(d[k])) {
                if (!key) throw new Error(T('A secret field could not be read: the key for it is not available.'));
                try { d[k] = await rbcrypto.decrypt(key, d[k]); } catch (e) { throw new Error(T('A secret field could not be decrypted, so nothing was exported.')); }
              }
            }
            plain.push({ data: d });
          }
          const entries = window.RBPw.fromCollection(coll.fields || [], plain);
          if (!entries.length) throw new Error(T('This collection has no records to export.'));
          const buf = await window.RBPw.writeKdbx(entries, { password: this.pwx.password, name: coll.name, level: this.pwx.level });
          const name = (String(coll.name || 'RegiBase').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim() || 'RegiBase') + '.kdbx';
          const url = URL.createObjectURL(new Blob([buf], { type: 'application/octet-stream' }));
          const a = document.createElement('a'); a.href = url; a.download = name; a.rel = 'noopener';
          document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000);
          this.showToast(TN('Exported {n} entries to {file}', entries.length, 'Exported {n} entry to {file}', 'Exported {n} entries to {file}', { n: entries.length, file: name }));
          this.pwx = { password: '', password2: '', level: 'standard', busy: false, err: '' }; this.modal = null;
        } catch (e) { this.pwx.err = this.pwError(e); this.pwx.busy = false; }
      },
      // ---- import ----
      openImport() {
        this.importStep = 1; this.importCsv = ''; this.importFileName = '';
        this.importAnalysis = null; this.importCols = []; this.importBusy = false;
        this.modal = { type: 'import' };
      },
      async openContactsImport() {
        this.contactsImport = { books: [], selected: 'all', name: '', icon: '', busy: false, err: '', loading: true, enabled: true };
        this.modal = { type: 'contactsImport' };
        try {
          const r = await api('contacts/addressbooks');
          this.contactsImport.enabled = !!r.enabled;
          this.contactsImport.books = r.books || [];
        } catch (e) { this.contactsImport.err = e.message || String(e); this.contactsImport.enabled = false; }
        finally { this.contactsImport.loading = false; }
      },
      async commitContactsImport() {
        this.contactsImport.busy = true; this.contactsImport.err = '';
        try {
          const res = await api('contacts/import', { method: 'POST', body: JSON.stringify({ addressbook: this.contactsImport.selected, name: this.contactsImport.name || '', icon: this.contactsImport.icon || '' }) });
          this.modal = null;
          await this.loadCollections();
          this.showToast(TN('Imported {n} items', res.imported, 'Imported {n} item'));
          if (res.collectionId) { await this.selectCollection(res.collectionId); this.warnPlainSecrets(); }
        } catch (e) { this.contactsImport.err = e.message || String(e); }
        finally { this.contactsImport.busy = false; }
      },
      async openTablesImport() {
        this.tablesImport = { tables: [], selected: 0, name: '', icon: '', busy: false, err: '', loading: true, available: true };
        this.modal = { type: 'tablesImport' };
        try {
          const r = await api('tables/list');
          this.tablesImport.available = !!r.available;
          this.tablesImport.tables = r.tables || [];
          if (this.tablesImport.tables.length) this.tablesImport.selected = this.tablesImport.tables[0].id;
          if (r.error) this.tablesImport.err = r.error;
        } catch (e) { this.tablesImport.err = e.message || String(e); this.tablesImport.available = false; }
        finally { this.tablesImport.loading = false; }
      },
      async commitTablesImport() {
        if (!this.tablesImport.selected) return;
        this.tablesImport.busy = true; this.tablesImport.err = '';
        try {
          const res = await api('tables/import', { method: 'POST', body: JSON.stringify({ tableId: this.tablesImport.selected, name: this.tablesImport.name || '', icon: this.tablesImport.icon || '' }) });
          this.modal = null;
          await this.loadCollections();
          this.showToast(TN('Imported {n} items', res.imported, 'Imported {n} item'));
          if (res.collectionId) { await this.selectCollection(res.collectionId); this.warnPlainSecrets(); }
        } catch (e) { this.tablesImport.err = e.message || String(e); }
        finally { this.tablesImport.busy = false; }
      },
      async exportToTables() {
        if (!this.current) return;
        this.tablesExportBusy = true;
        try {
          const res = await api('collections/' + this.current.id + '/tables-export', { method: 'POST', body: JSON.stringify({}) });
          let msg = TN('Exported {n} rows to Tables', res.exported, 'Exported {n} row to Tables');
          if (res.skippedFields) msg += ' ' + TN('({n} fields skipped)', res.skippedFields, '({n} field skipped)');
          this.showToast(msg);
        } catch (e) { alert((this.t ? this.t('Export to Tables failed') : 'Export to Tables failed') + ': ' + (e.message || String(e))); }
        finally { this.tablesExportBusy = false; }
      },
      onImportFile(e) {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        this.importFileName = f.name;
        // A CSV saved by Excel in Japan is Shift_JIS, not UTF-8: read as UTF-8 it came in as
        // replacement characters, beyond repair (review J11). UTF-8 is tried strictly first.
        const r = new FileReader();
        r.onload = () => {
          const buf = r.result;
          let text;
          try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
          catch (err) { try { text = new TextDecoder('shift_jis').decode(buf); } catch (e2) { text = new TextDecoder('utf-8').decode(buf); } }
          this.importCsv = text.replace(/^\uFEFF/, ''); this.analyzeImport();
        };
        r.readAsArrayBuffer(f);
      },
      async analyzeImport() {
        if (!this.importCsv.trim()) { alert(T('Please enter CSV or JSON')); return; }
        try {
          const a = await api('import/analyze', { method: 'POST', body: JSON.stringify({ csv: this.importCsv }) });
          this.importAnalysis = a;
          this.importColl = { name: a.suggestedName, icon: a.suggestedIcon, color: a.suggestedColor };
          this.importCols = a.columns.map((c) => ({ ...c }));
          this.importStep = 2;
        } catch (e) { alert(T('Failed to analyze') + ': ' + e.message); }
      },
      setImportTitle(i) { this.importCols.forEach((c, k) => (c.is_title = k === i)); },
      async commitImport() {
        this.importBusy = true;
        try {
          const res = await api('import/commit', { method: 'POST', body: JSON.stringify({
            csv: this.importCsv, mode: 'new', collection: this.importColl, columns: this.importCols,
          }) });
          this.modal = null;
          await this.loadCollections();
          await this.selectCollection(res.collectionId);
          this.showToast(TN('Imported {n} items', res.imported, 'Imported {n} item'));
          this.warnPlainSecrets();
        } catch (e) { alert(T('Import failed') + ': ' + e.message); }
        finally { this.importBusy = false; }
      },
      // A server-side import (CSV/JSON, Tables, Contacts) stores what it brings in as it is,
      // secret fields too: they are encrypted when the owner opens the collection with the
      // master key unlocked (autoEncryptCurrent). Locked, the owner is told so (review).
      warnPlainSecrets() {
        if (!this.current || this.current.is_owner === false || !this.enc.enabled || this.enc.unlocked) return;
        if (!(this.current.fields || []).some((f) => f.secret)) return;
        alert(T('The secret fields were imported as plain text. Unlock the master key and open this collection to encrypt them.'));
      },
      // ---- selection ----
      isSelected(id) { return this.selectedIds.includes(id); },
      toggleSelect(id) {
        const i = this.selectedIds.indexOf(id);
        if (i >= 0) this.selectedIds.splice(i, 1);
        else this.selectedIds.push(id);
        if (this.selectedIds.length) this.selectionMode = true; // checking opens the menu
      },
      selectAll() { this.selectedIds = this.records.map((r) => r.id); if (this.selectedIds.length) this.selectionMode = true; },
      clearSelection() { this.selectedIds = []; },

      // ---- bulk actions ----
      async duplicateInPlace() {
        if (!this.selectedIds.length) return;
        const mapping = {};
        this.current.fields.forEach((f) => (mapping[f.key] = f.key));
        let res;
        try {
          res = await api('transfer', { method: 'POST', body: JSON.stringify({
            sourceCollectionId: this.current.id, targetCollectionId: this.current.id,
            recordIds: [...this.selectedIds], mode: 'copy', mapping,
          }) });
        } catch (e) { alert(T('Failed to save') + ': ' + (e.message || e)); return; }
        this.clearSelection();
        await this.loadRecords(); await this.loadCollections();
        this.pinPlaced(res, this.current && this.current.id);
        this.showToast(TN('Copied {n} items', res.count, 'Copied {n} item'));
      },
      /** A list sorted by name cannot be placed by the saved order: hold the new records where the setting says. */
      pinPlaced(res, cid) {
        this.pin = (res && Array.isArray(res.ids) && res.ids.length && cid) ? { cid, ids: res.ids.slice(), where: res.placement === 'back' ? 'back' : 'front' } : null;
      },
      openTransferBulk(mode) {
        this.xfer = { mode, recordIds: [...this.selectedIds], targetId: '', target: null, mapping: {}, appendTo: '', busy: false, newName: '' };
        this.modal = { type: 'transfer' };
      },
      openBulkDelete() { this.delConfirm = false; this.modal = { type: 'bulkDelete' }; },
      async commitBulkDelete() {
        this.busy = true;
        try {
          const ids = [...this.selectedIds];
          await api('records/delete', { method: 'POST', body: JSON.stringify({ ids }) });
          this.modal = null; this.clearSelection();
          await this.loadRecords(); await this.loadCollections();
          this.showToast(TN('Deleted {n} items', ids.length, 'Deleted {n} item'));
        } catch (e) { alert(T('Failed to delete') + ': ' + e.message); }
        finally { this.busy = false; }
      },

      // ---- transfer (move/copy between collections) ----
      openTransfer(rec) {
        this.xfer = { mode: 'copy', recordIds: [rec.id], targetId: '', target: null, mapping: {}, appendTo: '', busy: false, newName: '' };
        this.modal = { type: 'transfer' };
      },
      async onTransferTarget(id) {
        this.xfer.targetId = id;
        this.xfer.target = null;
        if (!id) { return; }
        if (id === '__newcoll__') {
          // Create-a-new-collection destination: same schema as the source.
          if (!this.xfer.newName) this.xfer.newName = T('{name} copy', { name: this.current ? this.current.name : '' });
          return;
        }
        const target = await api('collections/' + id);
        const mapping = {};
        for (const sf of this.current.fields) {
          const t = target.fields.find((tf) => tf.label === sf.label) || target.fields.find((tf) => tf.key === sf.key);
          mapping[sf.key] = t ? t.key : '__new__';
        }
        this.xfer.target = target;
        this.xfer.mapping = mapping;
        const firstTa = target.fields.find((f) => f.type === 'textarea');
        this.xfer.appendTo = firstTa ? firstTa.key : '';
      },
      // A move that would lose secret values (no secret field to go to) is asked about first; a copy says so.
      async sendTransfer(body) {
        let res;
        try { res = await api('transfer', { method: 'POST', body: JSON.stringify(body) }); } catch (e) {
          if (e.code !== 'secrets_left') throw e;
          if (!confirm(T('Secret values that have no secret field to go to: {n}. Move anyway and lose them?', { n: e.values || 0 }))) return null;
          return api('transfer', { method: 'POST', body: JSON.stringify({ ...body, dropSecrets: true }) });
        }
        if (res && res.secrets_left && body.mode === 'copy') alert(T('Secret values not copied, because they have no secret field to go to: {n}', { n: res.secrets_left }));
        return res;
      },
      async commitTransfer() {
        // Destination = a brand-new collection cloned from the source schema.
        if (this.xfer.targetId === '__newcoll__') {
          const name = (this.xfer.newName || '').trim();
          if (!name) { alert(T('Please enter a new collection name')); return; }
          this.xfer.busy = true;
          try {
            const fields = this.current.fields.map((f) => ({
              key: f.key, label: f.label, type: f.type, options: f.options || undefined,
              required: !!f.required, secret: !!f.secret, is_title: !!f.is_title, placeholder: f.placeholder || undefined,
              list_show: f.list_show !== false, table_show: f.table_show !== false, card_show: f.card_show !== false,
              concat: f.concat || 0, concat_sep: f.concat_sep || 'space', concat_sep_char: f.concat_sep_char || '',
            }));
            const coll = await api('collections', { method: 'POST', body: JSON.stringify({
              name, icon: this.current.icon, color: this.current.color, view: this.current.view, fields,
            }) });
            const mapping = {};
            this.current.fields.forEach((f) => (mapping[f.key] = f.key));
            const res = await this.sendTransfer({
              sourceCollectionId: this.current.id, targetCollectionId: coll.id,
              recordIds: this.xfer.recordIds, mode: this.xfer.mode, mapping,
            });
            if (!res) return;
            this.modal = null; this.clearSelection();
            await this.loadRecords(); await this.loadCollections();
            this.showToast(this.xfer.mode === 'move' ? TN('Moved {n} items to the new collection “{name}”', res.count, 'Moved {n} item to the new collection “{name}”', null, { name }) : TN('Copied {n} items to the new collection “{name}”', res.count, 'Copied {n} item to the new collection “{name}”', null, { name }));
          } catch (e) { alert(T('Operation failed') + ': ' + e.message); }
          finally { this.xfer.busy = false; }
          return;
        }
        if (!this.xfer.target) return;
        this.xfer.busy = true;
        try {
          const used = new Set(this.xfer.target.fields.map((f) => f.key));
          const addFields = [];
          const mapping = {};
          for (const sf of this.current.fields) {
            const v = this.xfer.mapping[sf.key];
            if (v === '__new__') {
              let key = sf.key, n = 2;
              while (used.has(key)) key = sf.key + '_' + n++;
              used.add(key);
              addFields.push({ key, label: sf.label, type: sf.type, secret: sf.secret, options: sf.options || undefined });
              mapping[sf.key] = key;
            } else if (v) {
              mapping[sf.key] = v;
            }
          }
          const res = await this.sendTransfer({
            sourceCollectionId: this.current.id,
            targetCollectionId: Number(this.xfer.targetId),
            recordIds: this.xfer.recordIds,
            mode: this.xfer.mode,
            mapping,
            appendUnmappedTo: this.xfer.appendTo || null,
            addFields,
          });
          if (!res) return;
          this.modal = null;
          this.clearSelection();
          await this.loadRecords();
          await this.loadCollections();
          this.pinPlaced(res, Number(this.xfer.targetId) === (this.current && this.current.id) ? this.current.id : null);
          this.showToast(this.xfer.mode === 'move' ? TN('Moved {n} items', res.count, 'Moved {n} item') : TN('Copied {n} items', res.count, 'Copied {n} item'));
        } catch (e) { alert(T('Operation failed') + ': ' + e.message); }
        finally { this.xfer.busy = false; }
      },
      // Date and time (owner, 2026-11-07): stored as "YYYY-MM-DD HH:MM" (or ":SS" with seconds),
      // so lists, titles and exports read it as it is; only the input box uses the browser's
      // "YYYY-MM-DDTHH:MM" form.
      isDateTime(f) { return !!f && (f.type === 'datetime' || f.type === 'datetime_sec'); },
      dtIn(f, v) {
        if (v == null || v === '') return '';
        const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(:\d{2})?)?$/.exec(String(v).trim());
        if (!m) return '';
        return m[1] + 'T' + (m[2] || '00:00') + (f.type === 'datetime_sec' ? (m[3] || ':00') : '');
      },
      dtOut(f, v) {
        if (!v) return '';
        let s = String(v).replace('T', ' ');
        if (f.type === 'datetime_sec') { if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) s += ':00'; s = s.slice(0, 19); } // the browser leaves ":00" out
        else s = s.slice(0, 16);
        return s;
      },
      inputType(f) {
        // Secret fields are plain text masked with CSS (.secret-mask) rather than
        // type="password", so the browser never treats the record form as a login
        // and won't offer to save/autofill credentials. Reveal toggles the mask class.
        if (f.secret) return 'text';
        return { number: 'number', date: 'date', month: 'month', email: 'email', url: 'url', tel: 'tel' }[f.type] || 'text';
      },
      // A number box hands v-model a JavaScript number, exact to 15 digits: the last ones of a
      // longer number (an account) were changed without a word. That one stays the text typed.
      longNum(f, v) {
        if (this.inputType(f) === 'number' && String(v).replace(/^[-0.]+|\D/g, '').length > 15) this.form[f.key] = String(v);
      },
      fieldRule(f) {
        if (!RULE_TYPES.includes(f.type)) return null;
        const o = f.options;
        return (o && typeof o === 'object' && !Array.isArray(o) && (o.charset || o.min || o.max || o.pattern)) ? o : null;
      },
      ruleMax(f) { const o = this.fieldRule(f); return o && o.max ? o.max : null; },
      patternError(p) { return checkPattern(p); },
      patternTry(p, v) { try { return new RegExp('^(?:' + p + ')$').test(String(v)); } catch (e) { return false; } },
      ruleHint(f) {
        const o = this.fieldRule(f); if (!o) return '';
        const parts = [];
        // A broken rule is said so, not silently waved through (review J2).
        if (o.charset === 'custom' && checkPattern(o.pattern)) parts.push('⚠️ ' + T('The format setting of this field is broken; tell the collection owner.'));
        else if (o.charset === 'custom') parts.push(T('Format: {p}', { p: o.pattern || '' }));
        else if (o.charset && CHARSET_LABEL[o.charset]) parts.push(T('{charset} only', { charset: T(CHARSET_LABEL[o.charset]) }));
        if (o.min && o.max) parts.push(T('{min}–{max} characters', { min: o.min, max: o.max }));
        else if (o.min) parts.push(T('{min} characters or more', { min: o.min }));
        else if (o.max) parts.push(T('up to {max} characters', { max: o.max }));
        return parts.join(' / ');
      },
      // checkbox stores multiple choices as a ", "-joined string; convert to/from
      // an array for the checkbox inputs (kept in sync with the field's options).
      cbJoin(arr) { return Array.isArray(arr) ? arr.filter((x) => x != null && x !== '').join(', ') : (arr || ''); },
      // The ticked values of a checkbox field. Nothing stored is thrown away: a value
      // no longer among the choices is kept (and shown as an old choice), where it used
      // to be dropped the moment the record was opened -- and gone with the next save
      // (review J6). A choice that has ", " in it is read back whole.
      cbSplit(v, f) {
        if (v == null || v === '') return [];
        if (Array.isArray(v)) v = v.join(', ');   // as the AI assistant once stored it
        const tok = String(v).split(', ').map((s) => s.trim()).filter(Boolean);
        const opts = Array.isArray(f && f.options) ? f.options : [];
        const out = [];
        for (let i = 0; i < tok.length; i += 1) {
          let took = 1;
          for (let j = tok.length; j > i + 1; j -= 1) { if (opts.includes(tok.slice(i, j).join(', '))) { took = j - i; break; } }
          out.push(tok.slice(i, i + took).join(', '));
          i += took - 1;
        }
        return out;
      },
      cbOld(f) { const opts = Array.isArray(f && f.options) ? f.options : []; return (Array.isArray(this.form[f.key]) ? this.form[f.key] : []).filter((x) => !opts.includes(x)); },
      validateField(f, v) {
        const o = this.fieldRule(f); if (!o) return null;
        const s = String(v == null ? '' : v);
        if (s === '') return null; // empty handled by "required"
        if (o.min && s.length < o.min) return T('{label} must be at least {min} characters', { label: f.label, min: o.min });
        if (o.max && s.length > o.max) return T('{label} must be at most {max} characters', { label: f.label, max: o.max });
        if (o.charset === 'custom') {
          try { if (o.pattern && !(new RegExp('^(?:' + o.pattern + ')$')).test(s)) return T('{label} has an invalid format', { label: f.label }); } catch (e) { /* invalid pattern -> skip */ }
        } else if (o.charset && CHARSET_RE[o.charset] && !CHARSET_RE[o.charset].test(s)) {
          return T('{label} may contain {charset} only', { label: f.label, charset: T(CHARSET_LABEL[o.charset]) });
        }
        return null;
      },
      // ---- password generator ----
      // the effective character set for one class, after removing look-alikes
      pwgenClassSet(k) {
        let s = k === 'symbols' ? this.pwgen.symbolSet : PWGEN_SETS[k];
        if (this.pwgen.noLookalike) s = s.split('').filter((ch) => PWGEN_LOOKALIKE.indexOf(ch) < 0).join('');
        return s;
      },
      pwgenAvail(c) {
        const cs = this.pwgenCharset;
        if (!cs || cs === 'ascii' || cs === 'custom') return true;
        if (cs === 'digits' || cs === 'phone') return c === 'digits';
        if (cs === 'alnum') return c !== 'symbols';
        if (cs === 'alpha') return c === 'upper' || c === 'lower';
        if (cs === 'hex') return false; // fixed 0-9A-F alphabet
        return true;
      },
      openPwGen(target, field) {
        const p = this.pwgen;
        p.target = target; p.field = field || null; p.err = '';
        if (!p.loaded) { // remembered options, like KeePass keeps its profile
          p.loaded = true;
          try {
            const o = JSON.parse(localStorage.getItem('regibase.pwgen2') || 'null');
            if (o && typeof o === 'object') {
              for (const k of PWGEN_CLASSES.concat('noLookalike', 'firstAlpha')) if (typeof o[k] === 'boolean') p[k] = o[k];
              if (Number(o.len) > 0) p.prefLen = Number(o.len);
              if (o.min && typeof o.min === 'object') for (const k of PWGEN_CLASSES) if (Number.isFinite(Number(o.min[k]))) p.min[k] = Math.max(0, Math.floor(Number(o.min[k])));
              if (o.max && typeof o.max === 'object') for (const k of PWGEN_CLASSES) p.max[k] = (o.max[k] == null ? null : Math.max(0, Math.floor(Number(o.max[k]) || 0)));
              if (typeof o.symbolSet === 'string') { const s = o.symbolSet.split('').filter((ch) => PWGEN_SETS.symbols.indexOf(ch) >= 0).join(''); p.symbolSet = s || PWGEN_SETS.symbols; }
            }
          } catch (e) { /* ignore unreadable prefs */ }
        }
        p.len = p.prefLen;
        // the rule may forbid every class the user had enabled — fall back to what it allows
        if (!this.pwgenActive.length) { for (const k of PWGEN_CLASSES) p[k] = this.pwgenAvail(k); }
        p.open = true;
        this.pwgenReconcile();
        this.pwgenMake();
      },
      pwgenSetLen() { this.pwgen.prefLen = Math.max(1, Math.floor(Number(this.pwgen.len) || 1)); this.pwgenReconcile(); this.pwgenMake(); },
      closePwGen() { const p = this.pwgen; p.open = false; p.value = ''; p.err = ''; p.capWarn = false; p.field = null; p.target = null; },
      pwgenToggle(k, ev) {
        const p = this.pwgen;
        p[k] = ev.target.checked;
        // never leave zero contributing classes. Reverting true→true is a no-op Vue
        // won't repaint, so restore the DOM checkbox straight from the event.
        if (!this.pwgenActive.length) { p[k] = true; ev.target.checked = true; return; }
        this.pwgenReconcile(); this.pwgenMake();
      },
      pwgenSetMin(k, raw) {
        this.pwgen.min[k] = Math.max(0, Math.floor(Number(raw) || 0));
        this.pwgenReconcile(); this.pwgenMake();
      },
      pwgenSetMax(k, raw) {
        const s = String(raw).trim();
        this.pwgen.max[k] = (s === '') ? null : Math.max(0, Math.floor(Number(s) || 0));
        this.pwgenReconcile(); this.pwgenMake();
      },
      pwgenToggleSymbol(ch) {
        const p = this.pwgen;
        const has = p.symbolSet.indexOf(ch) >= 0;
        // keep the master order so the set reads the same however it was toggled
        p.symbolSet = PWGEN_SETS.symbols.split('').filter((c) => (c === ch ? !has : p.symbolSet.indexOf(c) >= 0)).join('');
        this.pwgenReconcile(); this.pwgenMake();
      },
      pwgenAllSymbols(on) { this.pwgen.symbolSet = on ? PWGEN_SETS.symbols : ''; this.pwgenReconcile(); this.pwgenMake(); },
      // ---- 排他処理 (constraint reconciliation) ----
      // Force min/max/length into a mutually consistent, generatable state so the
      // user can never configure an impossible request. Priority: min <= max per
      // class; sum(min) fits the field's ceiling; length lands in [minSum, maxSum].
      pwgenReconcile() {
        const p = this.pwgen;
        const hardMax = this.pwgenHardMax, hardMin = this.pwgenHardMin;
        const active = this.pwgenActive.map((c) => c.k);
        // per-class normalisation
        for (const k of PWGEN_CLASSES) {
          let mn = Math.max(0, Math.floor(Number(p.min[k]) || 0));
          let mx = p.max[k]; if (mx != null) mx = Math.max(0, Math.floor(Number(mx) || 0));
          if (mn > hardMax) mn = hardMax;
          if (mx != null && mx > hardMax) mx = hardMax;
          if (mx != null && mx < mn) mx = mn;      // a cap below the floor makes no sense
          p.min[k] = mn; p.max[k] = mx;
        }
        // sum(min) over active classes must not exceed the field ceiling; trim from the end
        let over = active.reduce((s, k) => s + p.min[k], 0) - hardMax;
        for (let i = active.length - 1; i >= 0 && over > 0; i--) { const cut = Math.min(over, p.min[active[i]]); p.min[active[i]] -= cut; over -= cut; }
        // clamp length into the feasible window
        const lo = Math.max(hardMin, this.pwgenMinSum);
        const hi = Math.max(lo, Math.min(hardMax, this.pwgenMaxSum));
        p.len = Math.max(lo, Math.min(hi, Number(p.len) || lo));
        // caps so low that the length floor cannot be met (extreme misconfig)
        p.capWarn = this.pwgenMaxSum < lo;
      },
      // Reorder so the first character is a letter (upper/lower), preserving every
      // character-class count (it only swaps position 0 with another letter's slot).
      pwgenEnforceFirstAlpha(s) {
        const letters = (this.pwgen.upper ? this.pwgenClassSet('upper') : '') + (this.pwgen.lower ? this.pwgenClassSet('lower') : '');
        if (!letters || !s) return s;
        const isL = (ch) => letters.indexOf(ch) >= 0;
        const arr = s.split('');
        if (isL(arr[0])) return s;
        for (let i = 1; i < arr.length; i++) {
          if (isL(arr[i])) { const t = arr[0]; arr[0] = arr[i]; arr[i] = t; break; }
        }
        return arr.join('');
      },
      // Format a large count into rough Japanese myriad units (約…通り).
      pwgenJaMyriad(n) {
        const units = ['', '万', '億', '兆', '京', '垓', '秭', '穣', '溝', '澗', '正', '載', '極', '恒河沙', '阿僧祇', '那由他', '不可思議', '無量大数'];
        if (n < 10000) return '約' + Math.round(n).toLocaleString() + '通り';
        let i = Math.floor(Math.log10(n) / 4);
        if (i >= units.length) i = units.length - 1;
        const topDiv = Math.pow(10, i * 4);
        const topVal = Math.floor(n / topDiv);
        let s = String(topVal) + units[i];
        if (i >= 1) {
          const secVal = Math.floor((n - topVal * topDiv) / Math.pow(10, (i - 1) * 4));
          if (secVal > 0) s += String(secVal) + units[i - 1];
        }
        return '約' + s + '通り';
      },
      // Open the generator in "set defaults" mode (from Collection settings).
      openPwGenDefaults() { this.openPwGen('defaults'); },
      pwgenMake() {
        const p = this.pwgen;
        if (this.pwgenIsHex) { p.value = makePassword([{ set: PWGEN_HEX, min: 0, cap: null }], p.len); p.err = ''; return; }
        const classes = this.pwgenActive.map((c) => ({ set: c.set, min: Number(p.min[c.k]) || 0, cap: p.max[c.k] == null ? null : Number(p.max[c.k]) }));
        if (!classes.length) { p.value = ''; p.err = T('Select at least one character type'); return; }
        p.value = makePassword(classes, p.len);
        if (p.firstAlpha && this.pwgenFirstAlphaUsable) { p.value = this.pwgenEnforceFirstAlpha(p.value); }
        if (p.capWarn) { p.err = T('The maximum counts are too low for this length.'); return; }
        // a custom regex rule cannot be generated against — warn instead of silently failing on save
        p.err = (p.field && this.validateField(p.field, p.value)) ? T('This field has a format rule the generator cannot match. Please check the value.') : '';
      },
      pwgenApply() {
        const p = this.pwgen;
        if (!p.value) return;
        const defaultsMode = (p.target === 'defaults');
        if (!defaultsMode) {
          if (p.target === 'share') { this.sharePanel.password = p.value; }
          else if (p.field) {
            this.form[p.field.key] = p.value;
            this.reveal = { ...this.reveal, [p.field.key]: true }; // show it once so it can be checked/copied
          }
        }
        try {
          localStorage.setItem('regibase.pwgen2', JSON.stringify({
            len: p.prefLen, upper: p.upper, lower: p.lower, digits: p.digits, symbols: p.symbols,
            noLookalike: p.noLookalike, firstAlpha: p.firstAlpha, min: p.min, max: p.max, symbolSet: p.symbolSet,
          }));
        } catch (e) { /* prefs are a convenience only */ }
        this.closePwGen();
        this.showToast(defaultsMode ? T('Default values saved') : T('Password generated'));
      },
      toggleReveal(key) { this.reveal = { ...this.reveal, [key]: !this.reveal[key] }; },
      async copyVal(v) { try { await navigator.clipboard.writeText(String(v)); this.showToast(T('Copied')); } catch { this.showToast(T('Copy failed')); } },
      // Build a start/end (epoch seconds) all-day range from a date/month field and open
      // the Calendar app's own "new event" editor in a popup, prefilled with that date.
      reminderRange(f, raw) {
        if (raw == null || raw === '') return null;
        let s = String(raw).trim();
        if (this.isDateTime(f)) {                                                   // a set time: a one-hour event
          const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?$/.exec(s);
          if (!m) return null;
          const d = new Date(m[1] + 'T' + m[2] + (m[3] || ':00'));
          if (isNaN(d.getTime())) return null;
          const start = Math.floor(d.getTime() / 1000);
          return { start, end: start + 3600, allDay: false };
        }
        if (f.type === 'month') s = /^\d{4}-\d{2}$/.test(s) ? s + '-01' : s;      // YYYY-MM -> first day
        if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return null;                            // not a date value
        const d = new Date(s.slice(0, 10) + 'T00:00:00');                         // local midnight
        if (isNaN(d.getTime())) return null;
        const start = Math.floor(d.getTime() / 1000);
        return { start, end: start + 86400, allDay: true };                                     // all-day, next-day exclusive end
      },
      addReminder(rec, f) {
        if (!this.apps.calendar) return;
        const r = this.reminderRange(f, rec.data[f.key]);
        if (!r) { this.showToast(T('Not a valid date')); return; }
        const url = OC.generateUrl('/apps/calendar/new/' + (r.allDay ? 1 : 0) + '/' + r.start + '/' + r.end);
        window.open(url, 'rbcal', 'popup,width=520,height=760,noopener');
      },
      // Address fields carry a map link. (options.map is honoured for backward
      // compatibility with fields created before the dedicated 'address' type.)
      fieldHasMap(f) { return !!(f && !f.secret && (f.type === 'address' || (f.options && f.options.map))); },
      // Build a search URL for the chosen map service from a free-text address.
      mapUrl(address) {
        const q = encodeURIComponent(String(address).trim());
        if (!q) return null;
        // per-collection override wins; empty means the default (Google Maps)
        const provider = (this.current && this.current.map_provider) || 'google';
        switch (provider) {
          case 'yahoo': return 'https://map.yahoo.co.jp/search?q=' + q;
          case 'osm': return 'https://www.openstreetmap.org/search?query=' + q;
          case 'apple': return 'https://maps.apple.com/?q=' + q;
          case 'bing': return 'https://www.bing.com/maps?q=' + q;
          default: return 'https://www.google.com/maps/search/?api=1&query=' + q;
        }
      },
      openMap(address) {
        const url = this.mapUrl(address);
        if (url) window.open(url, '_blank', 'noopener');
      },
      displayVal(rec, f) {
        // a secret not shared with the viewer: the server does not send its value at all
        if (f.secret && this.secretsMasked) return '🔒';
        const v = rec.data[f.key];
        if (v == null || v === '') return '—';
        if (f.secret) { if (!this.reveal[f.key]) return '••••••••'; const p = this.openDecrypted[f.key]; return p != null ? p : T('(decrypting…)'); }
        return v;
      },
      // Make URL / email / tel fields clickable in the detail view.
      linkFor(f, v) {
        if (v == null || v === '' || f.secret) return null;
        const s = String(v).trim();
        if (f.type === 'email') return s.includes('@') ? 'mailto:' + s : null;
        // # and * are part of a number (an extension, a service code): they were dropped, and
        // 090-1234-5678#123 dialled 09012345678123 (review J1).
        if (f.type === 'tel') { const t = s.normalize('NFKC').replace(/[^\d+*#,;]/g, ''); return t ? 'tel:' + t.replace(/#/g, '%23') : null; }
        if (f.type === 'url') {
          if (/^(javascript|data|vbscript):/i.test(s)) return null;
          if (/^https?:\/\//i.test(s)) return s;
          if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
          return 'https://' + s;
        }
        return null;
      },
      // One-line summary for the compact views (list / card / image). Composed
      // exactly like the table: concat groups are merged with their paren /
      // separator settings, then the eligible values are joined into one line.
      // (Replaces the old single-raw-field subtitle so concat & parentheses show.)
      summary(rec) {
        const groups = this.curView === 'card' ? this.cardGroups : this.listGroups;
        const parts = [];
        for (const col of groups) {
          const t = this.colText(rec, col);
          if (t !== '' && t != null) parts.push(t);
        }
        return parts.join(' · ');
      },
      // Fields for a summary line, filtered by the given per-view flag, with concat
      // groups merged. Excludes title / secret / attachment (not text-representable).
      buildSummaryGroups(flag) {
        if (!this.current) return [];
        // Don't pre-filter by the flag: for a concat group the LEADING member
        // (連結元 — first in field order) governs the whole group's visibility,
        // not each member individually (otherwise a 連結先 could control it).
        const displayable = this.current.fields.filter((f) => !f.is_title && !f.secret && f.type !== 'image' && f.type !== 'image_crop' && f.type !== 'file');
        const groups = {};
        displayable.forEach((f) => { const g = f.concat || 0; if (g) (groups[g] = groups[g] || []).push(f); });
        const used = new Set();
        const cols = [];
        for (const f of displayable) {
          if (used.has(f.key)) continue;
          const g = f.concat || 0;
          if (g) {
            const m = groups[g]; m.forEach((x) => used.add(x.key));
            if (m[0][flag] !== false) cols.push({ kind: 'concat', id: '__c' + g, members: m, label: m.map((x) => x.label).join(' / ') });
          } else {
            used.add(f.key);
            if (f[flag] !== false) cols.push({ kind: 'field', id: f.key, field: f, label: f.label });
          }
        }
        return cols;
      },
      showToast(m, ms) { this.toast = m; clearTimeout(this._t); this._t = setTimeout(() => (this.toast = ''), ms || 1900); },
      onSearchInput() { this.selectedIds = []; clearTimeout(this._s); this._s = setTimeout(() => this.loadRecords(), 250); },
      // Find & replace across the currently-matched records. Normal mode does a
      // case-insensitive literal replace; regex mode uses the pattern (global).
      // Secret and attachment fields are never touched. All edits share one undo
      // group so a single snapshot revert undoes the whole replace.
      async applyReplace() {
        const cid = this.current && this.current.id;
        if (!cid || !this.search || this.replaceBusy) return;
        let re;
        try {
          // (?i) at the start (the search, in PHP, understands it) becomes the 'i' flag here,
          // where JavaScript would refuse it as an invalid group (review J10).
          const ci = this.searchRegex && /^\(\?i\)/.test(this.search);
          re = this.searchRegex
            ? new RegExp(ci ? this.search.slice(4) : this.search, ci ? 'gim' : 'gm')
            : new RegExp(this.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        } catch (e) { alert(T('Invalid regular expression') + ': ' + (e.message || e)); return; }
        const repl = this.replaceWith != null ? String(this.replaceWith) : '';
        const skip = new Set(['image', 'image_crop', 'file']);
        const fields = (this.current.fields || []).filter((f) => !f.secret && !skip.has(f.type));
        const targets = [];
        for (const r of this.records) {
          const d = r.data || {}; const nd = { ...d }; let hit = false;
          for (const f of fields) {
            // a number typed into a number field is kept as one: searched and replaced all the same
            const v = typeof d[f.key] === 'number' ? String(d[f.key]) : d[f.key];
            if (typeof v !== 'string' || v === '') continue;
            re.lastIndex = 0;
            // "$&" and the like mean something only to a regular expression
            if (re.test(v)) { re.lastIndex = 0; nd[f.key] = v.replace(re, this.searchRegex ? repl : () => repl); hit = true; }
          }
          if (hit) targets.push({ id: r.id, data: nd, _base: r.updated_at || '' });
        }
        if (!targets.length) { this.showToast(T('No matches to replace')); return; }
        if (!confirm(TN('Replace in {n} record(s)? This can be undone from snapshots.', targets.length, 'Replace in {n} record? This can be undone from snapshots.', 'Replace in {n} records? This can be undone from snapshots.'))) return;
        this.replaceBusy = true;
        const grp = this.newGrp('replace', cid);
        try {
          // one request for the whole batch — the server updates every record in a
          // single pass, instead of one HTTP round-trip per record.
          const r = await api('collections/' + cid + '/records/bulk', { method: 'POST', body: JSON.stringify({ updates: targets, _key: this.recordsKey || '', _undoGroup: grp }) });
          const n = (r && typeof r.updated === 'number') ? r.updated : targets.length;
          this.showToast(TN('Replaced in {n} record(s)', n, 'Replaced in {n} record', 'Replaced in {n} records'));
          // records somebody saved after the list was loaded are left as they are (review J18)
          if (r && r.conflicts) alert(T('Somebody else saved this record after you opened it.') + ' (' + r.conflicts + ')');
          await this.loadRecords();
        } catch (e) { alert(T('Failed') + ': ' + (e.message || e)); }
        finally { this.replaceBusy = false; }
      },
    },
    render,
  }).mount('#regibase-root');
})();
