/**
 * RegiBase's page as it is shipped (js/regibase.dist.js) in a real browser, its requests
 * answered by RegiBase on the test database (dbserver.php): for what the boxes and buttons do.
 * Needs RB_TEST_DB_SOCKET (dbworld.php), Playwright and Chrome.
 *
 *   const srv = await server({ fresh: true });          from page.mjs
 *   const { page, close } = await realPage(srv);        page: Playwright's
 *
 * RB_DIST   the regibase.dist.js under test (default: this app's); goes with REGIBASE_LIB
 */
import { chromium } from '/root/editbase-tests/pw.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const app = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function realPage(srv, { uid = 'alice' } = {}) {
  const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const page = await b.newPage({ viewport: { width: 1300, height: 900 } });
  const errors = []; page.on('pageerror', (e) => errors.push(String(e).slice(0, 300)));
  await page.route('http://localhost:8123/**', async (r) => {
    const u = r.request().url(); const at = u.indexOf('/api/');
    if (at < 0) return r.fulfill({ status: u.endsWith('/') ? 200 : 404, contentType: 'text/html', body: '<!doctype html><title>t</title><div id="content"><div id="regibase-root"></div></div>' });
    let params = {}; try { params = JSON.parse(r.request().postData() || '{}'); } catch (e) { /* an upload */ }
    const a = await srv.send({ verb: r.request().method(), path: u.slice(at + 5), params, uid, browser: 'browser-real0001' });
    return typeof a.body === 'string'
      ? r.fulfill({ status: a.status, contentType: 'text/plain', body: a.body })
      : r.fulfill({ status: a.status, contentType: 'application/json', body: JSON.stringify(a.body) });
  });
  await page.goto('http://localhost:8123/');
  await page.addStyleTag({ content: readFileSync(join(app, 'css/regibase.css'), 'utf8') });
  await page.evaluate((u) => { window.OC = { getCurrentUser: () => ({ uid: u }), getLanguage: () => 'en', generateUrl: (x) => x, requestToken: 'x', webroot: '' }; window.t = (a, s, v) => (v ? String(s).replace(/\{(\w+)\}/g, (m, k) => (v[k] != null ? v[k] : m)) : s); }, uid);
  for (const f of ['vue.runtime.global.prod.js', 'vue-private.js', 'vendor/kdbxweb.min.js', 'vendor/argon2.umd.min.js', 'pwmanager.js']) await page.addScriptTag({ content: readFileSync(join(app, 'js', f), 'utf8') });
  await page.addScriptTag({ content: readFileSync(process.env.RB_DIST || join(app, 'js/regibase.dist.js'), 'utf8') });
  await page.waitForTimeout(600);
  return { page, errors, close: () => b.close() };
}
