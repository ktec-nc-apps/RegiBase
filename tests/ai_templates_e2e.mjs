/*
 * The AI templates on the real screens (test bed): the picker shows "AI memory" and "AI secrets";
 * choosing one shows its advice first (with the link to the guide in the user's language);
 * "Back" returns to the picker without creating anything; "Create collection" makes a collection
 * whose field keys are the ones the tool rb.mjs uses; a template without advice is created at once.
 * Run through /root/regibase-build/rb-pw-e2e.sh ai_templates_e2e.mjs
 */
import { chromium } from '/root/editbase-tests/pw.mjs';
const { USER_, PASS_, URL_ } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fail = 0;
const ok = (c, m, extra = '') => { console.log((c ? 'PASS  ' : 'FAIL  ') + m + (c ? '' : '  (' + extra + ')')); if (!c) fail++; };
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage', '--unsafely-treat-insecure-origin-as-secure=' + new URL(URL_).origin] });
const page = await (await b.newContext({ viewport: { width: 1200, height: 900 } })).newPage();
const errs = []; page.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
const vm = (src, arg) => page.evaluate(async ({ src, arg }) => { const el = document.querySelector('#regibase-root'); const p = (el.__vue_app__._instance || el.__vue_app__._container._vnode.component).proxy; return await (new Function('vm', 'arg', 'return (async () => {' + src + '})();'))(p, arg); }, { src, arg });
const api = (path, opts) => page.evaluate(async ({ path, opts }) => { const r = await fetch(OC.generateUrl('/apps/regibase/api/' + path), { headers: { 'Content-Type': 'application/json', requesttoken: OC.requestToken }, credentials: 'same-origin', ...(opts || {}) }); return r.json(); }, { path, opts });
await page.goto(URL_ + '/login'); await page.fill('#user', USER_); await page.fill('#password', PASS_); await page.click('button[type=submit]'); await sleep(2500);
await page.goto(URL_ + '/apps/regibase/'); for (let i = 0; i < 50; i++) { await sleep(300); if (await vm('return !!(vm && vm.collections);').catch(() => false)) break; }

for (const lang of ['en', 'ja']) {
  if (lang === 'ja') {
    // the template names come from the server, in the user's Nextcloud language
    await page.evaluate(async (u) => { await fetch(OC.linkToOCS('cloud/users', 2) + encodeURIComponent(u) + '?format=json', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'OCS-APIRequest': 'true', requesttoken: OC.requestToken }, credentials: 'same-origin', body: JSON.stringify({ key: 'language', value: 'ja' }) }); }, USER_);
    await page.goto(URL_ + '/apps/regibase/'); for (let i = 0; i < 50; i++) { await sleep(300); if (await vm('return !!(vm && vm.collections);').catch(() => false)) break; }
  }
  await vm('await vm.applyLanguage(arg); return 1;', lang); await sleep(300);
  const tpls = await api('templates');
  const mem = tpls.find((x) => x.key === 'ai_memory'); const sec = tpls.find((x) => x.key === 'ai_secrets');
  ok(mem && sec, `[${lang}] the templates list has AI memory and AI secrets`);
  ok(mem.guide.length === 4 && sec.guide.length === 3, `[${lang}] with 4 and 3 pieces of advice`, JSON.stringify([mem.guide.length, sec.guide.length]));
  if (lang === 'ja') ok(mem.name === 'AI メモリー' && /専用/.test(mem.guide[0]) && sec.name === 'AI 秘密情報', '[ja] names and advice are in Japanese', mem.name + ' / ' + mem.guide[0]);
  ok(JSON.stringify(mem.fields.map((f) => f.key)) === JSON.stringify(['title', 'kind', 'machine', 'creation_date', 'last_updated', 'memo']), `[${lang}] AI memory has the keys rb.mjs uses`);
  ok(JSON.stringify(sec.fields.map((f) => f.key)) === JSON.stringify(['title', 'kind', 'id', 'secret', 'url', 'body']) && sec.fields.find((f) => f.key === 'secret').secret === true, `[${lang}] AI secrets has the keys rb.mjs uses, the value is secret`);
}

// the picker → AI memory → the advice, not a collection
const before = (await api('collections')).length;
await vm('await vm.openNewCollection ? vm.openNewCollection() : (vm.modal = { type: "template" }); await vm.refreshTemplates(); return 1;'); await sleep(500);
const cards = await page.$$eval('.tpl-card .tpl-name', (a) => a.map((x) => x.textContent));
ok(cards.includes('AI メモリー') && cards.includes('AI 秘密情報'), 'the picker shows both AI templates', cards.join(','));
await page.click('.tpl-card:has-text("AI メモリー") .tpl-main'); await sleep(400);
const guide = await page.$$eval('.tpl-guide li', (a) => a.map((x) => x.textContent));
ok(guide.length === 4, 'choosing it shows the advice first', String(guide.length));
const href = await page.getAttribute('.modal a[href*="ai-guide"]', 'href');
ok(href === 'https://github.com/ktec-nc-apps/RegiBase/blob/main/docs/ai-guide/ja.md', 'the guide link is in the user\'s language', href);
ok((await api('collections')).length === before, 'nothing is created yet');
await page.click('.modal-foot button:has-text("戻る")'); await sleep(300);
ok(await page.$('.tpl-card') !== null && (await api('collections')).length === before, '"Back" returns to the picker, still nothing created');
await page.click('.tpl-card:has-text("AI メモリー") .tpl-main'); await sleep(300);
await page.click('.modal-foot button.primary'); await sleep(1200);
const cols = await api('collections');
const made = cols.find((c) => c.name === 'AI メモリー');
ok(cols.length === before + 1 && made, '"Create collection" makes it');
const full = await api('collections/' + made.id);
const keys = ((full.collection || full).fields || []).map((f) => f.key);
ok(JSON.stringify(keys) === JSON.stringify(['title', 'kind', 'machine', 'creation_date', 'last_updated', 'memo']), 'with the keys rb.mjs uses', keys.join(','));
// a record as rb.mjs writes it
const n = await api('collections/' + made.id + '/records', { method: 'POST', body: JSON.stringify({ data: { title: 'MEMORY', machine: 'test-pc', memo: '- common_rules — rules', last_updated: '2026-11-29T00:00:00Z', creation_date: '2026-11-29T00:00:00Z' } }) });
ok(n && (n.id || (n.record && n.record.id)), 'a record written the way rb.mjs does is saved');
// a template without advice is still created at once
await vm('vm.modal = { type: "template" }; await vm.refreshTemplates(); return 1;'); await sleep(300);
await page.click('.tpl-card:has-text("空のコレクション") .tpl-main'); await sleep(1200);
ok((await api('collections')).length === before + 2 && !(await page.$('.tpl-guide')), 'a template without advice is created at once, as before');

// ---- the tool tools/ai/rb.mjs against these collections (memory as above, secrets made from the template)
{
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join, dirname } = await import('node:path'); const { fileURLToPath } = await import('node:url');
  const tool = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ai', 'rb.mjs');
  await vm('vm.encForm.next = vm.encForm.next2 = arg; await vm.enableEncryption(); return 1;', 'Master-key-ai-2026');
  const tpls = await api('templates'); const st = tpls.find((x) => x.key === 'ai_secrets');
  const sc = await api('collections', { method: 'POST', body: JSON.stringify({ name: st.name, icon: st.icon, color: st.color, fields: st.fields }) });
  const W = mkdtempSync(join(tmpdir(), 'rbai-')); const conf = join(W, 'c.json');
  writeFileSync(conf, JSON.stringify({ base: URL_, user: USER_, password: PASS_, masterKey: 'Master-key-ai-2026', memory: made.id, secret: sc.id, machine: 'e2e-box' }));
  const rb = (args, input) => execFileSync('node', [tool, ...args], { env: { ...process.env, RB_CONFIG: conf }, input: input || '', encoding: 'utf8' });
  ok(rb(['index']) === '- common_rules — rules', 'the tool reads the index', rb(['index']));
  rb(['put', 'common_rules', '--kind', 'Rule'], '1. Write natural sentences.\n');
  ok(rb(['get', 'common_rules']) === '1. Write natural sentences.\n', 'the tool writes a memory and reads it back');
  ok(/common_rules\te2e-box\t2\d{3}-/.test(rb(['list'])), 'the list shows the machine and the time', rb(['list']));
  ok(rb(['search', 'natural']).includes('common_rules'), 'search finds it by its text');
  rb(['put', 'common_rules'], 'overwritten by mistake\n');
  const recs = await api('collections/' + made.id + '/records'); const cr = (recs.records || recs).find((x) => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data).title === 'common_rules');
  const vers = await api('records/' + cr.id + '/versions'); const vl = vers.versions || vers;
  ok(Array.isArray(vl) && vl.length >= 1, 'a memory the tool overwrote keeps its earlier version, so it can be put back', JSON.stringify(vers).slice(0, 200));
  rb(['sec-put', 'Mail server', '--kind', 'Server', '--id', 'mailer', '--body', 'renew yearly'], 'S3cr3t-日本語\n');
  const got = JSON.parse(rb(['sec-get', 'Mail server']));
  ok(got.secret === 'S3cr3t-日本語' && got.id === 'mailer' && got.body === 'renew yearly', 'a secret written by the tool is read back decrypted', JSON.stringify(got));
  const raw = (await api('collections/' + sc.id + '/records')); const rr = (raw.records || raw)[0]; const rd = typeof rr.data === 'string' ? JSON.parse(rr.data) : rr.data;
  ok(String(rd.secret).startsWith('rbenc1:') && !JSON.stringify(raw).includes('S3cr3t'), 'the server has only the ciphertext');
  ok(!rb(['sec-list']).includes('S3cr3t'), 'the secrets list never shows the value');
  let refused = false; try { writeFileSync(conf, JSON.stringify({ base: URL_, user: USER_, password: PASS_, masterKey: 'wrong', memory: made.id, secret: sc.id })); rb(['sec-get', 'Mail server']); } catch (e) { refused = /wrong master key/.test(String(e.stderr)); }
  ok(refused, 'a wrong master key is refused');
  rmSync(W, { recursive: true, force: true });
}

ok(errs.length === 0, 'no errors in the page', errs.join(' | '));
for (const c of await api('collections')) await api('collections/' + c.id, { method: 'DELETE' });
await b.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
