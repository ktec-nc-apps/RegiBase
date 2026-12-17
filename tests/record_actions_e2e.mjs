// RegiBase: a record offers the same things from its right-click menu, from the buttons at the top
// right of the note view and from the detail window: edit, duplicate (in this collection), copy all,
// move / copy (to another collection), delete. Someone who may only read is offered neither of the
// changing ones. USER_, USER2_, PASS_, URL_.
import { chromium } from '/root/editbase-tests/pw.mjs';
const { USER_, USER2_, PASS_, URL_ } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const B = URL_.replace(/\/+$/, '') + '/apps/regibase/api';
const hdr = (u) => ({ Authorization: 'Basic ' + Buffer.from(u + ':' + PASS_).toString('base64'), 'OCS-APIRequest': 'true', 'Content-Type': 'application/json', Accept: 'application/json' });
const api = async (m, p, b, u = USER_) => { const r = await fetch(B + p, { method: m, headers: hdr(u), body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} return { s: r.status, j }; };
let bad = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) bad += 1; };
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
async function open(user) {
  const ctx = await b.newContext({ viewport: { width: 1400, height: 950 }, ignoreHTTPSErrors: true });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: URL_ }).catch(() => {});
  const page = await ctx.newPage();
  const st = { errs: [], dialogs: [] };
  page.on('pageerror', (e) => st.errs.push(String(e).slice(0, 200)));
  page.on('dialog', async (d) => { st.dialogs.push(d.type() + ': ' + d.message()); await d.accept(); });
  await page.goto(URL_ + '/login'); await page.fill('#user', user); await page.fill('#password', PASS_); await page.click('button[type=submit]'); await sleep(2500);
  await page.goto(URL_ + '/apps/regibase/');
  const vm = (src) => page.evaluate(async (src) => { const el = document.querySelector('#regibase-root'); const p = (el.__vue_app__._instance || el.__vue_app__._container._vnode.component).proxy; return await (new Function('vm', 'return (async () => {' + src + '})();'))(p); }, src);
  for (let i = 0; i < 50; i++) { await sleep(400); if (await vm('return !!(vm && vm.collections);').catch(() => false)) break; }
  return { page, vm, st, ctx };
}
const col = await api('POST', '/collections', { name: 'Record actions e2e', fields: [
  { key: 'title', label: 'Title', type: 'text', is_title: true },
  { key: 'note', label: 'Note', type: 'text' },
] });
const cid = col.j.id;
const other = await api('POST', '/collections', { name: 'Record actions other e2e', fields: [{ key: 'title', label: 'Title', type: 'text', is_title: true }] });
const mkRec = (t) => api('POST', `/collections/${cid}/records`, { data: { title: t, note: 'n ' + t } });
const r1 = await mkRec('Alpha record'); await mkRec('Beta record');
const count = async (q = '') => (await api('GET', `/collections/${cid}/records${q}`)).j.length;
await api('POST', `/collections/${cid}/shares`, { recipient: USER2_, perm: 'view' });
const WANT = ['Open', 'Edit', 'Duplicate', '⧉ Copy all', '↔ Move / Copy', 'Delete'];
try {
  const { page, vm, st, ctx } = await open(USER_);
  await vm(`await vm.selectCollection(${cid}); return 1;`); await sleep(800);
  const menuLabels = async (sel) => {
    await page.locator('#regibase-root ' + sel).first().click({ button: 'right' }); await sleep(300);
    const l = await page.locator('#regibase-root .rb-ctxmenu .ci').allInnerTexts();
    return l.map((x) => x.replace(/\s+/g, ' ').trim());
  };
  const shut = async () => { await page.keyboard.press('Escape'); await page.mouse.click(5, 300); await sleep(200); };
  const views = { list: '.rec-list .rec-row', card: '.rec-grid .rec-card', table: '.rec-table tbody tr td.rt-frozen', note: '.note-list .note-titem' };
  for (const [view, sel] of Object.entries(views)) {
    await vm(`vm.current.view = '${view}'; return 1;`); await sleep(700);
    const l = await menuLabels(sel);
    ok(JSON.stringify(l.filter((x) => WANT.includes(x))) === JSON.stringify(WANT), view + ' view, right click: ' + JSON.stringify(l));
    await shut();
  }
  // the note view's buttons offer the same
  await vm(`vm.current.view = 'note'; const r = vm.visibleRecords.find((x) => x.title === 'Alpha record'); vm.selNoteRec(r); return 1;`); await sleep(600);
  const btns = (await page.locator('#regibase-root .note-chead .nc-acts .btn').allInnerTexts()).map((x) => x.trim());
  const tips = await page.locator('#regibase-root .note-chead .nc-acts .btn').evaluateAll((e) => e.map((x) => x.title));
  ok(btns.includes('Duplicate') && btns.includes('Edit') && btns.includes('Delete') && btns.includes('⧉') && btns.includes('↔'), 'note view buttons: ' + JSON.stringify(btns) + ' ' + JSON.stringify(tips));
  // duplicate from the note view: one more record, in this same collection
  const n0 = await count();
  await page.locator('#regibase-root .note-chead .nc-acts .btn', { hasText: 'Duplicate' }).click(); await sleep(1500);
  ok(await count() === n0 + 1, 'Duplicate on the note view adds one record to this collection (' + n0 + ' -> ' + await count() + ')');
  // duplicate from the right-click menu
  await vm(`vm.current.view = 'list'; return 1;`); await sleep(600);
  const n1 = await count();
  await page.locator('#regibase-root .rec-list .rec-row').first().click({ button: 'right' }); await sleep(300);
  await page.locator('#regibase-root .rb-ctxmenu .ci', { hasText: /^Duplicate$/ }).click(); await sleep(1500);
  ok(await count() === n1 + 1, 'Duplicate in the right-click menu adds one record to this collection (' + n1 + ' -> ' + await count() + ')');
  // move / copy from the menu opens the same window as the button
  await page.locator('#regibase-root .rec-list .rec-row').first().click({ button: 'right' }); await sleep(300);
  await page.locator('#regibase-root .rb-ctxmenu .ci', { hasText: 'Move / Copy' }).click(); await sleep(600);
  ok(await vm(`return vm.modal && vm.modal.type;`) === 'transfer', 'Move / Copy in the menu opens the transfer window');
  await vm(`vm.modal = null; return 1;`);
  // edit from the menu opens the form on that record
  await page.locator('#regibase-root .rec-list .rec-row').first().click({ button: 'right' }); await sleep(300);
  await page.locator('#regibase-root .rb-ctxmenu .ci', { hasText: /^Edit$/ }).click(); await sleep(600);
  ok(await vm(`return vm.editingRecordId != null && !!vm.modal;`), 'Edit in the menu opens the form');
  await vm(`vm.formBaseline = JSON.stringify(vm.form); vm.modal = null; return 1;`);
  // copy all from the menu
  await page.locator('#regibase-root .rec-list .rec-row').first().click({ button: 'right' }); await sleep(300);
  await page.locator('#regibase-root .rb-ctxmenu .ci', { hasText: 'Copy all' }).click(); await sleep(600);
  const toast = await page.locator('#regibase-root .toast').innerText().catch(() => '');
  ok(/Copied the whole card/.test(toast), 'Copy all in the menu copies the card: "' + toast + '"');
  // the detail window has Duplicate too
  const n2 = await count();
  await vm(`const r = vm.visibleRecords[0]; vm.openRecord(r); return 1;`); await sleep(600);
  const foot = (await page.locator('#regibase-root .modal-foot .btn').allInnerTexts()).map((x) => x.trim());
  ok(['Delete', 'Duplicate', 'Edit'].every((x) => foot.includes(x)) && foot.some((x) => /Copy all/.test(x)) && foot.some((x) => /Move \/ Copy/.test(x)), 'detail window buttons: ' + JSON.stringify(foot));
  await page.locator('#regibase-root .modal-foot .btn', { hasText: 'Duplicate' }).click(); await sleep(1500);
  ok(await count() === n2 + 1, 'Duplicate in the detail window adds one record');
  ok(st.errs.length === 0, 'no page errors ' + JSON.stringify(st.errs));
  await ctx.close();

  // someone who may only read
  const o = await open(USER2_);
  await o.vm(`await vm.selectCollection(${cid}); return 1;`); await sleep(800);
  await o.vm(`vm.current.view = 'list'; return 1;`); await sleep(600);
  await o.page.locator('#regibase-root .rec-list .rec-row').first().click({ button: 'right' }); await sleep(300);
  const l2 = (await o.page.locator('#regibase-root .rb-ctxmenu .ci').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').trim());
  ok(l2.includes('Open') && l2.some((x) => /Copy all/.test(x)) && !l2.includes('Edit') && !l2.includes('Duplicate') && !l2.includes('Delete') && !l2.some((x) => /Move \/ Copy/.test(x)), 'a reader is offered Open and Copy all only: ' + JSON.stringify(l2));
  ok(o.st.errs.length === 0, 'no page errors for the reader ' + JSON.stringify(o.st.errs));
  await o.ctx.close();
} finally {
  await api('DELETE', `/collections/${cid}`);
  await api('DELETE', `/collections/${other.j.id}`);
  await b.close();
}
console.log(bad ? bad + ' FAILED' : 'ALL PASS');
process.exit(bad ? 1 : 0);
