/**
 * The page's own script (js/regibase.js) without a browser: its component is taken as it is,
 * Vue and the DOM are stand-ins, and its requests go to RegiBase on the test database
 * (dbserver.php). For what the page does with keys and values, not for how it looks.
 *
 *   const srv = await server({ fresh: true });      needs RB_TEST_DB_SOCKET (see dbworld.php); files: true for attachments
 *   const p = await page(srv, { browser: 'browser-1' });
 *   await p.vm.selectCollection(id);
 *
 * RB_JS   the regibase.js under test (default: this app's); goes with REGIBASE_LIB
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));

/** @returns {Promise<null|{send(q:object):Promise<object>, sql(s:string,a?:any[]):Promise<object[]>, stop():void}>} null: no database, said so */
export async function server({ fresh = false, files = false } = {}) {
  const php = spawn('php', [join(here, 'dbserver.php'), ...(fresh ? ['--fresh'] : []), ...(files ? ['--files'] : [])], { stdio: ['pipe', 'pipe', 'inherit'] });
  const wait = []; let first;
  const ready = new Promise((r) => { first = r; });
  const lines = createInterface({ input: php.stdout });
  lines.on('line', (l) => {
    if (first) { const f = first; first = null; f(l); return; }
    const w = wait.shift();
    if (w) w(l);
  });
  php.on('exit', () => { if (first) first(''); while (wait.length) wait.shift()('{"status":500,"body":{"error":"the server ended"}}'); });
  const l = await ready;
  if (/^SKIPPED/.test(l)) { console.log(l); return null; }
  if (l !== 'ready') { console.log('FAIL  the test server did not start: ' + l); process.exit(1); }
  const send = (q) => new Promise((r) => { wait.push((x) => { try { r(JSON.parse(x)); } catch (e) { r({ status: 500, body: { error: x } }); } }); php.stdin.write(JSON.stringify(q) + '\n'); });
  return { send, sql: async (sql, args = []) => (await send({ sql, args })).rows, stop: () => php.stdin.end() };
}

/** A tab. opt: uid, browser, slow() -> ms to wait before a request, fastKdf: one PBKDF2 round (same keys for the same password). */
export async function page(srv, opt = {}) {
  const store = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), clear: () => m.clear(), get length() { return m.size; }, key: (i) => [...m.keys()][i] }; };
  const quiet = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : quiet()), apply: () => undefined, set: () => true });
  const el = () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, dataset: {}, setAttribute() {}, getAttribute: () => '', appendChild() {}, removeChild() {}, remove() {}, click() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [], focus() {} });
  const said = [];
  let comp = null;
  const subtle = new Proxy(crypto.subtle, { get(t, k) {
    const f = t[k].bind(t);
    return opt.fastKdf && (k === 'deriveKey' || k === 'deriveBits') ? (a, ...r) => f({ ...a, iterations: 1 }, ...r) : f;
  } });
  const sandbox = {
    console, TextEncoder, TextDecoder, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, URL, URLSearchParams, Intl, atob, btoa, FormData, Blob, performance, structuredClone, queueMicrotask,
    crypto: { subtle, getRandomValues: (a) => crypto.getRandomValues(a) },
    location: { protocol: 'https:', href: 'https://test/apps/regibase/', hash: '', search: '', reload() {} }, history: { pushState() {}, replaceState() {}, back() {} }, navigator: { userAgent: 'test', clipboard: { writeText: async () => {} } },
    localStorage: store(), sessionStorage: store(), indexedDB: undefined, requestAnimationFrame: (f) => setTimeout(f, 0), matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {}, removeEventListener() {}, getComputedStyle: () => ({}), ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} },
    document: { cookie: 'rb_session=' + (opt.browser || 'browser-aaaaaaaa'), getElementById: () => el(), querySelector: () => null, querySelectorAll: () => [], createElement: el, body: el(), documentElement: el(), addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' },
    alert: (m) => { said.push(String(m)); }, confirm: (m) => { said.push(String(m)); return opt.confirm ? opt.confirm(String(m)) : true; }, prompt: (m, d) => (opt.prompt ? opt.prompt(m, d) : d),
    t: (app, s, vars) => (vars ? String(s).replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : m)) : s),
    OC: { getCurrentUser: () => ({ uid: opt.uid || 'alice' }), getLanguage: () => 'en', generateUrl: (u) => u, requestToken: 'x' },
    Vue: { createApp: (o) => { comp = o; return { mount() {}, component() {}, directive() {}, config: {}, use() {} }; }, h() {}, ref: (v) => ({ value: v }), reactive: (v) => v, nextTick: async (f) => f && f(), markRaw: (v) => v, toRaw: (v) => v },
  };
  const requests = [];
  sandbox.fetch = async (url, o = {}) => {
    if (opt.slow) await new Promise((r) => setTimeout(r, opt.slow()));
    const path = String(url).replace(/^.*\/api\//, '');
    let params = {};
    if (o.body instanceof FormData) { for (const [k, v] of o.body) params[k] = typeof v === 'string' ? v : null; if (o.body.get('backup')) params = { ...params, backup: undefined, dataUrl: await o.body.get('backup').text() }; } else if (o.body) params = JSON.parse(o.body);
    const verb = o.method || 'GET';
    const r = await srv.send({ verb, path, params, uid: opt.uid || 'alice', browser: opt.browser || 'browser-aaaaaaaa' });
    requests.push({ verb, path, params, status: r.status });
    const json = typeof r.body !== 'string';
    return { ok: r.status < 400, status: r.status, statusText: String(r.status), headers: { get: (h) => (h.toLowerCase() === 'content-type' ? (json ? 'application/json' : 'text/plain') : null) }, json: async () => r.body, text: async () => (json ? JSON.stringify(r.body) : r.body) };
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(process.env.RB_JS || join(here, '../js/regibase.js'), 'utf8'), sandbox);
  const self = Object.assign({}, comp.data.call({}), { $nextTick: async (f) => f && f(), $refs: {}, $el: el(), $forceUpdate() {}, $watch() {} });
  for (const [k, f] of Object.entries(comp.computed || {})) {
    const g = typeof f === 'function' ? f : f.get;
    Object.defineProperty(self, k, { get: () => g.call(self, self), set: f.set ? (v) => f.set.call(self, v) : undefined, configurable: true });
  }
  for (const [k, f] of Object.entries(comp.methods || {})) self[k] = f.bind(self);
  self.authenticated = true;
  await self.boot();
  const idle = async () => { for (let i = 0; i < 200 && self.autoEncBusy; i++) await new Promise((r) => setTimeout(r, 5)); };
  return {
    vm: self, said, requests, idle, sandbox,
    /** the master key typed in; true when it opened */
    async unlock(pw) { self.unlockKey = pw; self.unlockRemember = false; await self.doUnlock(); return self.enc.unlocked; },
    async setKey(pw) { self.openEncSetup(); Object.assign(self.encForm, { next: pw, next2: pw, remember: false }); await self.enableEncryption(); return self.encForm.err; },
    async changeKey(cur, pw) { self.openEncChange(); Object.assign(self.encForm, { cur, next: pw, next2: pw, remember: false }); await self.changeMasterKey(); return self.encForm.err; },
    async removeKey(cur) { self.openEncRemove(); self.encForm.cur = cur; await self.removeEncryption(); return self.encForm.err; },
    /** a record saved through the form; returns what the page said if it was not */
    async save(rec, values) {
      const n = said.length;
      if (rec) await self.editRecord(rec); else self.openNewRecord();
      Object.assign(self.form, values);
      await self.saveRecord(); await idle();
      return self.modal ? (said.slice(n).join(' | ') || 'not saved') : '';
    },
    async raw(verb, path, params = {}) { return srv.send({ verb, path, params, uid: opt.uid || 'alice', browser: opt.browser || 'browser-aaaaaaaa' }); },
  };
}
