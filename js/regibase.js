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
  const TEMPLATE = `
<div v-if="authenticated === null" class="login-wrap"><div class="login-card"><div class="logo"><svg xmlns="http://www.w3.org/2000/svg" viewBox="337 403 1329 1010"><path fill="#400099" d="M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z"/><path fill="none" stroke="#fff" stroke-width="100" d="M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z"/><path fill="#2e3192" d="M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z"/><path fill="#e56b00" d="M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z"/><path fill="none" stroke="#fff" stroke-width="100" stroke-linecap="round" stroke-linejoin="round" d="M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z"/><path fill="#f15a24" d="M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z"/></svg></div><p>{{ t('Loading…') }}</p></div></div>

<div v-else-if="enc.enabled && !enc.unlocked" class="login-wrap">
  <form class="login-card" @submit.prevent="doUnlock">
    <div class="logo">🔒</div>
    <h2 style="margin:6px 0 2px">{{ t('Locked') }}</h2>
    <p style="color:var(--muted);font-size:13px;margin:0 0 14px">{{ t('Enter your master key to unlock.') }}</p>
    <input type="password" v-model="unlockKey" :placeholder="t('Master key')" autofocus autocomplete="off" style="width:100%;padding:11px 12px;border-radius:10px;border:1px solid var(--border);background:var(--surface-2);color:var(--text);margin-bottom:8px" />
    <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:var(--muted);margin-bottom:8px;justify-content:center"><input type="checkbox" v-model="unlockRemember" /> {{ t('Remember on this device (no re-entry until logout)') }}</label>
    <div v-if="unlockErr" style="color:var(--danger);font-size:13px;margin-bottom:8px">{{ unlockErr }}</div>
    <button type="submit" class="btn primary block" :disabled="encForm.busy">{{ t('🔓 Unlock') }}</button>
  </form>
</div>

<div v-else class="layout" :class="{ 'has-ai': ai.show }">
  <div class="backdrop" :class="{show: sidebarOpen}" @click="sidebarOpen=false"></div>
  <aside class="sidebar" :class="{open: sidebarOpen}">
    <div class="brand"><span class="logo"><svg xmlns="http://www.w3.org/2000/svg" viewBox="337 403 1329 1010"><path fill="#400099" d="M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z"/><path fill="none" stroke="#fff" stroke-width="100" d="M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z"/><path fill="#2e3192" d="M1040.39,1355.06c-3.65-4.48-4.91-9.8-3.78-15.97l115.97-542.87c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.57-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.51-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1353.42,1231.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.32,19.75-27.17,19.75-44.54,0-11.76-4.2-21.28-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1284.51,903.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.6,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z"/><path fill="#e56b00" d="M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z"/><path fill="none" stroke="#fff" stroke-width="100" stroke-linecap="round" stroke-linejoin="round" d="M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z"/><path fill="#f15a24" d="M1151.98,517.88c58.5,42.78,87.77,103.05,87.77,180.8,0,25.06-2.09,46.66-6.27,64.8-12.55,62.22-35.53,112.97-68.97,152.28s-77.72,70.64-132.88,93.95l92.77,308.45c.84,1.73,1.27,3.89,1.27,6.48,0,9.5-3.56,17.92-10.66,25.27-7.11,7.34-14.84,11.02-23.2,11.02h-157.95c-15.05,0-25.7-3.23-31.97-9.72-6.28-6.47-11.08-14.89-14.42-25.27l-81.48-277.36h-127.86l-57.67,277.36c-1.69,9.5-6.48,17.72-14.42,24.62s-16.52,10.36-25.7,10.36h-164.22c-9.2,0-16.52-3.45-21.95-10.36s-7.31-15.12-5.62-24.62l173-837.22c1.66-9.5,6.47-17.72,14.41-24.62s16.52-10.38,25.7-10.38h327.2c90.25,0,164.64,21.39,223.14,64.16ZM861.14,846.42c81.06,0,128.3-31.97,141.67-95.91,1.66-12.09,2.5-19.86,2.5-23.33,0-48.38-35.11-72.56-105.3-72.56h-141.67l-38.86,191.8h141.66Z"/></svg></span><span>RegiBase</span><span class="tag" v-if="version">v{{ version }}</span></div>
    <button class="coll-home" :class="{active: !current}" @click="goHome" :title="t('Show every collection on the home screen')">🗂️ <span class="ch-count">{{ t('Categories: {c}', { c: categoryNames.length }) }}</span><span class="ch-sep">·</span><span class="ch-count">{{ t('Collections: {n}', { n: collections.length }) }}</span></button>
    <datalist id="rb-cat-names"><option v-for="n in categoryNames" :key="n" :value="n"></option></datalist>
    <nav class="coll-list">
      <template v-for="g in collGroups" :key="'g:' + g.key">
      <div class="cat-head" :class="{fixed: g.fixed, collapsed: catOpen !== g.key, dragging: catDrag.from === g.key, dragover: catDrag.over === g.key || (collDrag.from !== null && collDrag.overCat === g.key), 'has-active': !!(current && g.items.some((it) => it.c.id === current.id))}" :draggable="!g.fixed" :title="g.fixed ? t('Collections in no category. Always at the top.') : (g.note ? g.note + '\n\n' : '') + t('Drag to reorder the categories')" @click="toggleCat(g.key)" @contextmenu="ctxCat($event, g)" @dragstart="catDragStart(g, $event)" @dragover.prevent="catDragOver(g)" @dragleave="catDragLeave(g)" @drop.prevent="catDrop(g)" @dragend="catDragEnd">
        <span class="cat-caret">{{ catOpen !== g.key ? '▸' : '▾' }}</span><span class="cat-ic">{{ g.fixed ? '📥' : (g.icon || '📂') }}</span><span class="cat-name">{{ g.name }}</span><span v-if="g.secret" class="cat-sec" :title="t('Secret category')">🕶️</span><span class="ct">{{ g.items.length }}</span><button v-if="!g.fixed" type="button" class="icon-btn row-menu" aria-haspopup="menu" :aria-label="g.name" @click.stop="ctxDots($event, 'ctxCat', g)">⋯</button>
      </div>
      <template v-if="catOpen === g.key">
      <div v-for="{ c, ci } in g.items" :key="c.id" class="coll-row"><button class="coll-item" :class="{active: current && current.id===c.id, dragging: collDrag.from===ci, dragover: collDrag.over===ci}" @contextmenu="ctxColl($event, c)" draggable="true" @click="selectCollection(c.id)" @dragstart="cDragStart(ci, $event)" @dragover.prevent="cDragOver(ci)" @dragleave="cDragLeave(ci)" @drop.prevent="cDrop(ci)" @dragend="cDragEnd" @mouseenter="showCollTip(c, $event)" @mousemove="moveCollTip($event)" @mouseleave="hideCollTip" @focus="showCollTip(c, $event)" @blur="hideCollTip">
        <span class="ci-bar" :style="{background: c.color}"></span><span v-if="shareBadge(c)" class="share-badge" :title="shareBadgeTitle(c)">{{ shareBadge(c) }}</span><span class="ic">{{ c.icon }}</span><span class="nm">{{ c.name }}</span><span v-if="c.secret" class="ci-lock" :title="t('Secret collection')">🕶️</span><span v-if="c.locked" class="ci-lock" :title="t('Edit lock (view only)')">🔒</span><span class="ct">{{ c.record_count }}</span>
      </button><button type="button" class="icon-btn row-menu" aria-haspopup="menu" :aria-label="c.name" @click="ctxDots($event, 'ctxColl', c)">⋯</button></div>
      </template>
      </template>
      <div v-if="!collections.length" class="empty" style="padding:24px 8px">
        <div>{{ t('No collections yet') }}</div>
      </div>
    </nav>
    <div v-if="collTip.show" class="coll-tip" :style="{left: collTip.x + 'px', top: collTip.y + 'px'}">
      <div class="coll-tip-name">{{ collTip.name }}</div>
      <div class="coll-tip-desc">{{ collTip.desc }}</div>
    </div>
    <div class="sidebar-foot">
      <button class="btn primary block" @click="openTemplatePicker">{{ t('＋ New collection') }}</button>
      <button type="button" class="btn sm block" @click="openCategoryEdit(null)" :title="t('Make a category, then drag collections onto its heading')">📂 {{ t('＋ New category') }}</button>
      <button class="btn sm block secret-toggle" :class="{on: secretShown}" @click="openSecretToggle" :title="t('Show or hide secret collections')">{{ secretShown ? t('🕶️ Hide secret collections') : t('🕶️ Secret toggle') }}</button>
      <button class="btn sm block" @click="openSettings" :title="t('Theme, storage location, etc.')">{{ t('⚙️ Settings') }}</button>
    </div>
  </aside>

  <main class="main">
    <div class="topbar">
      <button class="btn ghost hamburger" @click="sidebarOpen=true">☰</button>
      <div class="title" v-if="current"><span v-if="shareBadge(current)" class="share-badge" :title="shareBadgeTitle(current)">{{ shareBadge(current) }}</span><span class="ic">{{ current.icon }}</span><span class="nm">{{ current.name }}</span></div>
      <div class="title" v-else><span class="nm">{{ t('All collections') }}</span></div>
      <div class="spacer"></div>
      <button v-if="current && undoTop" class="btn ghost sm rb-undo" @click="doUndo" :title="t('Undo: {what}', {what: undoTop})"><span>↶ <span class="wl">{{ t('Undo') }}</span></span></button>
      <button v-if="current" type="button" class="btn ghost ph-only tb-more" aria-haspopup="menu" :aria-label="(isOwner && !isLocked ? t('🧩 Edit collection') + ' / ' : '') + t('⚙️ Collection settings')" @click="ctxMore">⋯</button>
      <template v-if="current">
        <div class="topbar-actions">
          <div class="viewswitch">
            <button v-for="v in views" :key="v.key" class="vbtn" :class="{on: curView===v.key}" :title="t(v.label)" @click="setView(v.key)" v-html="v.icon"></button>
          </div>
          <button v-if="isOwner && !isLocked" class="btn sm" @click="openSchemaEditor" :title="t('Edit fields (form)')">{{ t('🧩 Edit collection') }}</button>
          <button class="btn sm" @click="openCollSettings" :title="t('Collection name, description, color, etc.')">{{ t('⚙️ Collection settings') }}</button>
          <button v-if="canEdit" class="btn accent sm" @click="openNewRecord">{{ t('＋ New record') }}</button>
          <div class="ta-break" aria-hidden="true"></div>
        </div>
      </template>
    </div>

    <div class="content" :class="{'content-table': current && curView==='table' && records.length, 'content-note': current && curView==='note' && records.length}" @scroll="onScrollNearBottom">
      <div v-if="!current" class="home">
        <template v-if="collections.length">
        <template v-for="g in collGroups" :key="'h:' + g.key">
        <h4 v-if="g.items.length" class="home-cat"><span>{{ g.fixed ? '📥' : (g.icon || '📂') }}</span> {{ g.name }} <span v-if="g.secret" :title="t('Secret category')">🕶️</span> <span class="ct">{{ g.items.length }}</span></h4>
        <p v-if="g.items.length && g.note" class="home-cat-note">{{ g.note }}</p>
        <div v-if="g.items.length" class="home-grid">
          <button v-for="{ c } in g.items" :key="c.id" class="home-card" @click="selectCollection(c.id)">
            <span class="hc-bar" :style="{background: c.color}"></span>
            <div class="hc-icon" :style="{background: c.color + '22', color: c.color}">{{ c.icon }}<span v-if="shareBadge(c)" class="hc-badge" :title="shareBadgeTitle(c)">{{ shareBadge(c) }}</span></div>
            <div class="hc-body">
              <div class="hc-name">{{ c.name }}</div>
              <div class="hc-desc">{{ c.description || t('(no description)') }}</div>
              <div class="hc-count">{{ tn('{n} items', c.record_count, '{n} item') }}</div>
            </div>
          </button>
        </div>
        </template>
        </template>
        <div v-else class="empty">
          <div class="big">🗂️</div>
          <p>{{ t('No collections yet.') }}<br>{{ t('Create one from “＋ New collection” on the left.') }}</p>
          <button type="button" class="btn primary ph-only" @click="openTemplatePicker">{{ t('＋ New collection') }}</button>
        </div>
      </div>

      <template v-else>
        <div class="listtoolbar">
          <div class="lt-top">
            <button type="button" class="lt-toggle" :class="{on: selectionMode}" @click="toggleSelectionMode" :title="t('Search, sort & bulk actions')">☰<span class="lt-lbl">{{ t('Search, sort & bulk actions') }}</span></button>
            <span class="lt-collname"><span v-if="shareBadge(current)" class="share-badge" :title="shareBadgeTitle(current)">{{ shareBadge(current) }}</span><span class="ic">{{ current.icon }}</span>{{ current.name }}</span>
            <span class="lt-count" v-if="records.length">{{ t('{shown} / {total} items', {shown: visibleRecords.length, total: records.length}) }}</span>
          </div>
          <div class="lt-tools" v-show="selectionMode">
          <div class="sr-box">
            <div class="sr-row">
              <input class="searchinput" v-model="search" @input="onSearchInput" :placeholder="t('🔍 Search in this collection')" />
              <label class="search-mode" :title="t('Treat the search text as a regular expression')"><input type="checkbox" v-model="searchRegex" @change="onSearchInput" /> {{ t('Regex') }}</label>
              <button v-if="searchRegex" type="button" class="rx-help-btn" :class="{on: showRegexHelp}" @click="showRegexHelp = !showRegexHelp" :title="t('Show usable regular-expression syntax')" :aria-expanded="showRegexHelp ? 'true' : 'false'">?</button>
              <span v-if="searchRegex && searchBad" class="rx-bad" role="alert" style="color:var(--danger);font-size:12px;white-space:nowrap">⚠️ {{ t('Invalid regular expression') }}</span>
              <label v-if="canEdit && !isLocked" class="replace-toggle" :title="t('Find & replace text across the matched records')"><input type="checkbox" v-model="replaceOn" /> {{ t('Replace') }}</label>
              <template v-if="canEdit && !isLocked && replaceOn">
                <input class="searchinput replaceinput" v-model="replaceWith" :placeholder="t('Replace with…')" />
                <span v-if="search" class="replace-info">{{ tn('{n} matched', records.length, '{n} matched') }}</span>
                <button class="btn sm sr-apply" :disabled="!search || replaceBusy" @click="applyReplace">{{ replaceBusy ? t('Replacing…') : t('Replace all') }}</button>
              </template>
            </div>
            <div v-if="searchRegex && showRegexHelp" class="rx-help">
              <div class="rx-help-hd">
                <span>{{ regexHelpPage === 1 ? t('Usable regular expressions') : t('Examples') }}</span>
                <span class="rx-pager">
                  <button type="button" class="rx-nav" :disabled="regexHelpPage === 1" @click="regexHelpPage = 1" :title="t('Previous')">‹</button>
                  <span class="rx-pg">{{ regexHelpPage }} / 2</span>
                  <button type="button" class="rx-nav" :disabled="regexHelpPage === 2" @click="regexHelpPage = 2" :title="t('Next')">›</button>
                </span>
              </div>
              <table class="rx-tbl">
                <tr v-for="row in (regexHelpPage === 1 ? regexHelpRows : regexExampleRows)" :key="row.p">
                  <td class="rx-p"><code>{{ row.p }}</code></td>
                  <td class="rx-d">{{ row.d }}</td>
                  <td class="rx-e"><code>{{ row.e }}</code></td>
                </tr>
              </table>
              <ul v-if="regexHelpPage === 1" class="rx-notes">
                <li>{{ t('Matching is case-sensitive. Put (?i) at the start of the pattern to ignore case.') }}</li>
                <li>{{ t('Unicode text such as Japanese is supported.') }}</li>
                <li>{{ t('In the replacement text, $1 $2 … insert the captured groups.') }}</li>
              </ul>
              <ul v-else class="rx-notes">
                <li>{{ t('The right column shows text that would match.') }}</li>
              </ul>
            </div>
          </div>
          <div class="lt-actions" :class="{picked: selectedIds.length}">
            <span class="selcount">{{ selectedIds.length ? tn('{n} selected', selectedIds.length, '{n} selected') : t('Select records') }}</span>
            <button class="btn sm ghost" @click="selectAll" :disabled="!records.length">{{ t('Select all') }}</button>
            <button class="btn sm ghost" :disabled="!selectedIds.length" @click="clearSelection">{{ t('Clear') }}</button>
            <span class="selspacer"></span>
            <span class="sortgroup" :title="t('Display order — only changes how records are shown here')">
              <span class="sortgroup-lbl">👁 {{ t('Sort') }}</span>
              <select class="sortselect" :value="normSort(current.record_sort)" @change="setSort($event.target.value)" :title="t('Display order — only changes how records are shown here')">
                <option value="created_asc">{{ t('Registration order (oldest first)') }}</option>
                <option value="created_desc">{{ t('Registration order (newest first)') }}</option>
                <option value="title_asc">{{ t('By name (character code, ascending)') }}</option>
                <option value="title_desc">{{ t('By name (character code, descending)') }}</option>
              </select>
            </span>
            <button v-if="canEdit && records.length>1" class="btn sm reorder-open" @click="openReorder" :title="t('Edit the saved registration order of the records (drag, or sort by up to 5 fields)')">⇅ {{ t('Edit saved order') }}</button>
            <button v-if="canEdit" class="btn sm" :disabled="!selectedIds.length" @click="duplicateInPlace" :title="t('Duplicate within this collection')">{{ t('Duplicate') }}</button>
            <button v-if="isOwner && !isLocked" class="btn sm" :disabled="!selectedIds.length" @click="openTransferBulk('copy')">{{ t('Copy to collection') }}</button>
            <button v-if="isOwner && !isLocked" class="btn sm" :disabled="!selectedIds.length" @click="openTransferBulk('move')">{{ t('Move to collection') }}</button>
            <button v-if="canDelete" class="btn sm danger" :disabled="!selectedIds.length" @click="openBulkDelete">{{ t('Delete') }}</button>
          </div>
          </div>
        </div>
        <div v-if="!records.length" class="empty">
          <div class="big">{{ current.icon }}</div>
          <p v-if="search">{{ t('No records match “{q}”', {q: search}) }}</p>
          <template v-else><p>{{ t('No records yet') }}</p><button class="btn primary" @click="openNewRecord">{{ t('＋ Add the first record') }}</button></template>
        </div>
        <template v-else>
          <!-- カード型 -->
          <div v-if="curView==='card'" class="rec-grid">
            <div v-for="r in visibleRecords" :key="r.id" class="rec-wrap card" :class="{sel: isSelected(r.id)}" @contextmenu="ctxRecord($event, r)">
              <input type="checkbox" class="rec-check" :checked="isSelected(r.id)" @change="toggleSelect(r.id)" />
              <button class="rec-copy" @click.stop="copyRecord(r)" :title="t('Copy the whole card')">⧉</button>
              <button class="rec-card" @click="openRecord(r)">
                <div class="rt">{{ r.title }}</div>
                <div class="rl"><span>{{ summary(r) }}</span></div>
              </button>
            </div>
          </div>
          <!-- リスト型（既定・detail/image からのフォールバック先） -->
          <div v-else-if="curView==='list'" class="rec-list">
            <div v-for="r in visibleRecords" :key="r.id" class="rec-wrap row" :class="{sel: isSelected(r.id)}" @contextmenu="ctxRecord($event, r)">
              <input type="checkbox" class="rec-check inline" :checked="isSelected(r.id)" @change="toggleSelect(r.id)" />
              <button class="rec-row" @click="openRecord(r)">
                <span class="rr-title">{{ r.title }}</span>
                <span class="rr-sub">{{ summary(r) }}</span>
                <span class="rr-chev">›</span>
              </button>
              <button class="rec-copy inline" @click.stop="copyRecord(r)" :title="t('Copy the whole card')">⧉</button>
            </div>
          </div>
          <!-- 表計算型（左端の項目を固定／2列目以降はドラッグで横スクロール） -->
          <div v-else-if="curView==='table'" class="rec-table-wrap" :class="{dragging: tableDrag.active}"
               @scroll="onScrollNearBottom"
               @pointerdown="tableDown" @pointermove="tableMove" @pointerup="tableUp" @pointercancel="tableUp">
            <table class="rec-table">
              <thead>
                <tr>
                  <th class="rt-frozen" :class="{'rt-keycol': tableFrozenCol && tableFrozenCol.keycol, 'rt-emptycol': tableFrozenCol && emptyColumnIds.has(tableFrozenCol.id)}"><label class="rt-fhead"><input type="checkbox" :checked="allSelected" @change="allSelected ? clearSelection() : selectAll()" /><span v-if="tableFrozenCol">{{ tableFrozenCol.label }}</span></label></th>
                  <th v-for="col in tableScrollCols" :key="col.id" :class="{'rt-keycol': col.keycol, 'rt-emptycol': emptyColumnIds.has(col.id)}">{{ col.label }}</th>
                  <th class="rt-actions"></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in visibleRecords" :key="r.id" :class="{sel: isSelected(r.id)}" @contextmenu="ctxRecord($event, r)">
                  <td class="rt-frozen" @contextmenu="ctxRecord($event, r, tableFrozenCol)">
                    <label class="rt-fcell" @click.stop><input type="checkbox" :checked="isSelected(r.id)" @change="toggleSelect(r.id)" /></label>
                    <span class="rt-fval" :class="{mono: tableFrozenCol && tableFrozenCol.secret, 'rt-keycol': tableFrozenCol && tableFrozenCol.keycol}" @click="openRecord(r)" :title="t('Edit')">
                      <img v-if="colImg(r, tableFrozenCol)" :src="colImg(r, tableFrozenCol)" class="rt-thumb" loading="lazy" />
                      <template v-else>{{ colText(r, tableFrozenCol) }}</template>
                    </span>
                  </td>
                  <td v-for="col in tableScrollCols" :key="col.id" :class="{mono: col.secret, 'rt-keycol': col.keycol}" @contextmenu="ctxRecord($event, r, col)">
                    <img v-if="colImg(r, col)" :src="colImg(r, col)" class="rt-thumb" loading="lazy" />
                    <span v-else>{{ colText(r, col) }}</span>
                  </td>
                  <td class="rt-actions" @click.stop><button class="rec-copy inline" @click="copyRecord(r)" :title="t('Copy the whole card')">⧉</button></td>
                </tr>
              </tbody>
            </table>
          </div>
          <!-- ノート形式（本体は「タイトル一覧｜内容」の2列。コレクション一覧＝左サイドバーが
               Notes のグループ列に相当し、全体で3ペインになる） -->
          <div v-else-if="curView==='note'" class="note-view" :class="{'has-sel': noteCur}">
            <div class="note-pane note-titles">
              <div class="note-list">
                <button v-for="r in visibleRecords" :key="r.id" type="button" class="note-titem" :class="{on: note.id===r.id}" @click="selNoteRec(r)" @contextmenu="ctxRecord($event, r)">
                  <span class="nt-title">{{ r.title }}</span>
                  <span class="nt-sub" v-if="summary(r)">{{ summary(r) }}</span>
                </button>
              </div>
            </div>
            <div class="note-pane note-content" :style="{'--rb-coll-color': current.color}">
              <template v-if="noteCur">
                <div class="note-chead">
                  <button type="button" class="btn sm ph-only nc-back" @click="noteBack">{{ t('← Back') }}</button>
                  <h3 class="nc-title">{{ noteCur.title }}</h3>
                  <div class="nc-acts">
                    <button type="button" class="btn sm" @click="copyRecord(noteCur)" :title="t('⧉ Copy all')">⧉</button>
                    <button v-if="isOwner && !isLocked" type="button" class="btn sm" @click="openTransfer(noteCur)" :title="t('↔ Move / Copy')">↔</button>
                    <button v-if="canEdit" type="button" class="btn sm" @click="ctxDuplicate(noteCur)" :title="t('Duplicate within this collection')">{{ t('Duplicate') }}</button>
                    <button v-if="canEdit" type="button" class="btn sm primary" @click="editRecord(noteCur)">{{ t('Edit') }}</button>
                    <button v-if="canDelete" type="button" class="btn sm danger" @click="deleteRecord(noteCur)">{{ t('Delete') }}</button>
                  </div>
                </div>
                <div class="note-cbody">
                  <div v-for="f in current.fields" :key="f.key" class="detail-row" v-show="(noteCur.data[f.key] != null && noteCur.data[f.key] !== '') || (f.secret && secretsMasked)">
                    <div class="dk">{{ f.label }}</div>
                    <div class="dv" v-if="f.type==='image' || f.type==='image_crop'"><img :src="imgUrl(noteCur.data[f.key])" class="imgpreview lg" /></div>
                    <div class="dv" v-else-if="f.type==='file'">
                      <span class="fa-ic">{{ fileIcon(noteCur.data[f.key]) }}</span>
                      <span class="val">{{ fileName(noteCur.data[f.key]) }}</span>
                      <button type="button" class="btn sm" @click="openAttachment(noteCur.data[f.key])">{{ t('Open') }}</button>
                      <button type="button" class="btn sm" @click="downloadAttachment(noteCur.data[f.key])" :title="t('Download')">⬇</button>
                    </div>
                    <div class="dv" v-else>
                      <a v-if="linkFor(f, noteCur.data[f.key])" class="val link" :href="linkFor(f, noteCur.data[f.key])" target="_blank" rel="noopener noreferrer">{{ displayVal(noteCur, f) }}</a>
                      <span v-else class="val" :class="{mono: f.secret}">{{ displayVal(noteCur, f) }}</span>
                      <button v-if="f.secret && !secretsMasked" type="button" class="icon-btn" @click="toggleReveal(f.key)">{{ reveal[f.key]?'🙈':'👁' }}</button>
                      <button v-if="f.type==='date' || f.type==='month' || isDateTime(f)" type="button" class="icon-btn" :disabled="!apps.calendar" :title="apps.calendar ? t('Add reminder') : t('The Calendar app is not enabled')" @click="addReminder(noteCur, f)">📅</button>
                      <button v-if="fieldHasMap(f) && noteCur.data[f.key]" type="button" class="icon-btn" :title="t('Open in map')" @click="openMap(noteCur.data[f.key])">🌐</button>
                      <button v-if="!(f.secret && secretsMasked)" type="button" class="icon-btn" @click="copyVal(f.secret ? openDecrypted[f.key] : noteCur.data[f.key])" :title="t('Copy')">⧉</button>
                      <span v-if="totpNow[f.key]" class="totp-now" :title="t('The one-time password for now')">🔢 <b class="mono">{{ totpNow[f.key].code }}</b> <small>{{ totpNow[f.key].remaining }}s</small><button type="button" class="icon-btn" @click="copyVal(totpNow[f.key].code)" :title="t('Copy the code')">⧉</button></span>
                    </div>
                  </div>
                </div>
              </template>
              <div v-else class="note-placeholder">
                <div class="big">📄</div>
                <p>{{ t('Select a record on the left to see its contents.') }}</p>
              </div>
            </div>
          </div>
        </template>
      </template>
    </div>
    <div v-if="current && records.length && curView!=='table' && curView!=='note'" class="scrollnav">
      <button class="scrollnav-btn" @click="scrollToTop" :title="t('To top')">▲</button>
      <button class="scrollnav-btn" @click="scrollToBottom" :title="t('To bottom')">▼</button>
    </div>
  </main>

  <!-- AI assistant (through AI-Hub) at the far right (the owner, 2026-10-04). Shut: a narrow
       strip with the name written downwards and a triangle pointing the way it opens; open, a
       column as wide as Settings says. It reads only what the browser sends, never a secret
       field, and changes nothing. -->
  <div class="rb-aibar" v-if="ai.show && !ai.open">
    <button type="button" class="hnd" @click="aiToggle" :title="t('Show') + ' — ' + t('AI assistant')"><span class="aw">◀</span><span class="an">▲</span></button>
    <span class="lb">{{ t('AI assistant') }}</span>
  </div>
  <section class="rb-ai" :class="{ 'is-drop': ai.drop }" v-if="ai.show && ai.open" :style="{ '--rb-ai-width': aiWidth() }"
    @dragover="aiDragOver" @dragleave="aiDragLeave" @drop="aiDrop">
    <!-- The edge between the work and the assistant (the owner, 2026-10-06): dragged, the
         column takes the width there and then and the work gives up the same; let go, the
         width is kept as Settings keeps it. A double click puts back the 500px it starts at;
         with the keyboard, ← and → move it 10px. -->
    <div class="rb-ai-grip" role="separator" aria-orientation="vertical" tabindex="0"
      :aria-valuenow="parseFloat(aiWidthNow())" :aria-valuemin="aiWidthU === '%' ? 15 : 240" :aria-valuemax="aiWidthU === '%' ? 60 : 1200" :aria-valuetext="aiWidthNow()"
      :title="t('Drag to change the width; double-click to reset')" :aria-label="t('Drag to change the width; double-click to reset')"
      @pointerdown="aiGripDown" @pointermove="aiGripMove" @pointerup="aiGripUp" @pointercancel="aiGripUp" @lostpointercapture="aiGripUp"
      @dblclick="aiGripReset" @keydown="aiGripKey"></div>
    <div class="rb-ai-head">
      <span class="ttl">{{ t('AI assistant') }}</span>
      <span class="grow"></span>
      <span class="model" v-if="ai.model" :title="ai.model">{{ ai.model }}</span>
      <!-- The conversation saved to Files as Markdown, as it stands or summed up by the AI
           (the owner, 2026-10-06): AI-Hub/RegiBase/ in the person's Files. -->
      <button type="button" class="rb-ai-ic" @click="aiSave(false)" :disabled="!ai.msgs.length || ai.busy || !!ai.saving" :title="t('Save the conversation')" :aria-label="t('Save the conversation')"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2.5h8l2 2v8.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-10a.5.5 0 0 1 .5-.5z"/><path d="M5.5 2.5v3h5v-3M5 13.5v-4h6v4"/></svg></button>
      <button type="button" class="rb-ai-ic" @click="aiSave(true)" :disabled="!ai.msgs.length || ai.busy || !!ai.saving || !ai.ready" :title="t('Sum up the conversation and save it')" :aria-label="t('Sum up the conversation and save it')"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3.5h10M3 6.5h10M3 9.5h6M3 12.5h4"/><path d="M11.5 10v4M9.5 12l2 2 2-2"/></svg></button>
      <button type="button" class="btn xs rb-ai-new" @click="aiClear" :disabled="ai.busy" :title="t('New conversation')" :aria-label="t('New conversation')">＋<span class="lb"> {{ t('New conversation') }}</span></button>
      <button type="button" class="hnd" @click="aiToggle" :title="t('Hide') + ' — ' + t('AI assistant')"><span class="aw">▶</span><span class="an">▼</span></button>
    </div>
    <div class="rb-ai-msgs" ref="aiMsgs">
      <p class="rb-ai-hint" v-if="!ai.msgs.length">{{ t('Ask how to use RegiBase, or to help find and organise your records. Secret fields such as passwords are never shown to the assistant.') }}</p>
      <p class="rb-ai-hint ai-by-key" v-if="!ai.msgs.length && ai.imagesOk">{{ t('You can also paste (Ctrl+V) or drop images here.') }}</p>
      <!-- Each message can be copied as it stands (the owner, 2026-10-06): the button shows while
           the pointer is on the message; images sent with a question are shown small above its words. -->
      <div class="rb-ai-msg" :class="m.role === 'user' ? 'is-user' : 'is-bot'" v-for="(m, i) in ai.msgs" :key="i"><div class="rb-ai-bubble"><div class="rb-ai-imgs" v-if="m.images && m.images.length"><img v-for="(im, k) in m.images" :key="k" :src="im.url" :alt="im.name" :title="im.name"></div>{{ m.text }}<div class="rb-ai-acts" v-if="m.actions && m.actions.length"><div class="rb-ai-acts-h">{{ t('What was actually done') }}</div><div class="rb-ai-act" v-for="(a, k) in m.actions" :key="k" :class="a.ok ? 'ok' : 'ng'"><span class="mk">{{ a.ok ? '✓' : '✗' }}</span> <span>{{ a.ok ? (a.report || aiToolLabel(a)) : aiToolLabel(a) }}</span><span v-if="!a.ok" class="ng-t"> （{{ t('Failed') }}）</span></div></div></div><button type="button" class="rb-ai-copy" v-if="m.text" :class="{ done: m.copied }" :title="t('Copy')" :aria-label="t('Copy')" @click="aiCopy(m)">{{ m.copied ? '✓' : '📋' }}<span class="rb-ai-copied" v-if="m.copied" role="status">{{ t('Copied') }}</span></button></div>
      <div class="rb-ai-msg is-bot" v-if="ai.busy"><div class="rb-ai-bubble is-busy">{{ t('Thinking…') }}</div></div>
      <p class="rb-ai-err" v-if="ai.error">{{ ai.error }}</p>
      <p class="rb-ai-note" v-if="ai.note" role="status">{{ ai.note }}</p>
      <p class="rb-ai-note" v-if="ai.saving" role="status">{{ ai.saving === 'summary' ? t('Summing up the conversation…') : t('Saving the conversation…') }}</p>
      <p class="rb-ai-saved" v-if="ai.saved" role="status">{{ t('Saved to {path}.', { path: ai.saved.path }) }}
        <a :href="ai.saved.url" target="_blank" rel="noopener">{{ t('Open in Files') }}</a></p>
    </div>
    <div class="rb-ai-foot">
      <!-- Images pasted (Ctrl+V) or dropped go with the next question: shown small here, × takes one off. -->
      <div class="rb-ai-att" v-if="ai.images.length || ai.attNote">
        <span class="rb-ai-thumb" v-for="(im, k) in ai.images" :key="im.id"><img :src="im.url" :alt="im.name" :title="im.name"><button type="button" :title="t('Remove image')" :aria-label="t('Remove image')" @click="aiUnattach(k)">×</button></span>
        <p class="rb-ai-attnote" v-if="ai.attNote" role="alert">{{ ai.attNote }}</p>
      </div>
      <!-- A finger has neither Ctrl+V nor anything to drop: this button asks the phone for its photos. -->
      <button type="button" class="rb-ai-photo" :class="{ wait: ai.adding }" v-if="ai.imagesOk" @click="$refs.aiFile.click()" :disabled="!ai.ready || ai.adding" :title="t('Add images')" :aria-label="t('Add images')"><svg viewBox="0 0 16 16" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.6"/><circle cx="5.4" cy="6.2" r="1.15"/><path d="M2.2 11.8l3.4-3.1 2.4 2.1 2.9-3 3 3"/></svg></button>
      <input type="file" ref="aiFile" v-if="ai.imagesOk" multiple accept="image/jpeg,image/png,image/gif,image/webp" style="display:none" @change="aiPicked">
      <textarea v-model="ai.input" rows="2" :placeholder="ai.ready ? t('Message to the assistant…') : aiNotReady()" :disabled="!ai.ready"
        @keydown="aiKey($event)" @paste="aiPaste" @compositionstart="ai.composing = true" @compositionend="ai.composing = false"></textarea>
      <button type="button" class="btn primary" @click="aiSend" :disabled="ai.busy || ai.adding || !ai.ready || (!ai.input.trim() && !ai.images.length)">{{ t('Send') }}</button>
    </div>
  </section>

  <!-- Template picker -->
  <div v-if="modal && modal.type==='template'" class="modal-mask">
    <div class="modal wide">
      <div class="modal-head"><h3>{{ t('New collection') }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <button class="btn block" style="margin-bottom:8px" @click="openPwImport">{{ t('🔑 Import passwords (KeePass, Bitwarden, LastPass, Chrome…)') }}</button>
        <button class="btn block" style="margin-bottom:8px" @click="openImport">{{ t('📥 Import from CSV / JSON file (auto-create fields)') }}</button>
        <button class="btn block" style="margin-bottom:8px" :disabled="!apps.contacts" :title="apps.contacts ? '' : t('The Contacts app is not enabled')" @click="openContactsImport">{{ t('📇 Import from Contacts') }}</button>
        <button class="btn block" style="margin-bottom:14px" :disabled="!apps.tables" :title="apps.tables ? '' : t('The Tables app is not enabled')" @click="openTablesImport">{{ t('📊 Import from Tables') }}</button>
        <div style="font-size:12px;color:var(--muted);margin-bottom:8px">{{ t('Or create from a template:') }}</div>
        <div v-if="templatesLoading && !templates.length" class="empty"><p>{{ t('Loading…') }}</p></div>
        <div v-else class="tpl-grid">
          <div v-for="tpl in templates" :key="tpl.key" class="tpl-card" :class="{disabled: busy}">
            <button type="button" class="tpl-main" :disabled="busy" @click="createFromTemplate(tpl)">
              <div class="th"><span class="ic">{{ tpl.icon }}</span><span class="tpl-name">{{ tpl.name }}</span><span v-if="tpl.custom" class="tpl-tag">{{ t('Custom') }}</span><span v-else-if="tpl.overridden" class="tpl-tag edited">{{ t('Edited') }}</span></div>
              <div class="td">{{ tpl.description }}</div>
            </button>
            <div class="tpl-actions">
              <button type="button" class="icon-btn" :title="t('Edit template')" @click.stop="openTemplateEditor(tpl)">✏️</button>
              <button v-if="tpl.custom" type="button" class="icon-btn" :title="t('Delete template')" @click.stop="deleteTemplate(tpl)">🗑</button>
              <button v-else-if="tpl.overridden" type="button" class="icon-btn" :title="t('Reset to default')" @click.stop="resetTemplate(tpl)">↺</button>
            </div>
          </div>
        </div>
      </div>
      <div class="modal-foot"><button class="btn" @click="modal=null">{{ t('Cancel') }}</button></div>
    </div>
  </div>

  <!-- Advice shown before a template with a guide (the AI templates) is used -->
  <div v-if="modal && modal.type==='tplGuide'" class="modal-mask">
    <div class="modal">
      <div class="modal-head"><h3>{{ modal.tpl.icon }} {{ modal.tpl.name }}</h3><button class="icon-btn" @click="modal={type:'template'}">✕</button></div>
      <div class="modal-body">
        <p style="margin-top:0">{{ t('Before you create it:') }}</p>
        <ul class="tpl-guide"><li v-for="(g, i) in modal.tpl.guide" :key="i" style="margin-bottom:6px">{{ g }}</li></ul>
        <p style="margin-bottom:0"><a :href="aiGuideUrl()" target="_blank" rel="noopener noreferrer">📖 {{ t('How to use RegiBase with AI') }}</a></p>
      </div>
      <div class="modal-foot"><button class="btn" @click="modal={type:'template'}">{{ t('← Back') }}</button><button class="btn primary" :disabled="busy" @click="createFromTemplate(modal.tpl, true)">{{ t('Create collection') }}</button></div>
    </div>
  </div>

  <!-- Record form -->
  <div v-if="modal && modal.type==='record'" class="modal-mask">
    <form class="modal" novalidate @submit.prevent="saveRecord">
      <div class="modal-head"><h3>{{ editingRecordId ? t('Edit record') : t('New record') }}</h3><button type="button" class="icon-btn" @click="closeRecordForm()">✕</button></div>
      <div class="modal-body">
        <div v-if="attachWarn" style="font-size:13px;background:color-mix(in srgb,var(--danger) 12%,transparent);color:var(--danger);padding:8px 10px;border-radius:8px;margin-bottom:12px">⚠️ {{ t('Please set a save folder for images and files in this collection’s settings.') }}</div>
        <div v-for="f in current.fields" :key="f.key" class="field">
          <label>{{ f.label }} <span v-if="f.required" class="req">*</span> <span v-if="f.secret" class="chip">{{ t('Secret') }}</span></label>
          <div v-if="editBroken[f.key]" style="font-size:12px;color:var(--danger);margin:2px 0 4px">⚠️ {{ t('This value could not be decrypted. It is kept as it is unless you type a new one.') }}</div>
          <textarea v-if="f.type==='textarea'" v-model="form[f.key]" :placeholder="f.placeholder||''" :maxlength="ruleMax(f)"></textarea>
          <select v-else-if="f.type==='select'" v-model="form[f.key]">
            <option value="">{{ t('— Select —') }}</option>
            <option v-for="o in f.options" :key="o" :value="o">{{ o }}</option>
          </select>
          <div v-else-if="f.type==='radio'" class="choice-field">
            <label v-for="o in f.options" :key="o" class="choice-opt"><input type="radio" :name="'r_'+f.key" :value="o" v-model="form[f.key]" /> <span>{{ o }}</span></label>
            <button v-if="form[f.key]" type="button" class="btn sm choice-clear" @click="form[f.key]=''">{{ t('Clear') }}</button>
          </div>
          <div v-else-if="f.type==='checkbox'" class="choice-field">
            <label v-for="o in f.options" :key="o" class="choice-opt"><input type="checkbox" :value="o" v-model="form[f.key]" /> <span>{{ o }}</span></label>
            <label v-for="o in cbOld(f)" :key="'old:'+o" class="choice-opt" :title="t('No longer one of the choices; kept as it was.')"><input type="checkbox" :value="o" v-model="form[f.key]" /> <span>{{ t('(old)') }} {{ o }}</span></label>
          </div>
          <div v-else-if="(f.type==='image' || f.type==='image_crop') && !isOwner" class="imgfield">
            <img v-if="form[f.key]" :src="imgUrl(form[f.key])" class="imgpreview" />
            <div class="hint">{{ t('Only the owner of the collection can change its attachments.') }}</div>
          </div>
          <div v-else-if="f.type==='image' || f.type==='image_crop'" class="imgfield">
            <div class="dropzone" :class="{over: dropKey===f.key}"
                 @dragover.prevent @dragenter.prevent="dropKey=f.key" @dragleave.prevent="onDropLeave(f.key)" @drop.prevent="onImageDrop($event, f)">
              <img v-if="form[f.key]" :src="imgUrl(form[f.key])" class="imgpreview" />
              <div v-else class="dropzone-hint"><span class="dz-ic">🖼</span>{{ t('Drag & drop an image here') }}<br>{{ f.type==='image_crop' ? t('or choose with the button below (will be cropped)') : t('or choose with the button below') }}</div>
            </div>
            <div class="imgactions">
              <button type="button" class="btn sm" @click="pickImageFromNc(f)">{{ t('📂 Choose file') }}</button>
              <label class="btn sm">{{ t('⬆ Upload') }}<input type="file" accept="image/*" style="display:none" @change="onImagePick($event, f)" /></label>
              <button v-if="form[f.key] && f.type==='image_crop'" type="button" class="btn sm" @click="recropCurrent(f)">{{ t('✂ Re-crop') }}</button>
              <button v-if="form[f.key]" type="button" class="btn sm danger" @click="form[f.key]=''">{{ t('Delete') }}</button>
            </div>
          </div>
          <div v-else-if="f.type==='file' && !isOwner" class="filefield">
            <div v-if="form[f.key]" class="fileattach">
              <span class="fa-ic">{{ fileIcon(form[f.key]) }}</span>
              <span class="fa-name">{{ fileName(form[f.key]) }}</span>
              <button type="button" class="btn sm" @click="downloadAttachment(form[f.key])" :title="t('Download')">⬇</button>
            </div>
            <div class="hint">{{ t('Only the owner of the collection can change its attachments.') }}</div>
          </div>
          <div v-else-if="f.type==='file'" class="filefield">
            <div v-if="form[f.key]" class="fileattach">
              <span class="fa-ic">{{ fileIcon(form[f.key]) }}</span>
              <span class="fa-name">{{ fileName(form[f.key]) }}</span>
              <button type="button" class="btn sm" @click="openAttachment(form[f.key])">{{ t('Open') }}</button>
              <button type="button" class="btn sm" @click="downloadAttachment(form[f.key])" :title="t('Download')">⬇</button>
              <button type="button" class="btn sm danger" @click="form[f.key]=''">{{ t('Delete') }}</button>
            </div>
            <template v-else>
              <div class="dropzone" :class="{over: dropKey===f.key}"
                   @dragover.prevent @dragenter.prevent="dropKey=f.key" @dragleave.prevent="onDropLeave(f.key)" @drop.prevent="onDocDrop($event, f)">
                <div class="dropzone-hint"><span class="dz-ic">📎</span>{{ t('Drag & drop PDF / Word / Excel / ODF') }}<br>{{ t('or choose and attach below') }}</div>
              </div>
              <div class="imgactions">
                <button type="button" class="btn sm" @click="pickDocFromNc(f)">{{ t('📂 Choose file') }}</button>
                <label class="btn sm">{{ t('⬆ Upload') }}<input type="file" accept=".pdf,.odt,.ods,.odp,.docx,.xlsx" style="display:none" @change="onDocPick($event, f)" /></label>
                <button type="button" class="btn sm" @click="openNotePicker(f)">{{ t('📝 Attach a note') }}</button>
              </div>
            </template>
          </div>
          <div v-else-if="isDateTime(f) && !f.secret" class="control">
            <input type="datetime-local" :step="f.type==='datetime_sec' ? 1 : 60" :value="dtIn(f, form[f.key])" @input="form[f.key] = dtOut(f, $event.target.value)" />
          </div>
          <div v-else class="control">
            <input :type="inputType(f)" :step="inputType(f)==='number' ? 'any' : null" :class="{'secret-mask': f.secret && !reveal[f.key]}" v-model="form[f.key]" :placeholder="(f.secret && secretsMasked) ? t('(hidden — not shared)') : (f.placeholder||'')" :readonly="(f.secret && secretsMasked) || f.key==='kp_uuid'" :title="f.key==='kp_uuid' ? t('The ID of the entry in KeePass. It is set by the import and used to refresh the collection.') : null" :autocomplete="f.secret?'off':''" autocorrect="off" autocapitalize="off" spellcheck="false" data-1p-ignore data-lpignore="true" data-bwignore data-form-type="other" :maxlength="ruleMax(f)" @input="longNum(f, $event.target.value)" />
            <button v-if="f.secret && !secretsMasked" type="button" class="icon-btn" @click.stop="openPwGen('record', f)" :title="t('Generate a password')">🎲</button>
            <button v-if="f.secret && !secretsMasked" type="button" class="icon-btn" @click="toggleReveal(f.key)">{{ reveal[f.key]?'🙈':'👁' }}</button>
          </div>
          <div v-if="ruleHint(f)" class="rule-hint">📏 {{ ruleHint(f) }}</div>
        </div>
      </div>
      <div class="modal-foot">
        <button v-if="editingRecordId" type="button" class="btn danger" @click="deleteRecord({id:editingRecordId})">{{ t('Delete') }}</button>
        <button v-if="false" type="button" class="btn" @click="openVersions(editingRecordId)">🕐 {{ t('Versions') }}</button>
        <button type="button" class="btn" @click="closeRecordForm()">{{ t('Cancel') }}</button>
        <button type="submit" class="btn primary" :disabled="recordSaving">{{ t('Save') }}</button>
      </div>
    </form>
  </div>

  <!-- Record detail -->
  <div v-if="modal && modal.type==='detail'" class="modal-mask" @click.self="modal=null">
    <div class="modal">
      <div class="modal-head"><h3>{{ modal.rec.title }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <div v-for="f in current.fields" :key="f.key" class="detail-row" v-show="(modal.rec.data[f.key] != null && modal.rec.data[f.key] !== '') || (f.secret && secretsMasked)">
          <div class="dk">{{ f.label }}</div>
          <div class="dv" v-if="f.type==='image' || f.type==='image_crop'"><img :src="imgUrl(modal.rec.data[f.key])" class="imgpreview lg" /></div>
          <div class="dv" v-else-if="f.type==='file'">
            <span class="fa-ic">{{ fileIcon(modal.rec.data[f.key]) }}</span>
            <span class="val">{{ fileName(modal.rec.data[f.key]) }}</span>
            <button class="btn sm" @click="openAttachment(modal.rec.data[f.key])">{{ t('Open') }}</button>
            <button class="btn sm" @click="downloadAttachment(modal.rec.data[f.key])" :title="t('Download')">⬇</button>
          </div>
          <div class="dv" v-else>
            <a v-if="linkFor(f, modal.rec.data[f.key])" class="val link" :href="linkFor(f, modal.rec.data[f.key])" target="_blank" rel="noopener noreferrer">{{ displayVal(modal.rec, f) }}</a>
            <span v-else class="val" :class="{mono: f.secret}">{{ displayVal(modal.rec, f) }}</span>
            <button v-if="f.secret && !secretsMasked" class="icon-btn" @click="toggleReveal(f.key)">{{ reveal[f.key]?'🙈':'👁' }}</button>
            <button v-if="f.type==='date' || f.type==='month' || isDateTime(f)" type="button" class="icon-btn" :disabled="!apps.calendar" :title="apps.calendar ? t('Add reminder') : t('The Calendar app is not enabled')" @click="addReminder(modal.rec, f)">📅</button>
            <button v-if="fieldHasMap(f) && modal.rec.data[f.key]" type="button" class="icon-btn" :title="t('Open in map')" @click="openMap(modal.rec.data[f.key])">🌐</button>
            <button v-if="!(f.secret && secretsMasked)" class="icon-btn" @click="copyVal(f.secret ? openDecrypted[f.key] : modal.rec.data[f.key])" :title="t('Copy')">⧉</button>
            <span v-if="totpNow[f.key]" class="totp-now" :title="t('The one-time password for now')">🔢 <b class="mono">{{ totpNow[f.key].code }}</b> <small>{{ totpNow[f.key].remaining }}s</small><button type="button" class="icon-btn" @click="copyVal(totpNow[f.key].code)" :title="t('Copy the code')">⧉</button></span>
          </div>
        </div>
      </div>
      <div class="modal-foot">
        <button v-if="canDelete" class="btn danger" @click="deleteRecord(modal.rec)">{{ t('Delete') }}</button>
        <button class="btn" @click="copyRecord(modal.rec)">{{ t('⧉ Copy all') }}</button>
        <button v-if="isOwner && !isLocked" class="btn" @click="openTransfer(modal.rec)">{{ t('↔ Move / Copy') }}</button>
        <button v-if="canEdit" class="btn" @click="ctxDuplicate(modal.rec)" :title="t('Duplicate within this collection')">{{ t('Duplicate') }}</button>
        <button v-if="false" class="btn" @click="openVersions(modal.rec.id)">🕐 {{ t('Versions') }}</button>
        <button v-if="canEdit" class="btn primary" @click="editRecord(modal.rec)">{{ t('Edit') }}</button>
      </div>
    </div>
  </div>

  <!-- Versions kept beside a record. Floats above the record/detail modal. -->
  <div v-if="vers.open" class="modal-mask cropper-mask" @click.self="vers.open=false">
    <div class="modal sm">
      <div class="modal-head"><h3>{{ t('Versions of “{name}”', {name: vers.title}) }}</h3><button class="icon-btn" @click="vers.open=false">✕</button></div>
      <div class="modal-body">
        <p v-if="!vers.list.length" style="font-size:13px;color:var(--muted)">{{ t('None yet. One is kept each time the record is edited, if versions are switched on in the settings.') }}</p>
        <ol v-else class="ver-list">
          <li v-for="v in vers.list" :key="v.number" style="display:flex;align-items:center;gap:10px;padding:6px 0;border-bottom:1px solid var(--border)">
            <span style="font-family:monospace;color:var(--muted)">#{{ String(v.number).padStart(2,'0') }}</span>
            <span style="flex:1;font-size:13px">{{ fmtHistTime(v.created_at) }}</span>
            <span style="font-size:12px;color:var(--muted)">{{ v.size }} B</span>
            <button type="button" class="btn sm" @click="restoreVersion(v.number)">{{ t('Put this one back') }}</button>
          </li>
        </ol>
        <p style="font-size:12px;color:var(--muted);margin-top:10px">{{ t('Putting a version back keeps what is there now as a version of its own, so it can be undone the same way.') }}</p>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn primary" @click="vers.open=false">{{ t('Done') }}</button>
      </div>
    </div>
  </div>

  <!-- Schema editor -->
  <div v-if="modal && modal.type==='schema'" class="modal-mask">
    <div class="modal wide schema-editor">
      <div class="modal-head"><h3>{{ schemaMode==='template' ? (tplEdit.row_id || tplEdit.builtin_key ? t('✏️ Edit template') : t('⭐ New template')) : t('🧩 Edit collection') }}</h3><button class="icon-btn" @click="closeSchemaEditor">✕</button></div>
      <div class="modal-body" ref="schemaBody" @dragover="onSchemaAutoScroll($event)">
        <div v-if="schemaMode==='template'" class="tpl-meta">
          <div class="field-row">
            <div class="field"><label>🏷️ {{ t('Template name') }}</label><input v-model="tplEdit.name" /></div>
            <div class="field" style="max-width:120px"><label>🎨 {{ t('Color') }}</label><input type="color" v-model="tplEdit.color" style="height:44px;padding:4px;width:100%" /></div>
          </div>
          <div class="field-row">
            <div class="field" style="max-width:190px"><label>😀 {{ t('Icon') }}</label>
              <div class="iconpick-head">
                <button type="button" class="iconpick-cur" :class="{open: iconPickerOpen && iconTarget==='tplEdit'}" @click.stop="openIconPicker('tplEdit')" :title="t('Click to choose an icon')">{{ tplEdit.icon || '🗂️' }}</button>
                <input v-model="tplEdit.icon" maxlength="16" :placeholder="t('Emoji')" />
              </div>
            </div>
            <div class="field"><label>📝 {{ t('Description') }}</label><input v-model="tplEdit.description" /></div>
          </div>
        </div>
        <p v-if="schemaMode!=='template'" style="color:var(--muted);font-size:13px;margin-top:0">{{ t('※ Here you edit this collection\'s input form — the fields records are entered into. It does not change the records already saved.') }}</p>
        <p style="color:var(--muted);font-size:13px;margin-top:0">{{ t('The fields you create here become the input form. 🏷️ Emphasis marks the field(s) used as the record\'s name — shown as the record title in lists, cards and details, and used for name sorting. Tick more than one to combine them (e.g. first name + last name), joined in field order; the emphasized values are shown in bold.') }}</p>
        <div v-if="schemaMode!=='template'" class="concat-help">
          <div style="font-size:13px;color:var(--muted)">🔗 {{ t('Concatenate with: on a field, pick the next field to show combined with it, and the character to put between them — chain them (A→B→C) for a 3-way combine (e.g. Last name → First name → “Yamada Taro”). This only changes how records are shown in lists/table; the stored data is not merged.') }}</div>
        </div>
        <div v-for="(f,i) in schemaFields" :key="f._uid" class="schema-row sortable" :class="{dragover: dragOverIndex===i, dragging: dragIndex===i}" @dragover.prevent="onFieldDragOver(i)" @drop.prevent="onFieldDrop(i)" @dragleave="onFieldDragLeave(i)">
          <span class="drag-handle" draggable="true" @dragstart="onFieldDragStart(i, $event)" @dragend="onFieldDragEnd" :title="t('Drag to reorder')">⠿</span>
          <input v-model="f.label" :class="{'field-required-empty': !(f.label||'').trim()}" :placeholder="t('Display name (required)')" />
          <select v-model="f.type">
            <option value="text">{{ t('Text') }}</option>
            <option value="textarea">{{ t('Multi-line text') }}</option>
            <option value="password">{{ t('Password') }}</option>
            <option value="number">{{ t('Numeric') }}</option>
            <option value="date">{{ t('Date') }}</option>
            <option value="month">{{ t('Year/Month') }}</option>
            <option value="datetime">{{ t('Date and time') }}</option>
            <option value="datetime_sec">{{ t('Date and time (with seconds)') }}</option>
            <option value="email">{{ t('Email') }}</option>
            <option value="url">URL</option>
            <option value="tel">{{ t('Phone number') }}</option>
            <option value="address">{{ t('Address (map link)') }}</option>
            <option value="select">{{ t('Choices (dropdown)') }}</option>
            <option value="radio">{{ t('Choices (radio, single)') }}</option>
            <option value="checkbox">{{ t('Choices (checkboxes, multiple)') }}</option>
            <option value="image">{{ t('Image (as-is / resize)') }}</option>
            <option value="image_crop">{{ t('Image (crop)') }}</option>
            <option value="file">{{ t('File attachment (PDF/Word/Excel/ODF, notes)') }}</option>
          </select>
          <div style="display:flex;gap:4px;justify-content:flex-end">
            <button type="button" class="icon-btn row-step" :disabled="i===0" :aria-label="t('Move up')" :title="t('Move up')" @click="stepRow('field', i, -1, $event)">▲</button><button type="button" class="icon-btn row-step" :disabled="i===schemaFields.length-1" :aria-label="t('Move down')" :title="t('Move down')" @click="stepRow('field', i, 1, $event)">▼</button>
            <button class="icon-btn" @click="removeSchemaField(i)" :title="t('Delete')">🗑</button>
          </div>
          <textarea v-if="f.type==='select'||f.type==='radio'||f.type==='checkbox'" v-model="f.options" :placeholder="t('Enter choices, one per line')" style="grid-column:1/-1;min-height:56px"></textarea>
          <div v-if="f.type==='image'" class="imgcfg">
            <label class="cfg"><input type="checkbox" v-model="f._orig" /> {{ t('Save at original size (no processing)') }}</label>
            <label class="cfg" v-if="!f._orig">{{ t('Max size') }} <input type="number" min="200" max="6000" step="100" v-model.number="f._max" /> px</label>
            <label class="cfg" v-if="!f._orig">{{ t('Save format') }}
              <select v-model="f._format">
                <option value="jpeg">{{ t('JPEG (lightweight)') }}</option>
                <option value="png">{{ t('PNG (high quality, transparency)') }}</option>
                <option value="webp">{{ t('WebP (high compression)') }}</option>
              </select>
            </label>
          </div>
          <div v-else-if="f.type==='image_crop'" class="imgcfg">
            <label class="cfg">{{ t('Ratio') }}
              <select v-model="f._ratio">
                <option value="1:1">{{ t('1:1 (square, portrait)') }}</option>
                <option value="3:4">{{ t('3:4 (portrait)') }}</option>
                <option value="4:3">{{ t('4:3 (landscape)') }}</option>
                <option value="16:9">{{ t('16:9 (wide)') }}</option>
                <option value="free">{{ t('Free') }}</option>
              </select>
            </label>
            <label class="cfg">{{ t('Output width') }} <input type="number" min="100" max="4000" step="50" v-model.number="f._out" /> px</label>
            <label class="cfg">{{ t('Save format') }}
              <select v-model="f._format">
                <option value="jpeg">{{ t('JPEG (lightweight)') }}</option>
                <option value="png">{{ t('PNG (high quality, transparency)') }}</option>
                <option value="webp">{{ t('WebP (high compression)') }}</option>
              </select>
            </label>
          </div>
          <div v-if="ruleTypes.includes(f.type)" class="imgcfg">
            <label class="cfg">{{ t('Character type') }}
              <select v-model="f._charset">
                <option value="none">{{ t('No restriction') }}</option>
                <option value="digits">{{ t('Digits only (0-9)') }}</option>
                <option value="alnum">{{ t('Alphanumeric') }}</option>
                <option value="alpha">{{ t('Letters') }}</option>
                <option value="hex">{{ t('Hexadecimal') }}</option>
                <option value="ascii">{{ t('ASCII (incl. symbols)') }}</option>
                <option value="phone">{{ t('Phone number (digits, +-() )') }}</option>
                <option value="custom">{{ t('Custom (regex)') }}</option>
              </select>
            </label>
            <label class="cfg" v-if="f._charset==='custom'">{{ t('Pattern') }} <input v-model="f._pattern" :placeholder="t('e.g. [0-9]{3}-[0-9]{4}')" style="min-width:150px" /> <button type="button" class="icon-btn" @click.prevent="f._rxHelp = !f._rxHelp" :title="t('Pattern help')">?</button></label>
            <div v-if="f._charset==='custom' && patternError(f._pattern)" style="grid-column:1/-1;font-size:12px;color:var(--danger)">⚠️ {{ t('This pattern cannot be used:') }} {{ patternError(f._pattern) }}</div>
            <div v-if="f._charset==='custom' && f._rxHelp" class="rx-help" style="grid-column:1/-1;font-size:12px;border:1px solid var(--border,#ccc);border-radius:8px;padding:8px 10px;margin:4px 0">
              <table style="width:100%;border-collapse:collapse">
                <tr><th style="text-align:left">{{ t('Use') }}</th><th style="text-align:left">{{ t('Pattern') }}</th><th style="text-align:left">{{ t('Matches') }}</th><th style="text-align:left">{{ t('Does not match') }}</th></tr>
                <tr v-for="x in patternExamples" :key="x.p"><td>{{ t(x.use) }}</td><td><code style="cursor:pointer" @click="f._pattern = x.p" :title="t('Use this pattern')">{{ x.p }}</code></td><td><code>{{ x.ok }}</code></td><td><code>{{ x.ng }}</code></td></tr>
              </table>
              <ul style="margin:6px 0 4px 18px;padding:0">
                <li>{{ t('The whole value has to match (no need to write ^ or $).') }}</li>
                <li>{{ t('Upper and lower case are told apart; (?i) cannot be used.') }}</li>
                <li>{{ t('To allow "-" itself, put it last inside [ ].') }}</li>
                <li>{{ t('Patterns are JavaScript regular expressions.') }}</li>
              </ul>
              <label>{{ t('Try it') }} <input v-model="f._rxTry" style="min-width:150px" /></label>
              <span v-if="f._rxTry !== undefined && f._rxTry !== '' && !patternError(f._pattern)" :style="{color: patternTry(f._pattern, f._rxTry) ? 'var(--success,#16a34a)' : 'var(--danger)'}"> {{ patternTry(f._pattern, f._rxTry) ? '✓ ' + t('Matches') : '✗ ' + t('Does not match') }}</span>
            </div>
            <label class="cfg">{{ t('Min') }} <input type="number" min="0" max="9999" v-model.number="f._rmin" style="width:66px" /> {{ t('chars') }}</label>
            <label class="cfg">{{ t('Max') }} <input type="number" min="0" max="99999" v-model.number="f._rmax" style="width:74px" /> {{ t('chars') }}</label>
          </div>
          <div class="flags">
            <label><input type="checkbox" :checked="f.is_title" @change="setTitleField(i)" /> {{ t('🏷️ Emphasis') }}</label>
            <label><input type="checkbox" v-model="f.required" /> {{ t('Required') }}</label>
            <label><input type="checkbox" v-model="f.secret" /> {{ t('Secret (masked)') }}</label>
            <span v-if="!f.is_title && !f.secret && f.type!=='image' && f.type!=='image_crop' && f.type!=='file' && !concatSourceLabel(f)" class="show-flags">{{ t('Show in') }}:
              <label><input type="checkbox" v-model="f.list_show" /> {{ t('List') }}</label>
              <label><input type="checkbox" v-model="f.table_show" /> {{ t('Table') }}</label>
              <label><input type="checkbox" v-model="f.card_show" /> {{ t('Cards') }}</label>
            </span>
            <span v-if="concatSourceLabel(f)" class="concat-base">🔗 {{ t('Concatenated from') }}: {{ concatSourceLabel(f) }}</span>
            <label>🔗 {{ t('Concatenate with') }} <select :value="f._cnext||0" @change="f._cnext = Number($event.target.value)"><option :value="0">{{ t('Do not concatenate') }}</option><template v-for="g in concatTargets(f)" :key="g._uid"><option :value="g._uid">{{ g.label }}</option></template></select></label>
            <label v-if="f._cnext" class="concat-sep-inline">{{ t('Separator') }} <select v-model="f._csep"><option value="none">{{ t('None') }}</option><option value="space">{{ t('Half-width space') }}</option><option v-if="isCjkUi || f._csep==='fullspace'" value="fullspace">{{ t('Full-width space') }}</option><option value="custom">{{ t('Custom symbol') }}</option><option value="paren">{{ t('Half-width parentheses ( )') }}</option><option v-if="isCjkUi || f._csep==='parenfull'" value="parenfull">{{ t('Full-width parentheses （ ）') }}</option></select><input v-if="f._csep==='custom'" v-model="f._csepChar" maxlength="4" :placeholder="t('e.g. / , -')" style="width:70px;margin-left:4px" /></label>
            <span v-if="schemaMode !== 'template'" class="field-fill" :title="t('Records with data / total records')">{{ fieldFill(f) }}</span>
          </div>
        </div>
        <button class="btn block" @click="addSchemaField">{{ t('＋ Add field') }}</button>
      </div>
      <div class="modal-foot">
        <button class="btn" @click="closeSchemaEditor">{{ t('Cancel') }}</button>
        <button v-if="schemaMode==='template'" class="btn primary" @click="saveTemplate">{{ t('Save template') }}</button>
        <button v-else class="btn primary" @click="saveSchema">{{ t('Save fields') }}</button>
      </div>
    </div>
  </div>

  <!-- Duplicate collection -->
  <div v-if="modal && modal.type==='duplicate'" class="modal-mask">
    <div class="modal sm">
      <div class="modal-head"><h3>{{ t('📄 Duplicate collection') }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <div class="field"><label>🏷️ {{ t('New name') }}</label><input v-model="dupForm.name" /></div>
        <label class="dup-check"><input type="checkbox" v-model="dupForm.withRecords" /> {{ t('Also duplicate the records (data)') }}</label>
        <div style="font-size:12px;color:var(--muted);margin-top:6px">{{ t('Unchecked: an empty copy with the same fields. Checked: also copies every record and its attachments.') }}</div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" @click="modal=null">{{ t('Cancel') }}</button>
        <button type="button" class="btn primary" :disabled="dupForm.busy || !dupForm.name.trim()" @click="commitDuplicate">{{ t('Duplicate') }}</button>
      </div>
    </div>
  </div>

  <!-- Reorder records (registration order) -->
  <div v-if="modal && modal.type==='reorder'" class="modal-mask">
    <div class="modal wide">
      <div class="modal-head"><h3>{{ t('⇅ Edit the saved record order') }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <p style="color:var(--muted);font-size:13px;margin-top:0">{{ t('This rewrites the records’ saved registration order (not just the on-screen view). Sort by up to 5 fields, and/or drag rows by hand. The result is what you’ll see in “Registration order”.') }}</p>
        <div v-if="reorderFields.length" class="reorder-byfield">
          <div class="reorder-byfield-head">{{ t('Sort by fields (top = highest priority)') }}</div>
          <div v-for="(k,ki) in reorder.keys" :key="ki" class="reorder-keyrow">
            <span class="reorder-keynum">{{ ki + 1 }}</span>
            <select v-model="k.field" class="reorder-keysel">
              <option value="">{{ t('— none —') }}</option>
              <option v-for="f in reorderFields" :key="f.key" :value="f.key">{{ f.label }}</option>
            </select>
            <select v-model="k.dir" class="reorder-keydir">
              <option value="asc">{{ t('Ascending') }}</option>
              <option value="desc">{{ t('Descending') }}</option>
            </select>
            <button type="button" class="icon-btn" v-if="reorder.keys.length>1" @click="removeReorderKey(ki)" :title="t('Remove')">✕</button>
          </div>
          <div class="reorder-byfield-actions">
            <button type="button" class="btn sm ghost" v-if="reorder.keys.length<5" @click="addReorderKey">＋ {{ t('Add a sort key') }}</button>
            <button type="button" class="btn sm" :disabled="!reorder.keys.some(k=>k.field)" @click="applyReorderSort">↕ {{ t('Sort now') }}</button>
          </div>
        </div>
        <div class="reorder-listhead">{{ tn('Order preview ({n} records) — drag to fine-tune', reorder.list.length, 'Order preview ({n} record) — drag to fine-tune') }}</div>
        <div class="reorder-list">
          <div v-for="(r,i) in reorder.list" :key="r.id" class="reorder-row" :class="{dragover: reorder.over===i, dragging: reorder.from===i}" @dragover.prevent="rDragOver(i)" @drop.prevent="rDrop(i)" @dragleave="rDragLeave(i)">
            <span class="drag-handle" draggable="true" @dragstart="rDragStart(i, $event)" @dragend="rDragEnd" :title="t('Drag to reorder')">⠿</span>
            <span class="reorder-num">{{ i + 1 }}</span>
            <span class="reorder-cell">
              <span class="reorder-title">{{ reorderTitle(r) }}</span>
              <span class="reorder-sub" v-if="reorderRowSummary(r)">{{ reorderRowSummary(r) }}</span>
            </span>
            <button type="button" class="icon-btn row-step" :disabled="i===0" :aria-label="t('Move up')" :title="t('Move up')" @click="stepRow('record', i, -1, $event)">▲</button><button type="button" class="icon-btn row-step" :disabled="i===reorder.list.length-1" :aria-label="t('Move down')" :title="t('Move down')" @click="stepRow('record', i, 1, $event)">▼</button>
          </div>
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" @click="modal=null">{{ t('Cancel') }}</button>
        <button type="button" class="btn primary" :disabled="reorder.busy" @click="saveReorder">{{ t('Save order') }}</button>
      </div>
    </div>
  </div>

  <!-- A category: name, icon, note, secret (owner, 2026-11-07) -->
  <div v-if="modal && modal.type==='catEdit'" class="modal-mask">
    <div class="modal">
      <div class="modal-head"><h3>📂 {{ catForm.from ? t('Edit category') : t('New category') }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body settings-body">
        <div class="field-row">
          <div class="field"><label>🏷️ {{ t('Category name') }}</label><input v-model="catForm.name" maxlength="60" @keyup.enter="saveCategoryEdit" /></div>
          <div class="field" style="max-width:190px"><label>😀 {{ t('Icon') }}</label>
            <div class="iconpick-head">
              <button type="button" class="iconpick-cur" :class="{open: iconPickerOpen && iconTarget==='catForm'}" @click.stop="openIconPicker('catForm')" :title="t('Click to choose an icon')">{{ catForm.icon || '📂' }}</button>
              <input v-model="catForm.icon" maxlength="16" :placeholder="t('Emoji')" />
            </div>
          </div>
        </div>
        <div class="field"><label>📝 {{ t('Remarks') }}</label><textarea v-model="catForm.note" maxlength="1000" :placeholder="t('What this category is for (shown on the home screen and when pointing at its heading)')"></textarea></div>
        <div class="field">
          <label class="lock-toggle" style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input type="checkbox" v-model="catForm.secret" style="width:18px;height:18px" />
            <span>🕶️ {{ t('Make this category secret') }}</span>
          </label>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('When on, this category and its collections are hidden from the list. Use the “Secret toggle” button and enter its 6-digit key to show them for that session. The same key as a secret collection shows both.') }}</div>
          <div v-if="catForm.secret" class="field" style="margin-top:8px">
            <label>🔢 {{ t('6-digit secret key') }}</label>
            <input v-model="catForm.pin" inputmode="numeric" autocomplete="off" autocorrect="off" spellcheck="false" data-1p-ignore data-lpignore="true" maxlength="6"
              @input="catForm.pin = (catForm.pin || '').replace(/\\D/g, '').slice(0, 6)"
              :placeholder="catForm.hadSecret ? t('Enter a new 6-digit key (leave blank to keep the current one)') : t('Set a 6-digit key (numbers only)')" />
          </div>
        </div>
        <div v-if="catForm.err" class="share-err">{{ catForm.err }}</div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" @click="modal=null">{{ t('Cancel') }}</button>
        <button type="button" class="btn primary" :disabled="catForm.busy" @click="saveCategoryEdit">{{ t('Save') }}</button>
      </div>
    </div>
  </div>

  <!-- The category of a collection in the list (owner, 2026-11-07) -->
  <div v-if="modal && modal.type==='category'" class="modal-mask" @click.self="modal=null">
    <div class="modal sm">
      <div class="modal-head"><h3>📂 {{ t('Category') }} — {{ modal.name }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <div class="field">
          <label>{{ t('Category name') }}</label>
          <input v-model="modal.cat" list="rb-cat-names" maxlength="60" :placeholder="t('Uncategorized')" @keyup.enter="saveCategoryModal" autofocus />
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('Choose a category below or type a new name. Leave it blank for Uncategorized.') }}</div>
        </div>
        <div class="cat-picks">
          <button type="button" class="btn sm" :class="{primary: !modal.cat}" @click="modal.cat = ''">📥 {{ t('Uncategorized') }}</button>
          <button v-for="n in categoryNames" :key="n" type="button" class="btn sm" :class="{primary: modal.cat === n}" @click="modal.cat = n">📂 {{ n }}</button>
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" @click="modal=null">{{ t('Cancel') }}</button>
        <button type="button" class="btn primary" @click="saveCategoryModal">{{ t('Save') }}</button>
      </div>
    </div>
  </div>

  <!-- Collection settings -->
  <div v-if="modal && modal.type==='collSettings'" class="modal-mask">
    <div class="modal coll-settings">
      <div class="modal-head"><h3>{{ t('⚙️ Collection settings') }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body settings-body">
        <div v-if="!isOwner" class="share-note">{{ shareAccessNote }}</div>
        <div v-if="collTabs.length > 1" class="set-tabs" role="tablist">
          <button v-for="s in collTabs" :key="s.id" type="button" class="set-tab" :class="{active: collTab === s.id}" role="tab" :aria-selected="collTab === s.id ? 'true' : 'false'" :title="t(s.label)" @click="collTab = s.id"><span class="ic">{{ s.icon }}</span>{{ t(s.label) }}</button>
        </div>

        <section v-if="canSettings" v-show="collTab === 'basic'">
        <div class="field"><label>🏷️ {{ t('Name') }}</label><input v-model="collForm.name" /></div>
        <div class="field">
          <label>📂 {{ t('Category') }}</label>
          <input v-model="collCat" list="rb-cat-names" maxlength="60" :placeholder="t('Uncategorized')" />
          <div class="cat-picks" style="margin-top:6px">
            <button type="button" class="btn sm" :class="{primary: !collCat}" @click="collCat = ''">📥 {{ t('Uncategorized') }}</button>
            <button v-for="n in categoryNames" :key="n" type="button" class="btn sm" :class="{primary: collCat === n}" @click="collCat = n">📂 {{ n }}</button>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('Choose a category above or type a new name. Leave it blank for Uncategorized. The list on the left shows the collections by category.') }}</div>
        </div>
        <div class="field"><label>📝 {{ t('Description') }}</label><textarea v-model="collForm.description" :placeholder="t('Description of this collection (shown on the home screen card)')"></textarea></div>
        <div class="field-row">
        <div class="field"><label>🎨 {{ t('Color') }}</label><input type="color" v-model="collForm.color" style="height:44px;padding:4px;width:100%" /></div>
        <div class="field">
          <label>😀 {{ t('Icon') }}</label>
          <div class="iconpick-head">
            <button type="button" class="iconpick-cur" :class="{open: iconPickerOpen && iconTarget==='collForm'}" @click.stop="openIconPicker('collForm')" :title="t('Click to choose an icon')">{{ collForm.icon || '🗂️' }}</button>
            <input v-model="collForm.icon" maxlength="16" :placeholder="t('Emoji')" />
          </div>
        </div>
        </div>

        <div class="field">
          <label>📁 {{ t('Attachment folder (this collection)') }}</label>
          <div style="display:flex;gap:8px;align-items:center">
            <input v-model="collForm.files_folder" :placeholder="t('e.g. RegiBase/Cards')" spellcheck="false" autocorrect="off" autocapitalize="off" style="flex:1;min-width:0" />
            <button type="button" class="btn sm" @click="openFolderPicker()">📁 {{ t('Browse…') }}</button>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('Folder (under Files) where this collection’s images and files are saved. Type a path or use Browse. Default: RegiBase/collection name. If left blank, editing a record warns you to set it.') }}</div>
        </div>
        <div class="field">
          <label>🌐 {{ t('Map service (this collection)') }}</label>
          <select v-model="collForm.map_provider">
            <option value="">{{ t('Default (Google Maps)') }}</option>
            <option value="google">{{ t('Google Maps') }}</option>
            <option value="yahoo">{{ t('Yahoo! Maps (Japan)') }}</option>
            <option value="osm">{{ t('OpenStreetMap') }}</option>
            <option value="apple">{{ t('Apple Maps') }}</option>
            <option value="bing">{{ t('Bing Maps') }}</option>
          </select>
        </div>

        </section>

        <section v-if="isOwner" v-show="collTab === 'protect'">
        <div v-if="isOwner" class="field">
          <label class="lock-toggle" style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input type="checkbox" v-model="collForm.locked" style="width:18px;height:18px" />
            <span>🔒 {{ t('Edit lock (view only)') }}</span>
          </label>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('When on, this collection is view-only: records and fields cannot be added, edited or deleted. A 🔒 mark appears in the collection list. Turn it off here to edit again.') }}</div>
        </div>

        <div v-if="isOwner" class="field">
          <label class="lock-toggle" style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input type="checkbox" v-model="collForm.secret" style="width:18px;height:18px" />
            <span>🕶️ {{ t('Make this collection secret') }}</span>
          </label>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('When on, this collection is hidden from the list. Use the “Secret toggle” button under “＋ New collection”, enter its 6-digit key, and it appears again for that session only.') }}</div>
          <div v-if="collForm.secret" class="field" style="margin-top:8px">
            <label>🔢 {{ t('6-digit secret key') }}</label>
            <input v-model="collForm.secret_pin" inputmode="numeric" autocomplete="off" autocorrect="off" spellcheck="false" data-1p-ignore data-lpignore="true" maxlength="6"
              @input="collForm.secret_pin = (collForm.secret_pin || '').replace(/\\D/g, '').slice(0, 6)"
              :placeholder="current.secret ? t('Enter a new 6-digit key (leave blank to keep the current one)') : t('Set a 6-digit key (numbers only)')" />
          </div>
        </div>

        </section>

        <section v-if="isOwner" v-show="collTab === 'share'" class="share-tab">
        <div style="font-size:12px;color:var(--muted);margin-bottom:10px">{{ t('Share this collection with other users, or review and change existing shares.') }}</div>
        <div class="share-body">
          <div v-if="sharePanel.shares.length" class="share-list">
            <div v-for="s in sharePanel.shares" :key="(s.recipient_type||'user') + ':' + s.recipient_uid" class="share-row">
              <span class="share-user">{{ s.recipient_type === 'group' ? '👥' : '👤' }} {{ s.recipient_name || s.recipient_uid }}</span>
              <select class="share-perm" :value="s.perm" @change="changeSharePerm(s, $event.target.value)">
                <option value="view">{{ t('View') }}</option>
                <option value="edit">{{ t('Edit') }}</option>
                <option value="delete">{{ t('Delete') }}</option>
              </select>
              <span v-if="s.has_password" class="share-flag" :title="t('Password protected')">🔑</span>
              <span v-if="s.shares_secrets" class="share-flag" :title="t('Secret fields shared')">🔓</span>
              <input type="date" class="share-exp" :value="s.expires_at || ''" @change="changeShareExpiry(s, $event.target.value)" :title="t('Last day of the share (blank = no end)')" />
              <span v-if="s.expired" class="share-flag" style="color:var(--danger)" :title="t('This share has ended; its key has been erased.')">⏰ {{ t('Ended') }}</span>
              <span v-if="s.paused" class="share-flag" style="color:var(--danger)" :title="t('The sharing settings of the administrator no longer allow this share. It works again when they allow it.')">⏸ {{ t('Paused') }}</span>
              <button type="button" class="icon-btn" @click="renewSharePassword(s)" :title="t('Make a new share password')">🔄</button>
              <button type="button" class="icon-btn" @click="removeShare(s)" :title="t('Remove share')">🗑</button>
            </div>
          </div>
          <div class="share-add">
            <div class="share-top">
              <div v-if="!sharePanel.recipient" class="share-search">
                <input v-model="sharePanel.q" @input="searchShareUsers" :placeholder="t('Search users or groups to share with…')" autocomplete="off" />
                <div v-if="sharePanel.q.trim() && sharePanel.searched === sharePanel.q.trim() && !sharePanel.searching && !sharePanel.results.length" class="share-none">{{ t('No one found. If the administrator lets people be found only by their full user name, type the whole name.') }}</div>
                <div v-if="sharePanel.results.length" class="share-results">
                  <button type="button" v-for="u in sharePanel.results" :key="(u.type||'user') + ':' + u.uid" class="share-result" @click="pickShareUser(u)">{{ u.type === 'group' ? '👥' : '👤' }} {{ u.name }} <span class="muted">({{ u.uid }})</span></button>
                </div>
              </div>
              <div v-else class="share-picked">
                <span class="share-user">{{ sharePanel.recipientType === 'group' ? '👥' : '👤' }} {{ sharePanel.recipientName }} <span class="muted">({{ sharePanel.recipient }})</span></span>
                <button type="button" class="icon-btn" @click="clearShareRecipient">✕</button>
              </div>
              <div class="perm-wrap" :class="{open: permOpen}" :title="t('Permission')" @click.stop="permOpen = !permOpen">
                <span class="perm-label">{{ permLabel }}</span>
                <span class="perm-arrow" aria-hidden="true">⌄</span>
                <div v-if="permOpen" class="perm-menu" @click.stop>
                  <button type="button" v-for="o in permOptions" :key="o.v" class="perm-opt" :class="{sel: sharePanel.perm === o.v}" @click="sharePanel.perm = o.v; permOpen = false">{{ o.label }}</button>
                </div>
              </div>
              <div v-if="permOpen" class="perm-backdrop" @click="permOpen = false"></div>
            </div>
            <div class="share-opts">
              <div class="so-row">
                <span class="sub">{{ t('Share password') }}</span>
                <div class="control">
                  <input v-model="sharePanel.password" type="text" :placeholder="t('Blank = no password')" autocomplete="off" data-1p-ignore data-lpignore="true" />
                  <button type="button" class="icon-btn" @click.stop="openPwGen('share')" :title="t('Generate a password')">🎲</button>
                </div>
              </div>
              <div class="so-row">
                <span class="sub">{{ t('Last day of the share') }}</span>
                <div class="control"><input v-model="sharePanel.expires" type="date" :title="t('Last day of the share (blank = no end)')" /></div>
              </div>
              <div v-if="collectionHasSecret && enc.enabled" class="so-row so-secret">
                <label style="display:flex;align-items:center;gap:6px"><input type="checkbox" v-model="sharePanel.shareSecrets" /> {{ t('Show secret fields to the recipient') }}</label>
                <div class="muted so-hint">{{ t('A key of this collection’s own is made and protected with the share password. Your master key is never handed over.') }}</div>
              </div>
            </div>
            <div v-if="sharePanel.notice" class="share-notice" style="font-size:13px;background:color-mix(in srgb,var(--primary,#3b82f6) 12%,transparent);padding:8px 10px;border-radius:8px;margin:6px 0;user-select:all">{{ sharePanel.notice }}</div>
            <div v-if="sharePanel.err" class="share-err">{{ sharePanel.err }}</div>
            <button type="button" class="btn sm primary" :disabled="!sharePanel.recipient || sharePanel.busy" @click="addShare">{{ t('Share') }}</button>
          </div>
        </div>
        </section>

        <section v-show="collTab === 'data'">

        <div v-if="isOwner" class="field">
          <label>📄 {{ t('Duplicate / template') }}</label>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn sm" @click="openDuplicate">{{ t('📄 Duplicate collection') }}</button>
            <button type="button" class="btn sm" @click="saveAsTemplate">{{ t('⭐ Save as template') }}</button>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('Duplicate copies the fields (optionally the records). Save as template adds it to the New collection picker.') }}</div>
        </div>

        <div v-if="pwRefreshable" class="field">
          <label>🔄 {{ t('KeePass file') }}</label>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button type="button" class="btn sm" @click="openPwRefresh('refresh')">{{ t('🔄 Refresh from KeePass file') }}</button>
            <button type="button" class="btn sm" @click="openPwRefresh('sync')">{{ t('🔁 Sync with KeePass file') }}</button>
            <span v-if="kdbxPath" style="font-size:12px;color:var(--muted)">📂 {{ kdbxPath }}</span>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('Refresh brings the changes made in KeePass into this collection and writes nothing to the KeePass file. Sync goes both ways: the changes made in RegiBase are written to the KeePass file too.') }}</div>
        </div>

        <div class="field">
          <label>📤 {{ t('Export (all records in this collection)') }}</label>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn sm" @click="exportCollection('csv')">{{ t('⬇ Export as CSV') }}</button>
            <button type="button" class="btn sm" @click="exportCollection('json')">{{ t('⬇ Export as JSON') }}</button>
            <button type="button" class="btn sm" @click="openPwExport">{{ t('🔑 Export as KeePass (.kdbx)') }}</button>
            <button type="button" class="btn sm" :disabled="tablesExportBusy || !apps.tables" :title="apps.tables ? '' : t('The Tables app is not enabled')" @click="exportToTables">{{ t('📊 Export to Tables') }}</button>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('JSON includes field definitions and can be re-imported into RegiBase directly.') }}</div>
          <div style="font-size:12px;color:var(--muted);margin-top:2px">{{ t('Export to Tables creates a new table. Secret and attachment fields are skipped.') }}</div>
          <div style="font-size:12px;color:var(--muted);margin-top:2px">{{ t('The KeePass file holds the secret fields too, opened with a master password you choose. It is made in your browser.') }}</div>
        </div>

        <div class="field">
          <label>🕐 {{ t('Snapshots (change history)') }}</label>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button type="button" class="btn sm" @click="openHistory">↶ {{ t('Open snapshots') }}</button>
            <span v-if="history.length" style="font-size:12px;color:var(--muted)">{{ tn('{n} snapshots', history.length, '{n} snapshot') }}</span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">
            <button type="button" class="btn sm" @click="openSessVersions">🗂 {{ t('Open versions') }}</button>
            <span v-if="sessVers.list.length" style="font-size:12px;color:var(--muted)">{{ tn('{n} versions', sessVers.list.length, '{n} version') }}</span>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('Every change and deletion in this collection is kept as a snapshot, with no limit. A version begins when a record is first changed or deleted, and holds everything done until the browser is closed or you sign out. Putting the collection back to before a version clears its snapshots.') }}</div>
        </div>

        <div class="field">
          <label>🎲 {{ t('Password generator defaults') }}</label>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button type="button" class="btn sm" @click="openPwGenDefaults()">{{ t('Set default values') }}</button>
          </div>
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('The length, character types and options used when you open the 🎲 generator. Applies to every collection.') }}</div>
        </div>
        </section>
      </div>
      <div class="modal-foot">
        <button v-if="isOwner" class="btn danger foot-left" @click="deleteCollection">{{ t('Delete collection') }}</button>
        <button type="button" class="btn" @click="modal=null">{{ t('Cancel') }}</button>
        <button v-if="canSettings" class="btn primary" @click="saveCollSettings">{{ t('Save') }}</button>
      </div>
    </div>
  </div>

  <!-- Dedicated dialog: on title change, ask whether to rename the save folder too.
       Floats above the collection-settings modal (cropper-mask z-index). -->
  <div v-if="folderAsk.open" class="modal-mask cropper-mask" @click.self="!folderAsk.busy && cancelFolderAsk()">
    <div class="modal sm">
      <div class="modal-head"><h3>{{ t('📁 Rename save folder') }}</h3><button class="icon-btn" :disabled="folderAsk.busy" @click="cancelFolderAsk">✕</button></div>
      <div class="modal-body">
        <p style="font-size:15px;margin-top:0">{{ t('Rename the save folder too? Your data is kept.') }}</p>
        <div style="display:flex;flex-direction:column;gap:4px;padding:10px 12px;background:var(--surface-2);border:1px solid var(--border);border-radius:10px;font-size:13px;word-break:break-all">
          <div style="color:var(--muted)">{{ folderAsk.from }}</div>
          <div>↓</div>
          <div style="font-weight:700">{{ folderAsk.to }}</div>
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" :disabled="folderAsk.busy" @click="commitCollSettings(false)">{{ t('Keep the folder name') }}</button>
        <button type="button" class="btn primary" :disabled="folderAsk.busy" @click="commitCollSettings(true)">{{ t('Rename the folder') }}</button>
      </div>
    </div>
  </div>

  <!-- Secret collections: 2FA-style 6-digit key prompt -->
  <div v-if="modal && modal.type==='secretReveal'" class="modal-mask" @click.self="modal=null">
    <div class="modal sm secret-modal">
      <div class="modal-head"><h3>{{ t('🕶️ Secret toggle') }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <p class="secret-lead">{{ t('Enter the 6-digit secret key to show its collections.') }}</p>
        <div class="secret-cells">
          <input v-for="(n, i) in 6" :key="i" ref="cells" class="secret-cell" type="password" inputmode="numeric" autocomplete="off" autocorrect="off" spellcheck="false" data-1p-ignore data-lpignore="true"
            maxlength="1" :value="secretForm.cells[i]"
            @focus="$event.target.select()"
            @input="onSecretCellInput(i, $event)"
            @keydown="onSecretCellKey(i, $event)"
            @paste="onSecretPaste" />
        </div>
        <div v-if="secretForm.err" class="share-err" style="text-align:center">{{ secretForm.err }}</div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" @click="modal=null">{{ t('Cancel') }}</button>
        <button class="btn primary" :disabled="secretForm.busy || secretForm.pin.length !== 6" @click="submitSecretReveal">{{ secretForm.busy ? t('Checking…') : t('Reveal') }}</button>
      </div>
    </div>
  </div>

  <!-- Shared collection unlock (share password) -->
  <div v-if="shareUnlock.open" class="modal-mask" @click.self="cancelShareUnlock">
    <div class="modal sm">
      <div class="modal-head"><h3>{{ t('🔒 Enter share password') }}</h3><button class="icon-btn" @click="cancelShareUnlock">✕</button></div>
      <div class="modal-body">
        <p style="margin-top:0;color:var(--muted)">{{ t('“{name}” is password-protected.', {name: shareUnlock.name}) }}</p>
        <div class="field"><label>{{ t('Share password') }}</label>
          <input v-model="shareUnlock.password" type="password" @keyup.enter="doShareUnlock" autocomplete="off" data-1p-ignore data-lpignore="true" />
        </div>
        <div v-if="shareUnlock.err" class="share-err">{{ shareUnlock.err }}</div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" @click="cancelShareUnlock">{{ t('Cancel') }}</button>
        <button class="btn primary" :disabled="shareUnlock.busy" @click="doShareUnlock">{{ t('Unlock') }}</button>
      </div>
    </div>
  </div>

  <!-- Passwords in: KeePass (.kdbx) and other password managers. Read in the browser only (js/pwmanager.js). -->
  <div v-if="modal && modal.type==='pwimport'" class="modal-mask">
    <div class="modal wide">
      <div class="modal-head"><h3>{{ t('🔑 Import passwords') }}</h3><button class="icon-btn" @click="closePwImport">✕</button></div>
      <div class="modal-body">
        <template v-if="pw.step===1">
          <p style="margin:0 0 10px;color:var(--muted);font-size:13px">{{ t('Bring in a KeePass file or the export of another password manager. The file is read in your browser: its password and what is inside are never sent to the server, and the passwords are encrypted with your RegiBase key before they are saved.') }}</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button type="button" class="btn sm" :disabled="pw.busy" @click="openFilePicker(null, 'pw')">{{ t('📂 Choose from Nextcloud') }}</button>
            <label class="filepick">
              <input type="file" accept=".kdbx,.csv,.json,.txt" @change="onPwFile" />
              <span class="btn sm">{{ t('📄 Choose file') }}</span>
              <span class="filepick-name">{{ pw.ncPath ? '📂 ' + pw.ncPath : (pw.fileName || t('No file selected')) }}</span>
            </label>
          </div>
          <div v-if="pw.ncPath && pw.isKdbx" style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('The file stays in your Nextcloud. RegiBase remembers where it is, so the collection can be refreshed from it later.') }}</div>
          <div style="font-size:12px;color:var(--muted);margin:6px 0 10px">{{ t('KeePass (.kdbx), KeePassXC, Bitwarden, LastPass, 1Password, Dashlane, Proton Pass, Chrome, Edge, Firefox, Passwords (Nextcloud): a .kdbx file, or the CSV / JSON file the program exports.') }}</div>
          <template v-if="pw.isKdbx">
            <div class="field"><label>{{ t('KeePass master password') }}</label><input type="password" v-model="pw.password" autocomplete="off" @keydown.enter="readPw" /></div>
            <div class="field"><label>{{ t('Key file (only if the database has one)') }}</label>
              <label class="filepick"><input type="file" @change="onPwKeyFile" /><span class="btn sm">{{ t('📄 Choose file') }}</span><span class="filepick-name">{{ pw.keyFileName || t('No file selected') }}</span></label>
            </div>
          </template>
          <div v-if="pw.busy" style="margin-top:10px;color:var(--muted)">{{ t('Opening the file…') }}</div>
          <div v-if="pw.err" style="margin-top:10px;color:var(--danger)">{{ pw.err }}</div>
        </template>
        <template v-else>
          <div style="margin-bottom:10px"><span class="chip">{{ t('Detected format:') }} {{ pw.result.label }}</span> <span class="chip">{{ tn('{n} entries', pw.result.entries.length, '{n} entry') }}</span> <span v-if="pw.groups" class="chip">{{ tn('{n} groups', pw.groups, '{n} group') }}</span></div>
          <div v-if="pw.notes.length" style="margin-bottom:10px;font-size:12px;color:var(--muted)">
            <div v-for="(n, i) in pw.notes" :key="i">• {{ n }}</div>
          </div>
          <div class="field"><label>{{ t('Collection name') }}</label><input v-model="pw.collName" maxlength="120" /></div>
          <div v-if="enc.enabled && !enc.unlocked" style="color:var(--danger);font-size:13px;margin-bottom:8px">{{ t('The master key is locked. Unlock it first, so the passwords can be encrypted.') }}</div>
          <div v-else-if="!enc.enabled" style="color:var(--muted);font-size:12px;margin-bottom:8px">{{ t('No master key is set in RegiBase, so the passwords are saved without one. Set a master key in the settings to have them encrypted.') }}</div>
          <div v-if="pw.busy" style="margin:8px 0">
            <div style="height:8px;border-radius:4px;background:var(--surface-2);overflow:hidden"><div :style="{width: (pw.total ? Math.round(pw.progress * 100 / pw.total) : 0) + '%', height: '100%', background: 'var(--primary)'}"></div></div>
            <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ pw.progress }} / {{ pw.total }}</div>
          </div>
          <div v-if="pw.err" style="margin-top:8px;color:var(--danger)">{{ pw.err }}</div>
        </template>
      </div>
      <div class="modal-foot">
        <button v-if="pw.step===2" type="button" class="btn" :disabled="pw.busy" @click="pw.step=1; pw.err=''">{{ t('← Back') }}</button>
        <button type="button" class="btn" :disabled="pw.busy && pw.step===2" @click="closePwImport">{{ t('Cancel') }}</button>
        <button v-if="pw.step===1" type="button" class="btn primary" :disabled="pw.busy || !pw.file || (pw.isKdbx && !pw.password && !pw.keyFile)" @click="readPw">{{ t('Open') }}</button>
        <button v-else type="button" class="btn primary" :disabled="pw.busy || !pw.result.entries.length || (enc.enabled && !enc.unlocked)" @click="commitPwImport">{{ tn('Import {n} entries', pw.result.entries.length, 'Import {n} entry') }}</button>
      </div>
    </div>
  </div>

  <!-- Refresh a collection from its KeePass file. KeePass is the master; the file is only read. -->
  <div v-if="modal && modal.type==='pwrefresh'" class="modal-mask">
    <div class="modal wide">
      <div class="modal-head"><h3>{{ pwr.mode==='sync' ? t('🔁 Sync with KeePass file') : t('🔄 Refresh from KeePass file') }}</h3><button class="icon-btn" @click="closePwRefresh">✕</button></div>
      <div class="modal-body">
        <template v-if="pwr.step===1">
          <p v-if="pwr.mode!=='sync'" style="margin:0 0 10px;color:var(--muted);font-size:13px">{{ t('The changes made in KeePass are brought into this collection. Entries are found by their KeePass ID, so a renamed or moved entry is updated, not added again. Nothing is written to the KeePass file, and the file and its password are used in your browser only.') }}</p>
          <template v-else>
            <p style="margin:0 0 6px;color:var(--muted);font-size:13px">{{ t('The changes made since the last sync go both ways, the way KeePass’s own “Synchronize” works: a change made on one side goes to the other, and an entry changed on both sides is shown so you can choose which side wins. Entries are found by their KeePass ID.') }}</p>
            <p style="margin:0 0 10px;color:var(--muted);font-size:13px">{{ t('The KeePass file in Nextcloud is written to: KeePass keeps the old version of each changed entry in its history, and Nextcloud keeps the previous version of the file. If another device changes the file in the meantime, nothing is overwritten. The file and its password are used in your browser only.') }}</p>
          </template>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button type="button" class="btn sm" :disabled="pwr.busy" @click="openFilePicker(null, 'pwr')">{{ t('📂 Choose from Nextcloud') }}</button>
            <label v-if="pwr.mode!=='sync'" class="filepick">
              <input type="file" accept=".kdbx,.csv,.json,.txt" @change="onPwrFile" />
              <span class="btn sm">{{ t('📄 Choose file') }}</span>
              <span class="filepick-name">{{ pwr.ncPath ? '📂 ' + pwr.ncPath : (pwr.fileName || t('No file selected')) }}</span>
            </label>
            <span v-else class="filepick-name">{{ pwr.ncPath ? '📂 ' + pwr.ncPath : t('No file selected') }}</span>
          </div>
          <div v-if="pwr.mode==='sync' && pwr.ncPath && !pwr.isKdbx" style="margin-top:8px;color:var(--danger);font-size:13px">{{ t('Only a KeePass file (.kdbx) can be synced.') }}</div>
          <template v-if="pwr.isKdbx">
            <div class="field" style="margin-top:10px"><label>{{ t('KeePass master password') }}</label><input type="password" v-model="pwr.password" autocomplete="off" @keydown.enter="readPwr" /></div>
            <div class="field"><label>{{ t('Key file (only if the database has one)') }}</label>
              <label class="filepick"><input type="file" @change="onPwrKeyFile" /><span class="btn sm">{{ t('📄 Choose file') }}</span><span class="filepick-name">{{ pwr.keyFileName || t('No file selected') }}</span></label>
            </div>
          </template>
          <div v-if="pwr.busy" style="margin-top:10px;color:var(--muted)">{{ t('Opening the file…') }}</div>
        </template>
        <template v-else-if="pwr.mode==='sync'">
          <div style="margin-bottom:10px;display:flex;gap:6px;flex-wrap:wrap">
            <span class="chip">→ RegiBase: {{ pwsCount.toRb }}</span>
            <span class="chip">→ KeePass: {{ pwsCount.toKp }}</span>
            <span v-if="pwr.plan.conflicts.length" class="chip">⚠ {{ tn('{n} changed on both sides', pwr.plan.conflicts.length, '{n} changed on both sides') }}</span>
            <span class="chip">＝ {{ tn('{n} unchanged', pwr.plan.same, '{n} unchanged') }}</span>
          </div>
          <div v-if="pwr.notes.length" style="margin-bottom:10px;font-size:12px;color:var(--muted)"><div v-for="(n, i) in pwr.notes" :key="i">• {{ n }}</div></div>
          <div v-if="!pwsHasChanges" style="margin:8px 0">{{ t('This collection and the KeePass file are already in step.') }}</div>
          <div v-if="pwsCount.toRb" class="field"><label>{{ t('From KeePass to RegiBase') }}</label>
            <div style="max-height:140px;overflow:auto;font-size:13px">
              <div v-for="u in pwr.plan.toRb.filter((x) => !x.idOnly).slice(0, 200)" :key="'r' + u.id">✎ {{ u.title }} <span style="color:var(--muted)">— {{ u.changed.join(', ') }}</span></div>
              <div v-for="(a, i) in pwr.plan.addRb.slice(0, 200)" :key="'ra' + i">＋ {{ a.title }}</div>
            </div>
          </div>
          <div v-if="pwsCount.toKp" class="field"><label>{{ t('From RegiBase to KeePass') }}</label>
            <div style="max-height:140px;overflow:auto;font-size:13px">
              <div v-for="u in pwr.plan.toKp.slice(0, 200)" :key="'k' + u.id">✎ {{ u.title }} <span style="color:var(--muted)">— {{ u.changed.join(', ') }}</span></div>
              <div v-for="a in pwr.plan.addKp.slice(0, 200)" :key="'ka' + a.id">＋ {{ a.title }}</div>
            </div>
          </div>
          <div v-if="pwr.plan.conflicts.length" class="field"><label>{{ t('Changed on both sides') }}</label>
            <div style="font-size:12px;color:var(--muted);margin-bottom:4px">{{ t('Choose the side whose values win. A value that only one side has is kept either way. The newer side is chosen to begin with.') }}</div>
            <div style="max-height:200px;overflow:auto;font-size:13px">
              <div v-for="c in pwr.plan.conflicts.slice(0, 200)" :key="'c' + c.id" class="pws-row" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:3px 0;border-bottom:1px solid var(--border)">
                <span style="flex:1;min-width:12em">⚠ {{ c.title }} <span style="color:var(--muted)">— {{ c.changed.join(', ') }}</span><span v-if="c.first" style="color:var(--muted)"> {{ t('(not synced before)') }}</span></span>
                <label style="font-weight:normal;display:flex;gap:4px;align-items:center"><input type="radio" :name="'pws' + c.id" value="kp" v-model="pwr.winners[c.id]" /> KeePass <span style="color:var(--muted);font-size:11px">{{ fmtPwsTime(c.kpTime) }}</span></label>
                <label style="font-weight:normal;display:flex;gap:4px;align-items:center"><input type="radio" :name="'pws' + c.id" value="rb" v-model="pwr.winners[c.id]" /> RegiBase <span style="color:var(--muted);font-size:11px">{{ fmtPwsTime(c.rbTime) }}</span></label>
              </div>
            </div>
          </div>
          <div v-if="pwr.plan.deletedKp.length" class="field"><label>{{ t('Deleted in KeePass') }}</label>
            <div style="max-height:110px;overflow:auto;font-size:13px"><div v-for="g in pwr.plan.deletedKp.slice(0, 200)" :key="'dk' + g.id">－ {{ g.title }}</div></div>
            <label style="display:flex;gap:6px;align-items:center;margin-top:6px;font-weight:normal"><input type="checkbox" v-model="pwr.delKp" /> {{ tn('Delete these {n} records from RegiBase too', pwr.plan.deletedKp.length, 'Delete this record from RegiBase too') }}</label>
          </div>
          <div v-if="pwr.plan.deletedRb.length" class="field"><label>{{ t('Deleted in RegiBase') }}</label>
            <div style="max-height:110px;overflow:auto;font-size:13px"><div v-for="g in pwr.plan.deletedRb.slice(0, 200)" :key="'dr' + g.uuid">－ {{ g.title }}</div></div>
            <label style="display:flex;gap:6px;align-items:center;margin-top:6px;font-weight:normal"><input type="checkbox" v-model="pwr.delRb" /> {{ tn('Move these {n} entries to the KeePass recycle bin too', pwr.plan.deletedRb.length, 'Move this entry to the KeePass recycle bin too') }}</label>
          </div>
          <div v-if="pwr.plan.deletedKp.length || pwr.plan.deletedRb.length" style="font-size:12px;color:var(--muted);margin-bottom:8px">{{ t('Left unticked, they stay on the other side and are shown again at the next sync.') }}</div>
          <div v-if="enc.enabled && !enc.unlocked" style="color:var(--danger);font-size:13px;margin-bottom:8px">{{ t('The master key is locked. Unlock it first, so the passwords can be encrypted.') }}</div>
          <div v-if="pwr.busy" style="margin:8px 0">
            <div style="height:8px;border-radius:4px;background:var(--surface-2);overflow:hidden"><div :style="{width: (pwr.total ? Math.round(pwr.progress * 100 / pwr.total) : 0) + '%', height: '100%', background: 'var(--primary)'}"></div></div>
            <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ pwr.progress }} / {{ pwr.total }}</div>
          </div>
        </template>
        <template v-else>
          <div style="margin-bottom:10px;display:flex;gap:6px;flex-wrap:wrap">
            <span class="chip">＋ {{ tn('{n} new', pwr.plan.add.length, '{n} new') }}</span>
            <span class="chip">✎ {{ tn('{n} changed', pwr.plan.update.length, '{n} changed') }}</span>
            <span class="chip">＝ {{ tn('{n} unchanged', pwr.plan.same, '{n} unchanged') }}</span>
            <span v-if="pwr.plan.gone.length" class="chip">－ {{ tn('{n} no longer in KeePass', pwr.plan.gone.length, '{n} no longer in KeePass') }}</span>
          </div>
          <div v-if="pwr.notes.length" style="margin-bottom:10px;font-size:12px;color:var(--muted)"><div v-for="(n, i) in pwr.notes" :key="i">• {{ n }}</div></div>
          <div v-if="!pwr.plan.add.length && !pwr.plan.update.length && !pwr.plan.gone.length && !pwr.plan.fields" style="margin:8px 0">{{ t('This collection is already the same as the KeePass file.') }}</div>
          <div v-if="pwr.plan.update.length" class="field"><label>{{ t('Changed') }}</label>
            <div style="max-height:160px;overflow:auto;font-size:13px">
              <div v-for="u in pwr.plan.update.slice(0, 200)" :key="u.id">✎ {{ u.title }} <span style="color:var(--muted)">— {{ u.changed.join(', ') }}</span></div>
            </div>
          </div>
          <div v-if="pwr.plan.add.length" class="field"><label>{{ t('New') }}</label>
            <div style="max-height:120px;overflow:auto;font-size:13px"><div v-for="(a, i) in pwr.plan.add.slice(0, 200)" :key="i">＋ {{ pwrTitle(a) }}</div></div>
          </div>
          <div v-if="pwr.plan.gone.length" class="field"><label>{{ t('No longer in KeePass') }}</label>
            <div style="max-height:120px;overflow:auto;font-size:13px"><div v-for="g in pwr.plan.gone.slice(0, 200)" :key="g.id">－ {{ g.title }}</div></div>
            <label style="display:flex;gap:6px;align-items:center;margin-top:6px;font-weight:normal"><input type="checkbox" v-model="pwr.delGone" /> {{ tn('Delete these {n} records from RegiBase too', pwr.plan.gone.length, 'Delete this record from RegiBase too') }}</label>
            <div style="font-size:12px;color:var(--muted)">{{ t('Left unticked, they stay in RegiBase. A deletion can be undone with Undo.') }}</div>
          </div>
          <div v-if="enc.enabled && !enc.unlocked" style="color:var(--danger);font-size:13px;margin-bottom:8px">{{ t('The master key is locked. Unlock it first, so the passwords can be encrypted.') }}</div>
          <div v-if="pwr.busy" style="margin:8px 0">
            <div style="height:8px;border-radius:4px;background:var(--surface-2);overflow:hidden"><div :style="{width: (pwr.total ? Math.round(pwr.progress * 100 / pwr.total) : 0) + '%', height: '100%', background: 'var(--primary)'}"></div></div>
            <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ pwr.progress }} / {{ pwr.total }}</div>
          </div>
        </template>
        <div v-if="pwr.err" style="margin-top:8px;color:var(--danger)">{{ pwr.err }}</div>
      </div>
      <div class="modal-foot">
        <button v-if="pwr.step===2" type="button" class="btn" :disabled="pwr.busy" @click="pwr.step=1; pwr.err=''">{{ t('← Back') }}</button>
        <button type="button" class="btn" :disabled="pwr.busy && pwr.step===2" @click="closePwRefresh">{{ t('Cancel') }}</button>
        <button v-if="pwr.step===1" type="button" class="btn primary" :disabled="pwr.busy || (!pwr.file && !pwr.ncPath) || (pwr.isKdbx && !pwr.password && !pwr.keyFile) || (pwr.mode==='sync' && (!pwr.ncPath || !pwr.isKdbx))" @click="readPwr">{{ t('Compare') }}</button>
        <button v-else-if="pwr.mode==='sync'" type="button" class="btn primary" :disabled="pwr.busy || !pwsHasWork || (enc.enabled && !enc.unlocked)" @click="commitPws">{{ t('Sync now') }}</button>
        <button v-else type="button" class="btn primary" :disabled="pwr.busy || !pwrHasWork || (enc.enabled && !enc.unlocked)" @click="commitPwr">{{ t('Apply the changes') }}</button>
      </div>
    </div>
  </div>

  <!-- Passwords out: a KeePass (.kdbx) file of this collection, made in the browser. -->
  <div v-if="modal && modal.type==='pwexport'" class="modal-mask">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('🔑 Export as KeePass (.kdbx)') }}</h3><button class="icon-btn" @click="closePwExport">✕</button></div>
      <div class="modal-body">
        <p style="margin:0 0 12px;color:var(--muted);font-size:13px">{{ t('The file is made in your browser and holds every record of this collection, the secret fields too, readable. It is locked with the master password you choose here, and opens in KeePass 2 and KeePassXC.') }}</p>
        <div class="field"><label>{{ t('Master password for the KeePass file') }}</label><input type="password" v-model="pwx.password" autocomplete="new-password" /></div>
        <div class="field"><label>{{ t('Type it again') }}</label><input type="password" v-model="pwx.password2" autocomplete="new-password" @keydown.enter="commitPwExport" /></div>
        <div class="field"><label>{{ t('Strength') }}</label>
          <select v-model="pwx.level">
            <option value="standard">{{ t('Standard (64 MiB, about a second)') }}</option>
            <option value="strong">{{ t('Strong (256 MiB, several seconds)') }}</option>
          </select>
        </div>
        <div style="font-size:12px;color:var(--muted)">{{ t('This password cannot be recovered. Keep the file safe: anyone who knows the password can read everything in it.') }}</div>
        <div v-if="pwx.busy" style="margin-top:10px;color:var(--muted)">{{ t('Making the file…') }}</div>
        <div v-if="pwx.err" style="margin-top:10px;color:var(--danger)">{{ pwx.err }}</div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" :disabled="pwx.busy" @click="closePwExport">{{ t('Cancel') }}</button>
        <button type="button" class="btn primary" :disabled="pwx.busy || !pwx.password" @click="commitPwExport">{{ t('Make the file') }}</button>
      </div>
    </div>
  </div>

  <!-- Data Import (CSV / JSON) -->
  <div v-if="modal && modal.type==='import'" class="modal-mask">
    <div class="modal wide">
      <div class="modal-head"><h3>{{ t('📥 Import (CSV / JSON)') }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <template v-if="importStep===1">
          <p style="margin-top:0;color:var(--muted);font-size:13px">{{ t('Choose a CSV or JSON file, or paste its contents, and fields (the input form) are created automatically and all rows imported.') }}<br>{{ t('e.g. Google Password Manager CSV export / an array of objects in JSON / RegiBase JSON export.') }}</p>
          <label class="filepick">
            <input type="file" accept=".csv,.json,.txt" @change="onImportFile" />
            <span class="btn sm">{{ t('📄 Choose file') }}</span>
            <span class="filepick-name">{{ importFileName || t('No file selected') }}</span>
          </label>
          <div style="margin:12px 0 6px;color:var(--muted);font-size:12px">{{ t('Or paste the contents (CSV / JSON):') }}</div>
          <textarea v-model="importCsv" :placeholder="importExamplePh" style="width:100%;min-height:150px;padding:11px 12px;border-radius:10px;border:1px solid var(--border);background:var(--surface-2);color:var(--text)"></textarea>
        </template>
        <template v-else>
          <div style="margin-bottom:10px"><span class="chip">{{ t('Detected format:') }} {{ importAnalysis.formatLabel }}</span> <span class="chip">{{ tn('{n} items', importAnalysis.rowCount, '{n} item') }}</span></div>
          <div class="field"><label>{{ t('Collection name') }}</label><input v-model="importColl.name" /></div>
          <div class="field"><label>{{ t('Icon (emoji)') }}</label>
            <div class="iconpick-head">
              <button type="button" class="iconpick-cur" :class="{open: iconPickerOpen && iconTarget==='importColl'}" @click.stop="openIconPicker('importColl')" :title="t('Click to choose an icon')">{{ importColl.icon || '📥' }}</button>
              <input v-model="importColl.icon" maxlength="16" :placeholder="t('Emoji')" />
            </div>
          </div>
          <p style="color:var(--muted);font-size:12px;margin:4px 0 8px">{{ t('Field settings for each column (🏷️ = emphasis / Secret = masked):') }}</p>
          <div v-for="(c,i) in importCols" :key="i" class="schema-row">
            <input v-model="c.label" :placeholder="t('Display name')" />
            <select v-model="c.type">
              <option value="text">{{ t('Text') }}</option>
              <option value="textarea">{{ t('Multi-line text') }}</option>
              <option value="password">{{ t('Password') }}</option>
              <option value="url">URL</option>
              <option value="email">{{ t('Email') }}</option>
              <option value="tel">{{ t('Phone number') }}</option>
              <option value="address">{{ t('Address (map link)') }}</option>
              <option value="date">{{ t('Date') }}</option>
              <option value="number">{{ t('Numeric') }}</option>
              <option value="image">{{ t('Image') }}</option>
            </select>
            <span class="chip" :title="t('CSV column:')+' '+c.header">{{ c.header }}</span>
            <div class="flags">
              <label><input type="radio" :checked="c.is_title" @change="setImportTitle(i)" /> {{ t('🏷️ Emphasis') }}</label>
              <label><input type="checkbox" v-model="c.secret" /> {{ t('Secret') }}</label>
            </div>
          </div>
        </template>
      </div>
      <div class="modal-foot">
        <button v-if="importStep===2" type="button" class="btn" @click="importStep=1">{{ t('← Back') }}</button>
        <button type="button" class="btn" @click="modal=null">{{ t('Cancel') }}</button>
        <button v-if="importStep===1" type="button" class="btn primary" @click="analyzeImport">{{ t('Analyze') }}</button>
        <button v-else type="button" class="btn primary" :disabled="importBusy" @click="commitImport">{{ tn('Import {n} items', importAnalysis.rowCount, 'Import {n} item') }}</button>
      </div>
    </div>
  </div>

  <!-- 連絡先（Contacts）からインポート -->
  <div v-if="modal && modal.type==='contactsImport'" class="modal-mask">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('📇 Import from Contacts') }}</h3><button class="icon-btn" :disabled="contactsImport.busy" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <div v-if="contactsImport.loading" class="empty"><p>{{ t('Loading…') }}</p></div>
        <div v-else-if="!contactsImport.enabled || !contactsImport.books.length" class="empty"><p>{{ t('No contacts found') }}</p></div>
        <template v-else>
          <p style="margin-top:0;font-size:13px;color:var(--muted)">{{ t('Import contacts as a new collection. Contacts is not modified.') }}</p>
          <div class="field">
            <label>{{ t('Address book') }}</label>
            <select v-model="contactsImport.selected">
              <option value="all">{{ t('All') }}{{ paren(tn('{n} items', contactsTotal, '{n} item')) }}</option>
              <option v-for="b in contactsImport.books" :key="b.key" :value="b.key">{{ b.name }}{{ paren(tn('{n} items', b.count, '{n} item')) }}</option>
            </select>
          </div>
          <div class="field"><label>{{ t('Collection name') }}</label><input v-model="contactsImport.name" :placeholder="t('Contacts')" /></div>
          <div class="field"><label>{{ t('Icon (emoji)') }}</label>
            <div class="iconpick-head">
              <button type="button" class="iconpick-cur" :class="{open: iconPickerOpen && iconTarget==='contactsImport'}" @click.stop="openIconPicker('contactsImport')" :title="t('Click to choose an icon')">{{ contactsImport.icon || '👤' }}</button>
              <input v-model="contactsImport.icon" maxlength="16" :placeholder="t('Emoji')" />
            </div>
          </div>
          <div v-if="contactsImport.err" style="color:var(--danger);font-size:13px">{{ contactsImport.err }}</div>
        </template>
      </div>
      <div class="modal-foot">
        <button class="btn" :disabled="contactsImport.busy" @click="modal=null">{{ t('Cancel') }}</button>
        <button v-if="contactsImport.enabled && contactsImport.books.length" class="btn primary" :disabled="contactsImport.busy" @click="commitContactsImport">{{ t('Import') }}</button>
      </div>
    </div>
  </div>

  <!-- Tables からインポート -->
  <div v-if="modal && modal.type==='tablesImport'" class="modal-mask">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('📊 Import from Tables') }}</h3><button class="icon-btn" :disabled="tablesImport.busy" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <div v-if="tablesImport.loading" class="empty"><p>{{ t('Loading…') }}</p></div>
        <div v-else-if="!tablesImport.available" class="empty"><p>{{ t('The Tables app is not enabled') }}</p></div>
        <div v-else-if="!tablesImport.tables.length" class="empty"><p>{{ t('No tables found') }}</p></div>
        <template v-else>
          <p style="margin-top:0;font-size:13px;color:var(--muted)">{{ t('Import a table as a new collection. Tables is not modified.') }}</p>
          <div class="field">
            <label>{{ t('Source table') }}</label>
            <select v-model="tablesImport.selected">
              <option v-for="tb in tablesImport.tables" :key="tb.id" :value="tb.id">{{ (tb.emoji ? tb.emoji + ' ' : '') + tb.title }}（{{ tn('{n} columns', tb.columns, '{n} column') }}）</option>
            </select>
          </div>
          <div class="field"><label>{{ t('Collection name') }}</label><input v-model="tablesImport.name" :placeholder="tablesSelectedTitle" /></div>
          <div class="field"><label>{{ t('Icon (emoji)') }}</label>
            <div class="iconpick-head">
              <button type="button" class="iconpick-cur" :class="{open: iconPickerOpen && iconTarget==='tablesImport'}" @click.stop="openIconPicker('tablesImport')" :title="t('Click to choose an icon')">{{ tablesImport.icon || '📊' }}</button>
              <input v-model="tablesImport.icon" maxlength="16" :placeholder="t('Emoji')" />
            </div>
          </div>
          <div v-if="tablesImport.err" style="color:var(--danger);font-size:13px">{{ tablesImport.err }}</div>
        </template>
      </div>
      <div class="modal-foot">
        <button class="btn" :disabled="tablesImport.busy" @click="modal=null">{{ t('Cancel') }}</button>
        <button v-if="tablesImport.available && tablesImport.tables.length" class="btn primary" :disabled="tablesImport.busy || !tablesImport.selected" @click="commitTablesImport">{{ t('Import') }}</button>
      </div>
    </div>
  </div>

  <!-- 移動 / 複製 -->
  <div v-if="modal && modal.type==='transfer'" class="modal-mask">
    <div class="modal wide">
      <div class="modal-head"><h3>{{ t('↔ Move / Copy') }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <div class="field">
          <label>{{ t('Target') }}</label>
          <div style="font-size:14px;color:var(--muted)">{{ tn('{n} records', xfer.recordIds.length, '{n} record') }}</div>
        </div>
        <div class="field">
          <label>{{ t('Action') }}</label>
          <div class="radios">
            <label><input type="radio" value="copy" v-model="xfer.mode" /> {{ t('Copy (keep original)') }}</label>
            <label><input type="radio" value="move" v-model="xfer.mode" /> {{ t('Move (delete from original)') }}</label>
          </div>
        </div>
        <div class="field">
          <label>{{ t('Destination collection') }}</label>
          <select :value="xfer.targetId" @change="onTransferTarget($event.target.value)">
            <option value="">{{ t('— Select —') }}</option>
            <option value="__newcoll__">{{ t('＋ Create a new collection…') }}</option>
            <option v-for="c in otherCollections" :key="c.id" :value="c.id">{{ c.icon }} {{ c.name }}</option>
          </select>
        </div>
        <div v-if="xfer.targetId==='__newcoll__'" class="field">
          <label>{{ t('New collection name') }}</label>
          <input v-model="xfer.newName" :placeholder="t('Collection name')" />
          <div style="font-size:12px;color:var(--muted);margin-top:4px">{{ newCollDesc() }}</div>
        </div>
        <template v-if="xfer.target">
          <p style="color:var(--muted);font-size:12px;margin:6px 0 8px">{{ t('Field mapping (source → destination). Auto-matched by label. Choose “Add as new field” to create that field in the destination. “Do not import” discards it.') }}</p>
          <div v-for="sf in current.fields" :key="sf.key" class="map-row">
            <span class="map-src" :title="sf.label">
              <span class="ms-label">{{ sf.label }}</span>
              <span class="ms-sample" v-if="xferSample(sf)">{{ xferSample(sf) }}</span>
              <span class="ms-empty" v-else>{{ t('(empty)') }}</span>
            </span>
            <span class="map-arrow">→</span>
            <select v-model="xfer.mapping[sf.key]" :class="{isnew: xfer.mapping[sf.key]==='__new__'}">
              <option value="">{{ t('(do not import)') }}</option>
              <option v-for="tf in xfer.target.fields" :key="tf.key" :value="tf.key">{{ tf.label }}</option>
              <option value="__new__">{{ t('＋ Add as new field ({label})', {label: sf.label}) }}</option>
            </select>
          </div>
          <div class="field" style="margin-top:12px">
            <label>{{ t('Where to keep non-imported fields (prevents data loss, optional)') }}</label>
            <select v-model="xfer.appendTo">
              <option value="">{{ t('Do not append (discard)') }}</option>
              <option v-for="tf in targetTextareas" :key="tf.key" :value="tf.key">{{ t('Append to “{label}” as “field: value”', {label: tf.label}) }}</option>
            </select>
          </div>
        </template>
      </div>
      <div class="modal-foot">
        <button class="btn" @click="modal=null">{{ t('Cancel') }}</button>
        <button class="btn primary" :disabled="xfer.busy || !(xfer.target || (xfer.targetId==='__newcoll__' && xfer.newName && xfer.newName.trim()))" @click="commitTransfer">
          {{ transferLabel() }}
        </button>
      </div>
    </div>
  </div>

  <!-- settings: the dialog looks the same in every Base-series app (the owner, 2026-10-04).
       NetBase's is the reference -- a head that says whose settings these are, tabs with an icon
       each, one heading per tab, the theme as three pictured cards, and a quiet line of help under
       each control. -->
  <div v-if="modal && modal.type==='settings'" class="modal-mask">
    <div class="modal">
      <div class="modal-head set-head">
        <span class="ic big">⚙</span>
        <div><strong>{{ t('Settings') }}</strong><div class="dim">{{ t('Applies to RegiBase only, for your account.') }}</div></div>
        <button type="button" class="set-close" :title="t('Close')" :aria-label="t('Close')" @click="modal=null"><svg viewBox="0 0 24 24"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg></button>
      </div>
      <div class="modal-body settings-body">
        <div class="set-tabs" role="tablist">
          <button v-for="s in settingsTabs" :key="s.id" type="button" class="set-tab" :class="{active: settingsTab === s.id}" role="tab" :aria-selected="settingsTab === s.id ? 'true' : 'false'" :title="t(s.label)" @click="settingsTab = s.id"><span class="ic">{{ s.icon }}</span>{{ t(s.label) }}</button>
        </div>

        <section class="set-group" v-show="settingsTab === 'look'">
          <h3><span class="ic">🎨</span>{{ t('Appearance and language') }}</h3>
          <div class="theme-picks">
            <button v-for="opt in themeOptions" :key="opt.id" type="button" class="theme-pick" :class="{active: settingsForm.theme === opt.id}" @click="settingsForm.theme = opt.id; previewTheme()">
              <span class="swatch" :class="opt.id"><i class="bar"></i><i class="line"></i><i class="line short"></i></span>
              <strong>{{ t(opt.label) }}</strong>
              <span class="dim">{{ t(opt.hint) }}</span>
              <span class="tick" v-if="settingsForm.theme === opt.id">✓</span>
            </button>
          </div>
          <p class="dim tiny">{{ t('Saved to your account, so it follows you to every browser you sign in from.') }}</p>

          <h4>{{ t('Language') }}</h4>
          <label class="fl">
            <select v-model="settingsForm.language">
              <option value="auto">{{ t('Follow Nextcloud') }}</option>
              <option v-for="lg in languages" :key="lg.code" :value="lg.code">{{ lg.name }}</option>
            </select>
          </label>
          <p class="dim tiny">{{ t('RegiBase can speak a different language from the rest of Nextcloud.') }}</p>
          <p class="dim tiny">{{ t('The display language switches when you press “Save”.') }}</p>

          <h4>{{ t('Moved and duplicated records') }}</h4>
          <label class="fl">
            <select v-model="settingsForm.record_placement" :aria-label="t('Moved and duplicated records')">
              <option value="front">{{ t('At the front of the list') }}</option>
              <option value="back">{{ t('At the back of the list') }}</option>
            </select>
          </label>
          <p class="dim tiny">{{ t('Where a record goes in the collection it is moved or duplicated into. In a list sorted by name it is held there until you leave the collection.') }}</p>

          <template v-if="ai.show">
            <h4>🤖 {{ t('Width of the AI assistant') }}</h4>
            <div class="fl">
              <span class="ai-widthbox">
                <input type="number" step="1" :min="settingsForm.aiWidthU === '%' ? 15 : 240" :max="settingsForm.aiWidthU === '%' ? 60 : 1200" v-model.number="settingsForm.aiWidthW" :aria-label="t('Width of the AI assistant')" />
                <select v-model="settingsForm.aiWidthU" :aria-label="t('Width of the AI assistant')"><option value="px">px</option><option value="%">%</option></select>
              </span>
            </div>
            <p class="dim tiny">{{ t('In pixels (240 to 1200), or as a percentage of the width of the window (15 to 60).') }}</p>
          </template>
        </section>

        <section class="set-group" v-show="settingsTab === 'files'">
          <h3><span class="ic">📁</span>{{ t('Files and encryption') }}</h3>

          <h4>{{ t('Base folder for attachments') }}</h4>
          <div class="fl-row">
            <input v-model="settingsForm.files_folder" class="grow" :placeholder="t('e.g. RegiBase')" spellcheck="false" autocorrect="off" autocapitalize="off" :aria-label="t('Base folder for attachments')" />
            <button type="button" class="btn sm" @click="openFolderPicker('settings')">📁 {{ t('Browse…') }}</button>
          </div>
          <p class="dim tiny">{{ t('The default parent folder (under Files) for new collections’ attachments; each new collection saves into “this folder / collection name”. Default: RegiBase.') }}</p>

          <h4>{{ t('🔒 Encryption (secret fields) — optional') }}</h4>
          <template v-if="enc.enabled">
            <p class="dim tiny"><b class="on">{{ t('Enabled') }}</b>{{ t(': Secret fields such as passwords are encrypted with the master key you entered on this device.') }}<span v-if="hasRemembered()">{{ t('(remembered on this device)') }}</span></p>
            <div class="fl-row act">
              <button type="button" class="btn sm" @click="openEncChange">{{ t('Set master key') }}</button>
              <span class="dim">{{ t('Sets or changes the master key and re-encrypts all secret fields.') }}</span>
            </div>
            <div class="fl-row act">
              <button type="button" class="btn sm danger" @click="openEncRemove">{{ t('Remove master key') }}</button>
              <span class="dim">{{ t('Decrypts all secret fields back to plain text and turns off encryption.') }}</span>
            </div>
            <div class="fl-row act">
              <button type="button" class="btn sm" @click="lockNow">{{ t('Sign out') }}</button>
              <span class="dim">{{ t('Forgets the master key on this device (locks secret fields).') }}</span>
            </div>
          </template>
          <template v-else>
            <p class="dim tiny"><b>{{ t('Disabled (default)') }}</b>{{ t(': Secret fields are stored in plain text. If you enable it, secret fields are encrypted with your master key and become unreadable even to the server and the administrator.') }}</p>
            <div class="fl-row"><button type="button" class="btn sm primary" @click="openEncSetup">{{ t('Set master key') }}</button></div>
          </template>
        </section>

        <section class="set-group" v-show="settingsTab === 'backup'">
          <h3><span class="ic">💾</span>{{ t('Backup / Restore') }}</h3>
          <p class="dim tiny">{{ t('Save all collections, records, settings and attachments to a ZIP encrypted with your login password.') }}</p>
          <div class="fl-row">
            <button type="button" class="btn sm" @click="openBackup">{{ t('🔒 Download all data') }}</button>
            <button type="button" class="btn sm" @click="openRestore">{{ t('♻ Restore from backup') }}</button>
          </div>
        </section>
      </div>
      <div class="modal-foot">
        <button class="btn" @click="modal=null">{{ t('Cancel') }}</button>
        <button class="btn primary" @click="saveSettings">{{ t('Save') }}</button>
      </div>
    </div>
  </div>

  <!-- 作成時：保存フォルダ名が他コレクションと衝突（そのまま使う／連番を付ける） -->
  <div v-if="modal && modal.type==='folderConflict'" class="modal-mask" @click.self="cancelFolderConflict()">
    <div class="modal">
      <div class="modal-head"><h3>📁 {{ t('Folder name already in use') }}</h3><button class="icon-btn" @click="cancelFolderConflict()">✕</button></div>
      <div class="modal-body">
        <p style="margin-top:0">{{ t('Another collection already uses a folder with this name. Use the same folder? Choosing No creates it with a number added.') }}</p>
        <p v-if="pendingCreate" style="font-size:12px;color:var(--muted)">📁 {{ pendingCreate.folder }}</p>
      </div>
      <div class="modal-foot">
        <button class="btn" :disabled="busy" @click="cancelFolderConflict()">{{ t('Cancel') }}</button>
        <button class="btn" :disabled="busy" @click="resolveFolderConflict(false)">{{ t('No') }}</button>
        <button class="btn primary" :disabled="busy" @click="resolveFolderConflict(true)">{{ t('Yes') }}</button>
      </div>
    </div>
  </div>

  <!-- コレクション削除の確認（保存フォルダも消すか尋ねる／既定は消さない） -->
  <div v-if="modal && modal.type==='delColl' && current" class="modal-mask" @click.self="!modal.busy && (modal=null)">
    <div class="modal">
      <div class="modal-head"><h3>🗑 {{ t('Delete collection') }}</h3><button class="icon-btn" :disabled="modal.busy" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <p style="margin-top:0">{{ t('Delete the collection “{name}” and all its records. Are you sure?', { name: current.name }) }}</p>
        <template v-if="current.files_folder">
          <label v-if="!current.folder_shared" class="confirm-check" style="align-items:flex-start;margin-top:6px">
            <input type="checkbox" v-model="modal.deleteFolder" />
            <span>{{ t('Also delete this collection’s save folder') }}<br><span style="font-size:12px;color:var(--muted)">📁 {{ current.files_folder }}</span></span>
          </label>
          <p v-else style="font-size:13px;color:var(--muted);margin-top:6px">📁 {{ current.files_folder }}<br>{{ t('The save folder is used by another collection, so it is not deleted. Delete it manually if you need to.') }}</p>
        </template>
        <p v-if="modal.deleteFolder && modal.folderHasData" style="color:var(--danger);font-size:13px;background:color-mix(in srgb,var(--danger) 12%,transparent);padding:8px 10px;border-radius:8px;margin-top:10px">{{ t('The saved data will be moved to the trash.') }}</p>
      </div>
      <div class="modal-foot">
        <button class="btn" :disabled="modal.busy" @click="modal=null">{{ t('Cancel') }}</button>
        <button class="btn danger" :disabled="modal.busy" @click="doDeleteCollection">{{ t('Delete') }}</button>
      </div>
    </div>
  </div>

  <!-- スナップショット（コレクション単位の変更履歴） -->
  <!-- Versions of a collection, by session (owner, 2026-09-29) -->
  <div v-if="sessVers.open" class="modal-mask" @click.self="sessVers.open=false">
    <div class="modal">
      <div class="modal-head"><h3>🗂 {{ t('Versions') }}<span v-if="current" style="font-weight:400;font-size:14px;color:var(--muted)"> — {{ current.icon }} {{ current.name }}</span></h3><button class="icon-btn" @click="sessVers.open=false">✕</button></div>
      <div class="modal-body">
        <div v-if="!sessVers.list.length" class="empty"><p>{{ t('No versions yet. One begins when a record is changed or deleted.') }}</p></div>
        <div v-else class="hist-list">
          <div v-for="v in sessVers.list" :key="v.id" class="hist-row">
            <span class="hist-when">{{ fmtHistTime(v.started_at) }} – {{ fmtHistTime(v.updated_at) }}</span>
            <span class="hist-sum">{{ t('Changed {c} · deleted {d} · added {a}', { c: v.changed, d: v.deleted, a: v.added }) }}<span v-if="v.fields"> · {{ t('Fields changed') }}</span> <span v-if="v.current" class="hist-tag">{{ t('This session') }}</span></span>
            <button class="btn xs" :disabled="busy" @click="restoreSessVersion(v)">↶ {{ t('Back to before this') }}</button>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div v-if="modal && modal.type==='history'" class="modal-mask" @click.self="modal=null">
    <div class="modal">
      <div class="modal-head"><h3>🕐 {{ t('Snapshots') }}<span v-if="current" style="font-weight:400;font-size:14px;color:var(--muted)"> — {{ current.icon }} {{ current.name }}</span></h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <div class="hist-bar" style="display:flex;gap:8px;align-items:center;margin-bottom:10px">
          <button class="btn sm" :disabled="!undoTop || busy" @click="doUndo">↶ {{ t('Undo last change') }}</button>
          <span style="flex:1"></span>
          <button v-if="history.length" class="btn sm danger" @click="clearHistoryConfirm">{{ t('Clear snapshots') }}</button>
        </div>
        <div style="font-size:12px;color:var(--muted);margin-bottom:8px">{{ t('Newest first. “Restore to here” undoes that change and every change above it.') }}</div>
        <div v-if="!history.length" class="empty"><p>{{ t('No snapshots recorded yet.') }}</p></div>
        <div v-else class="hist-list">
          <div v-for="g in historyGroups" :key="g.key" class="hist-row hist-snap" :class="{done: g.undone}" :title="snapDetail(g.head)">
            <span class="hist-icon">{{ snapIcon(g.head.op) }}</span>
            <div class="hist-main">
              <div class="hist-head">
                <span class="hist-op">{{ snapOpLabel(g.head.op) }}</span>
                <span class="hist-sum">{{ snapTarget(g) }}</span>
                <span class="hist-when">{{ fmtHistTime(g.head.created_at) }}</span>
              </div>
              <ul v-if="snapLines(g).length" class="hist-lines">
                <li v-for="(ln, i) in snapLines(g)" :key="i" :class="ln.cls">{{ ln.text }}</li>
              </ul>
            </div>
            <span v-if="g.undone" class="hist-tag">{{ t('undone') }}</span>
            <button v-else class="btn xs" :disabled="busy" @click="restoreTo(g.last)" :title="t('Undo this change and everything newer')">↶ {{ t('Restore to here') }}</button>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- 全データのバックアップ -->
  <div v-if="modal && modal.type==='backup'" class="modal-mask">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('🔒 Download all data') }}</h3><button class="icon-btn" :disabled="backupForm.busy" @click="modal=null">✕</button></div>
      <form class="modal-body" @submit.prevent="doBackup">
        <p v-if="!backupForm.own" style="margin-top:0;font-size:13px;color:var(--muted)">{{ t('Enter your login password. The archive (ZIP) is encrypted with the same password.') }}</p>
        <div class="field"><label>{{ t('Login password') }}</label><input type="password" v-model="backupForm.password" autocomplete="current-password" autofocus /></div>
        <label class="confirm-check"><input type="checkbox" v-model="backupForm.own" /> {{ t('Give the archive a password of its own') }}</label>
        <template v-if="backupForm.own">
          <div class="field" style="margin-top:8px"><label>{{ t('Archive password') }}</label><input type="password" v-model="backupForm.archive" autocomplete="new-password" /></div>
          <div class="field"><label>{{ t('Archive password (again)') }}</label><input type="password" v-model="backupForm.archive2" autocomplete="new-password" /></div>
          <p style="font-size:13px;color:var(--muted);margin-top:0">{{ t('Keep this password safe: the archive cannot be opened without it.') }}</p>
        </template>
        <div v-if="backupForm.err" style="color:var(--danger);font-size:13px">{{ backupForm.err }}</div>
        <div v-if="backupForm.busy" style="font-size:13px;color:var(--muted)">{{ t('Creating…') }}</div>
      </form>
      <div class="modal-foot">
        <button class="btn" :disabled="backupForm.busy" @click="modal=null">{{ t('Cancel') }}</button>
        <button class="btn primary" :disabled="backupForm.busy" @click="doBackup">{{ t('Download') }}</button>
      </div>
    </div>
  </div>

  <!-- バックアップから復元 -->
  <div v-if="modal && modal.type==='restore'" class="modal-mask">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('♻ Restore from backup') }}</h3><button class="icon-btn" :disabled="restoreForm.busy" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <label class="filepick">
          <input type="file" accept=".zip" @change="onRestoreFile" />
          <span class="btn sm">{{ t('📄 Choose file') }}</span>
          <span class="filepick-name">{{ restoreForm.fileName || t('Backup file (.zip)') }}</span>
        </label>
        <div class="field" style="margin-top:12px"><label>{{ t('Login password') }}</label><input type="password" v-model="restoreForm.password" autocomplete="current-password" /></div>
        <div class="field"><label>{{ t('Archive password (if it has one of its own)') }}</label><input type="password" v-model="restoreForm.archive" autocomplete="off" /><div style="font-size:12px;color:var(--muted);margin-top:4px">{{ t('Leave empty if the archive was made with your login password.') }}</div></div>
        <div class="field">
          <label>{{ t('Restore method') }}</label>
          <div class="radios">
            <label><input type="radio" value="overwrite" v-model="restoreForm.mode" /> {{ t('Overwrite (delete and replace existing data)') }}</label>
            <label><input type="radio" value="merge" v-model="restoreForm.mode" /> {{ t('Merge (import only non-duplicate records)') }}</label>
            <label><input type="radio" value="add" v-model="restoreForm.mode" /> {{ t('Add (as new collections)') }}</label>
          </div>
        </div>
        <template v-if="restoreForm.mode==='overwrite'">
          <p style="color:var(--danger);font-size:13px;background:color-mix(in srgb,var(--danger) 12%,transparent);padding:8px 10px;border-radius:8px">{{ t('⚠️ Overwriting replaces ALL existing data (collections, records, settings).') }}</p>
          <label class="confirm-check"><input type="checkbox" v-model="restoreForm.confirm" /> {{ t('I understand the above and confirm the restore') }}</label>
        </template>
        <div v-if="restoreForm.err" style="color:var(--danger);font-size:13px;margin-top:8px">{{ restoreForm.err }}</div>
        <div v-if="restoreForm.busy" style="font-size:13px;color:var(--muted);margin-top:8px">{{ t('Restoring…') }}</div>
      </div>
      <div class="modal-foot">
        <button class="btn" :disabled="restoreForm.busy" @click="modal=null">{{ t('Cancel') }}</button>
        <button class="btn" :class="restoreForm.mode==='overwrite' ? 'danger' : 'primary'" :disabled="restoreForm.busy || (restoreForm.mode==='overwrite' && !restoreForm.confirm)" @click="doRestore">{{ t('Restore') }}</button>
      </div>
    </div>
  </div>

  <!-- 暗号化を有効にする -->
  <div v-if="modal && modal.type==='encSetup'" class="modal-mask">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('🔒 Enable encryption') }}</h3><button class="icon-btn" :disabled="encForm.busy" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <p style="margin-top:0;font-size:13px">{{ t('Secret fields (passwords, PINs, card numbers, etc.) are encrypted with the ') }}<b>{{ t('Master key') }}</b>{{ t(' you enter on this device. The master key is never given to the server or the administrator. Names, URLs, etc. are not encrypted (for search and sorting).') }}</p>
        <p style="color:var(--danger);font-size:13px;background:color-mix(in srgb,var(--danger) 12%,transparent);padding:8px 10px;border-radius:8px">⚠️ {{ t('If you forget the master key, your encrypted secret fields ') }}<b>{{ t('can never be recovered') }}</b>{{ t('. Be sure to keep it somewhere safe.') }}</p>
        <div class="field"><label>{{ t('Master key (8+ characters)') }}</label><input type="password" v-model="encForm.next" autocomplete="new-password" /></div>
        <div class="field"><label>{{ t('Enter it again to confirm') }}</label><input type="password" v-model="encForm.next2" autocomplete="new-password" /></div>
        <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:var(--muted)"><input type="checkbox" v-model="encForm.remember" /> {{ t('Remember on this device (no re-entry until logout)') }}</label>
        <div v-if="encForm.err" style="color:var(--danger);font-size:13px;margin-top:8px">{{ encForm.err }}</div>
        <div v-if="encForm.busy" style="font-size:13px;color:var(--muted);margin-top:8px">{{ t('Encrypting…') }} {{ encForm.progress }}{{ t('(please do not close the page)') }}</div>
      </div>
      <div class="modal-foot">
        <button class="btn" :disabled="encForm.busy" @click="modal=null">{{ t('Cancel') }}</button>
        <button class="btn primary" :disabled="encForm.busy" @click="enableEncryption">{{ t('Enable and encrypt') }}</button>
      </div>
    </div>
  </div>

  <!-- マスターキー変更 -->
  <div v-if="modal && modal.type==='encChange'" class="modal-mask">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('🔑 Change master key') }}</h3><button class="icon-btn" :disabled="encForm.busy" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <p style="margin-top:0;font-size:13px;color:var(--muted)">{{ t('All secret fields are re-encrypted with the new master key. Please do not close the page while this runs.') }}</p>
        <div class="field"><label>{{ t('Current master key') }}</label><input type="password" v-model="encForm.cur" autocomplete="off" /></div>
        <div class="field"><label>{{ t('New master key (8+ characters)') }}</label><input type="password" v-model="encForm.next" autocomplete="new-password" /></div>
        <div class="field"><label>{{ t('Enter it again to confirm') }}</label><input type="password" v-model="encForm.next2" autocomplete="new-password" /></div>
        <div v-if="encForm.err" style="color:var(--danger);font-size:13px">{{ encForm.err }}</div>
        <div v-if="encForm.busy" style="font-size:13px;color:var(--muted)">{{ t('Re-encrypting…') }} {{ encForm.progress }}</div>
      </div>
      <div class="modal-foot">
        <button class="btn" :disabled="encForm.busy" @click="modal=null">{{ t('Cancel') }}</button>
        <button class="btn primary" :disabled="encForm.busy" @click="changeMasterKey">{{ t('Change') }}</button>
      </div>
    </div>
  </div>

  <!-- マスターパスワード削除（平文化して暗号化を解除） -->
  <div v-if="modal && modal.type==='encRemove'" class="modal-mask">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('🗝️ Remove master key') }}</h3><button class="icon-btn" :disabled="encForm.busy" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <p style="margin-top:0;font-size:13px">{{ t('All secret fields are decrypted and saved back as plain text, then encryption is turned off. Enter your current master key to continue.') }}</p>
        <p style="color:var(--danger);font-size:13px;background:color-mix(in srgb,var(--danger) 12%,transparent);padding:8px 10px;border-radius:8px">⚠️ {{ t('After this, secret fields are stored in plain text and become readable by the server and the administrator.') }}</p>
        <div class="field"><label>{{ t('Current master key') }}</label><input type="password" v-model="encForm.cur" autocomplete="off" /></div>
        <div v-if="encForm.err" style="color:var(--danger);font-size:13px">{{ encForm.err }}</div>
        <div v-if="encForm.busy" style="font-size:13px;color:var(--muted)">{{ t('Decrypting…') }} {{ encForm.progress }}</div>
      </div>
      <div class="modal-foot">
        <button class="btn" :disabled="encForm.busy" @click="modal=null">{{ t('Cancel') }}</button>
        <button class="btn danger" :disabled="encForm.busy" @click="removeEncryption">{{ t('Remove and decrypt') }}</button>
      </div>
    </div>
  </div>

  <!-- 一括削除（厳重確認） -->
  <div v-if="modal && modal.type==='bulkDelete'" class="modal-mask" @click.self="modal=null">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('⚠️ Delete records') }}</h3><button class="icon-btn" @click="modal=null">✕</button></div>
      <div class="modal-body">
        <p style="font-size:15px;margin-top:0">{{ tn('Permanently delete the {n} selected records.', selectedIds.length, 'Permanently delete the {n} selected record.') }}</p>
        <p style="color:var(--danger);font-size:13px">{{ t('This action cannot be undone. Deleted data cannot be recovered.') }}</p>
        <label class="confirm-check"><input type="checkbox" v-model="delConfirm" /> {{ t('I understand the above and confirm the deletion') }}</label>
      </div>
      <div class="modal-foot">
        <button class="btn" @click="modal=null">{{ t('Cancel') }}</button>
        <button class="btn danger" :disabled="!delConfirm || busy" @click="commitBulkDelete">{{ tn('Delete {n} items', selectedIds.length, 'Delete {n} item') }}</button>
      </div>
    </div>
  </div>

  <!-- 項目変更でデータ削除が発生する場合の厳重確認 -->
  <div v-if="modal && modal.type==='schemaMigrate' && schemaPlan" class="modal-mask" @click.self="cancelSchemaMigrate">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('⚠️ This change will delete data') }}</h3><button class="icon-btn" @click="cancelSchemaMigrate">✕</button></div>
      <div class="modal-body">
        <p style="font-size:14px;margin-top:0">{{ t('Saving these field changes will delete the following existing data:') }}</p>
        <ul style="margin:8px 0;padding-left:20px;color:var(--danger);font-size:13px">
          <li v-for="(l,i) in schemaPlan.destructive" :key="i" style="margin:3px 0">{{ l }}</li>
        </ul>
        <p style="color:var(--danger);font-size:13px">{{ t('This action cannot be undone. Deleted data cannot be recovered.') }}</p>
        <div v-if="schemaPlan.safe.length" style="font-size:13px;color:var(--muted);margin-top:8px">
          {{ t('The following non-destructive changes will also be applied:') }}
          <ul style="margin:6px 0 0;padding-left:20px"><li v-for="(l,i) in schemaPlan.safe" :key="'s'+i" style="margin:3px 0">{{ l }}</li></ul>
        </div>
        <label class="confirm-check"><input type="checkbox" v-model="schemaAck" /> {{ t('I understand the above and confirm the deletion') }}</label>
      </div>
      <div class="modal-foot">
        <button class="btn" @click="cancelSchemaMigrate">{{ t('Cancel') }}</button>
        <button class="btn danger" :disabled="!schemaAck || busy" @click="confirmSchemaMigrate">{{ t('Delete and save') }}</button>
      </div>
    </div>
  </div>

  <!-- 画像トリミング -->
  <div v-if="cropper.open" class="modal-mask cropper-mask" @click.self="cropper.open=false">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('✂ Crop image') }}</h3><button class="icon-btn" @click="cropper.open=false">✕</button></div>
      <div class="modal-body" style="display:flex;flex-direction:column;align-items:center;gap:10px">
        <p style="margin:0;color:var(--muted);font-size:12px;align-self:flex-start">{{ t('Drag the box to move, drag a corner to resize.') }}{{ cropper.ratioLabel==='free' ? t('Free ratio') : t('Ratio {r}', {r: cropper.ratioLabel}) }} {{ t('/ Output width {w}px', {w: cropper.out}) }}</p>
        <div class="crop-stage" :style="{width: cropper.dispW+'px', height: cropper.dispH+'px'}">
          <img :src="cropper.src" class="crop-img" draggable="false" :style="{width: cropper.dispW+'px', height: cropper.dispH+'px'}" />
          <div class="crop-box" :style="{left:cropper.box.x+'px', top:cropper.box.y+'px', width:cropper.box.w+'px', height:cropper.box.h+'px'}" @pointerdown.prevent="cropDown($event,'move',null)">
            <span class="crop-h tl" @pointerdown.prevent.stop="cropDown($event,'resize','tl')"></span>
            <span class="crop-h tr" @pointerdown.prevent.stop="cropDown($event,'resize','tr')"></span>
            <span class="crop-h bl" @pointerdown.prevent.stop="cropDown($event,'resize','bl')"></span>
            <span class="crop-h br" @pointerdown.prevent.stop="cropDown($event,'resize','br')"></span>
          </div>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn" @click="cropper.open=false">{{ t('Cancel') }}</button>
        <button class="btn primary" :disabled="cropper.busy" @click="confirmCrop">{{ t('Crop and use') }}</button>
      </div>
    </div>
  </div>

  <!-- ノート選択（Notesアプリ連携） -->
  <div v-if="notePicker.open" class="modal-mask cropper-mask" @click.self="notePicker.open=false">
    <div class="modal">
      <div class="modal-head"><h3>{{ t('📝 Attach a note') }}</h3><button class="icon-btn" @click="notePicker.open=false">✕</button></div>
      <div class="modal-body">
        <div v-if="notePicker.loading" class="empty"><p>{{ t('Loading…') }}</p></div>
        <div v-else-if="notePicker.error" class="empty"><p>{{ t('Could not load notes.') }}<br>{{ notePicker.error }}</p></div>
        <template v-else-if="notePicker.step==='cat'">
          <p style="margin-top:0;color:var(--muted);font-size:13px">{{ t('Please choose a category.') }}</p>
          <div v-if="!notePicker.categories.length" class="empty"><p>{{ t('No notes.') }}<br>{{ t('Create them in the Notes app.') }}</p></div>
          <div v-else class="note-list">
            <button v-for="c in notePicker.categories" :key="c.name" type="button" class="note-item" @click="selectNoteCategory(c.name)">
              <span class="ni-title">📂 {{ c.name || t('(no category)') }}</span>
              <span class="ni-cat">{{ c.count }}</span>
            </button>
          </div>
        </template>
        <template v-else>
          <button type="button" class="btn sm" style="margin-bottom:10px" @click="notePicker.step='cat'">{{ t('← Back to categories') }}</button>
          <div style="font-size:12px;color:var(--muted);margin-bottom:6px">📂 {{ notePicker.category || t('(no category)') }}</div>
          <div v-if="!notesInCategory().length" class="empty"><p>{{ t('No notes in this category.') }}</p></div>
          <div v-else class="note-list">
            <button v-for="n in notesInCategory()" :key="n.id" type="button" class="note-item" @click="pickNote(n)">
              <span class="ni-title">{{ n.title || t('(untitled)') }}</span>
            </button>
          </div>
        </template>
      </div>
      <div class="modal-foot"><button class="btn" @click="notePicker.open=false">{{ t('Cancel') }}</button></div>
    </div>
  </div>

  <!-- ファイル選択（自前ブラウザ：未選択では「選択」を押せない） -->
  <div v-if="filePicker.open" class="modal-mask cropper-mask" @click.self="fpCancel()">
    <div class="modal">
      <div class="modal-head"><h3>📂 {{ filePicker.mode==='folder' ? t('Choose a folder') : (filePicker.mode==='image' ? t('Choose an image') : t('Choose a file')) }}</h3><button class="icon-btn" @click="fpCancel()">✕</button></div>
      <div class="modal-body">
        <div class="fp-path">
          <button type="button" class="btn sm" :disabled="filePicker.parent===null || filePicker.loading" @click="fpUp()">{{ t('⬆ Up') }}</button>
          <span class="fp-cur">/{{ filePicker.path }}</span>
        </div>
        <div v-if="filePicker.loading" class="empty"><p>{{ t('Loading…') }}</p></div>
        <div v-else-if="filePicker.error" class="empty"><p>{{ filePicker.error }}</p></div>
        <div v-else-if="!fpVisible.length" class="empty"><p>{{ t('Nothing to show.') }}</p></div>
        <div v-else class="note-list fp-list">
          <button v-for="x in fpVisible" :key="x.path" type="button" class="note-item fp-item"
                  :class="{sel: filePicker.selected && filePicker.selected.path===x.path}"
                  @click="fpClick(x)" @dblclick="fpDbl(x)">
            <span class="ni-title">{{ x.is_dir ? '📁' : fpIcon(x) }} {{ x.name }}</span>
            <span class="ni-cat">{{ x.is_dir ? '›' : '' }}</span>
          </button>
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" @click="fpCancel()">{{ t('Cancel') }}</button>
        <button v-if="filePicker.mode==='folder'" type="button" class="btn primary" @click="fpConfirmFolder()">{{ t('Select this folder') }}</button>
        <button v-else type="button" class="btn primary" :disabled="!filePicker.selected" @click="fpConfirm()">{{ t('Select') }}</button>
      </div>
    </div>
  </div>

  <!-- One icon picker shared by every place that sets an icon (collection settings,
       template editor, CSV/JSON import, Contacts import, Tables import). -->
  <template v-if="iconPickerOpen">
    <div class="emoji-backdrop" @click="iconPickerOpen = false"></div>
    <div class="emoji-popup" @click.stop>
      <input class="emoji-search" v-model="emojiQuery" :placeholder="t('Search emoji')" />
      <div class="emoji-tabs">
        <button type="button" class="emoji-tab" v-for="g in iconGroupsAll" :key="g.key"
                :class="{sel: !emojiQuery && emojiTab===g.key}" :title="t(g.key)"
                @click="emojiTab = g.key; emojiQuery = ''">{{ g.tab }}</button>
      </div>
      <div class="emoji-palette">
        <div class="emoji-cat">{{ emojiQuery ? tn('{n} items', emojiShown.length, '{n} item') : t(emojiTab) }}</div>
        <div v-if="emojiLoading" class="emoji-none">{{ t('Loading…') }}</div>
        <div v-else-if="!emojiShown.length" class="emoji-none">{{ t('No matching emoji') }}</div>
        <div class="emoji-grid">
          <button type="button" class="emoji-btn" v-for="em in emojiShown" :key="em"
                  :class="{sel: iconTargetValue===em}" @click="pickIcon(em)" :title="emojiName(em)">{{ em }}</button>
        </div>
      </div>
    </div>
  </template>

  <!-- One password generator shared by every secret field and by the share password.
       Lives at root level so it can float above the record dialog. -->
  <template v-if="pwgen.open">
    <div class="emoji-backdrop" @click="closePwGen()"></div>
    <div class="pwgen-popup" @click.stop>
      <div class="pwgen-head"><span>🎲 {{ t(pwgen.target === 'defaults' ? 'Password generator defaults' : 'Password generator') }}</span><button type="button" class="icon-btn" @click="closePwGen()">✕</button></div>
      <div class="pwgen-out">
        <input class="pwgen-val" v-model="pwgen.value" spellcheck="false" autocorrect="off" autocapitalize="off"
               autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore data-form-type="other" />
        <button type="button" class="icon-btn" @click="pwgenMake()" :title="t('Regenerate')">🔄</button>
        <button type="button" class="icon-btn" @click="copyVal(pwgen.value)" :title="t('Copy')">⧉</button>
      </div>
      <div class="pwgen-meter"><div class="pwgen-bar" :class="pwgenStrength.cls" :style="{width: pwgenStrength.pct + '%'}"></div></div>
      <div class="pwgen-strength">
        <span :class="pwgenStrength.cls">{{ t(pwgenStrength.label) }}</span>
        <span class="muted">{{ t('{bits} bits of entropy', {bits: pwgenStrength.bits}) }}<span v-if="pwgenCombos"> {{ pwgenCombos }}</span></span>
      </div>
      <div class="pwgen-row">
        <span class="sub">{{ t('Length') }}</span>
        <input type="range" :min="pwgenMin" :max="pwgenMax" v-model.number="pwgen.len" @input="pwgenSetLen()" />
        <input type="number" class="pwgen-num" :min="pwgenMin" :max="pwgenMax" v-model.number="pwgen.len" @change="pwgenSetLen()" />
      </div>
      <div v-if="pwgenIsHex" class="pwgen-opts">
        <div class="pwgen-note">{{ t('Hexadecimal field: fixed 0–9 A–F alphabet.') }}</div>
      </div>
      <template v-else>
        <div class="pwgen-classes">
          <div class="pwgen-hdr"><span>{{ t('Character types') }}</span><span class="pwgen-mmhdr">{{ t('min') }} / {{ t('max') }}</span></div>
          <div class="pwgen-cls" v-for="c in pwgenClassRows" :key="c.k" :class="{dis: !c.avail}">
            <label class="pwgen-cls-on">
              <input type="checkbox" :checked="pwgen[c.k]" :disabled="!c.avail" @change="pwgenToggle(c.k, $event)" /> {{ t(c.label) }}
            </label>
            <span class="pwgen-mm" v-if="c.avail && pwgen[c.k] && c.set.length">
              <input type="number" min="0" :max="pwgenMax" :value="pwgen.min[c.k]" @change="pwgenSetMin(c.k, $event.target.value)" :title="t('Minimum count')" />
              <span class="pwgen-mm-sep">/</span>
              <input type="number" min="0" :max="pwgenMax" :value="pwgen.max[c.k] == null ? '' : pwgen.max[c.k]" :placeholder="t('∞')" @change="pwgenSetMax(c.k, $event.target.value)" :title="t('Maximum count (blank = no limit)')" />
            </span>
          </div>
        </div>
        <div v-if="pwgenSymbolsAvail && pwgen.symbols" class="pwgen-symsel">
          <div class="pwgen-symsel-head">
            <span class="sub">{{ t('Allowed symbols') }}</span>
            <button type="button" class="pwgen-mini" @click="pwgenAllSymbols(true)">{{ t('All') }}</button>
            <button type="button" class="pwgen-mini" @click="pwgenAllSymbols(false)">{{ t('None') }}</button>
          </div>
          <div class="pwgen-symgrid">
            <button type="button" class="pwgen-sym" v-for="s in pwgenSymbolChips" :key="s.ch"
                    :class="{sel: s.on, dis: s.lookalike && pwgen.noLookalike}"
                    :title="s.lookalike && pwgen.noLookalike ? t('Excluded as a look-alike') : ''"
                    @click="pwgenToggleSymbol(s.ch)">{{ s.ch }}</button>
          </div>
        </div>
        <div class="pwgen-opts">
          <label :class="{dis: !pwgenFirstAlphaUsable}">
            <input type="checkbox" v-model="pwgen.firstAlpha" :disabled="!pwgenFirstAlphaUsable" @change="pwgenMake()" /> {{ t('Start the first character with a letter (not a digit or symbol)') }}
          </label>
          <label :class="{dis: !pwgenLookalikeUsable}">
            <input type="checkbox" v-model="pwgen.noLookalike" :disabled="!pwgenLookalikeUsable" @change="pwgenReconcile(); pwgenMake()" /> {{ t('Exclude look-alike characters (0 O 1 l I |)') }}
          </label>
        </div>
      </template>
      <div v-if="pwgenNote" class="pwgen-note">📏 {{ pwgenNote }}</div>
      <div v-if="pwgen.err" class="pwgen-err">⚠️ {{ pwgen.err }}</div>
      <div class="pwgen-foot">
        <button type="button" class="btn sm" @click="closePwGen()">{{ t('Cancel') }}</button>
        <button type="button" class="btn sm primary" :disabled="!pwgen.value" @click="pwgenApply()">{{ t(pwgen.target === 'defaults' ? 'Save as defaults' : 'Use this password') }}</button>
      </div>
    </div>
  </template>

  <div v-if="toast" class="toast">{{ toast }}</div>
  <!-- The hint a button or a label carries in its title, shown by the app instead of the browser, which
       puts it at the pointer where the hand pointer lies over its first letters (the owner, 2026-12-17). -->
  <div v-if="tip.show" class="rb-tip" role="tooltip" :style="{left: tip.x + 'px', top: tip.y + 'px'}">{{ tip.text }}</div>
</div>

<!-- The right button (the owner, 2026-10-04). The browser's own menu is kept away everywhere in
     the app (ctxInstall) and this one stands in, with only what the screen already offers; the
     items call the same methods as the buttons do. A secret field is never on it. mousedown is
     swallowed so a text box under the pointer keeps its focus and its selection for Cut/Copy. -->
<div v-if="ctx.open" class="rb-ctxmenu" :style="{ left: ctx.x + 'px', top: ctx.y + 'px' }" @mousedown.prevent @contextmenu.prevent>
  <div class="hd" v-if="ctx.title">{{ ctx.title }}</div>
  <template v-for="(it, i) in ctx.items" :key="i">
    <div v-if="it.sep" class="sep"></div>
    <button v-else type="button" class="ci" :class="{ danger: it.danger }" :disabled="it.disabled" @click="ctxRun(it)"><span>{{ it.label }}</span><span v-if="it.key" class="s">{{ it.key }}</span></button>
  </template>
</div>
`;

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
    template: TEMPLATE,
  }).mount('#regibase-root');
})();
