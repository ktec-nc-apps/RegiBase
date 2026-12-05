// RegiBase page with the server's check of required fields: what the page sends is accepted, what
// the server refuses is shown, and nothing is written in part. USER_, USER2_, PASS_, URL_.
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
  const ctx = await b.newContext({ viewport: { width: 1300, height: 950 }, ignoreHTTPSErrors: true });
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

const col = await api('POST', '/collections', { name: 'Required UI e2e', fields: [
  { key: 'title', label: 'Title', type: 'text', is_title: true, required: true },
  { key: 'note', label: 'Note', type: 'text' },
  { key: 'code', label: 'Code', type: 'text' },
] });
const cid = col.j.id;
const a = await api('POST', `/collections/${cid}/records`, { data: { title: 'Alpha-X', note: 'n1', code: 'X' } });
const c2 = await api('POST', `/collections/${cid}/records`, { data: { title: 'Beta', note: 'Alpha-X too' } });
// "code" is made required after the records exist: Beta has none
const full = await api('GET', `/collections/${cid}`);
await api('PUT', `/collections/${cid}/fields`, { fields: full.j.fields.map((f) => ({ ...f, required: f.key === 'code' ? true : f.required })) });
let sc = null;
try {
  const { page, vm, st, ctx } = await open(USER_);
  await vm(`await vm.selectCollection(${cid}); return 1;`); await sleep(800);
  // 1. a record whose required "code" is empty (made required later) can be edited on the page
  await vm(`const r = vm.records.find((x) => x.id === ${c2.j.id}); await vm.editRecord(r); vm.form.note = 'edited on the page'; await vm.saveRecord(); return 1;`); await sleep(800);
  let r = await api('GET', `/records/${c2.j.id}`);
  ok(r.j.data.note === 'edited on the page', 'the page saves a record whose required field was already empty');
  // 2. emptying the title on the page is stopped by the page itself, as before
  st.dialogs.length = 0;
  await vm(`const r = vm.records.find((x) => x.id === ${a.j.id}); await vm.editRecord(r); vm.form.title = ''; await vm.saveRecord(); return 1;`); await sleep(600);
  ok(st.dialogs.some((d) => /Title is required/.test(d)), 'emptying the title on the page is stopped: ' + JSON.stringify(st.dialogs));
  await vm(`vm.formBaseline = JSON.stringify(vm.form); vm.modal = null; return 1;`);
  // 3. find and replace that would empty a required field: the server refuses, the page says so, nothing is written
  st.dialogs.length = 0;
  await vm(`vm.search = 'Alpha-X'; vm.replaceWith = ''; vm.searchRegex = false; await vm.applyReplace(); return 1;`); await sleep(1200);
  ok(st.dialogs.some((d) => /^alert: .*Title is required/.test(d)), 'find and replace that empties the title is refused and shown: ' + JSON.stringify(st.dialogs));
  r = await api('GET', `/records/${a.j.id}`); const r2 = await api('GET', `/records/${c2.j.id}`);
  ok(r.j.data.title === 'Alpha-X' && r2.j.data.note === 'edited on the page', 'and nothing is written');
  // 4. find and replace that keeps the values goes through
  st.dialogs.length = 0;
  await vm(`vm.search = 'Alpha-X'; vm.replaceWith = 'Alpha-Y'; await vm.applyReplace(); return 1;`); await sleep(1200);
  r = await api('GET', `/records/${a.j.id}`);
  ok(r.j.data.title === 'Alpha-Y' && !st.dialogs.some((d) => /^alert/.test(d)), 'a replace that keeps them is saved: ' + JSON.stringify(st.dialogs));
  // 5. a new record on the page
  st.dialogs.length = 0;
  await vm(`vm.openNewRecord(); vm.form.title = 'Gamma'; vm.form.code = 'G'; await vm.saveRecord(); return 1;`); await sleep(800);
  r = await api('GET', `/collections/${cid}/records?q=Gamma`);
  ok(r.j.length === 1 && !st.dialogs.length, 'a complete new record is saved from the page');
  ok(st.errs.length === 0, 'no page errors ' + JSON.stringify(st.errs));
  await ctx.close();

  // 6. a recipient who cannot see the secrets, with a required secret field
  if (USER2_) {
    sc = await api('POST', '/collections', { name: 'Required UI shared e2e', fields: [
      { key: 'title', label: 'Title', type: 'text', is_title: true, required: true },
      { key: 'pw', label: 'Password', type: 'password', secret: true, required: true },
    ] });
    const own = await api('POST', `/collections/${sc.j.id}/records`, { data: { title: 'Server', pw: 'rbenc1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB' } });
    await api('POST', `/collections/${sc.j.id}/shares`, { recipient: USER2_, perm: 'edit' });
    const o = await open(USER2_);
    await o.vm(`await vm.selectCollection(${sc.j.id}); return 1;`); await sleep(800);
    await o.vm(`const r = vm.records.find((x) => x.id === ${own.j.id}); await vm.editRecord(r); vm.form.title = 'Server (edited by the recipient)'; await vm.saveRecord(); return 1;`); await sleep(800);
    r = await api('GET', `/records/${own.j.id}`);
    ok(r.j.data.title === 'Server (edited by the recipient)' && String(r.j.data.pw).startsWith('rbenc1:'), 'the recipient edits on the page; the secret stays: ' + JSON.stringify(o.st.dialogs));
    o.st.dialogs.length = 0;
    await o.vm(`vm.openNewRecord(); vm.form.title = 'New by recipient'; await vm.saveRecord(); return 1;`); await sleep(800);
    ok(o.st.dialogs.some((d) => /Password is required/.test(d)), 'a new record needs the secret the recipient cannot type (the page says so, as before): ' + JSON.stringify(o.st.dialogs));
    ok(o.st.errs.length === 0, 'no page errors for the recipient ' + JSON.stringify(o.st.errs));
    await o.ctx.close();
  }
} finally {
  await api('DELETE', `/collections/${cid}`);
  if (sc) await api('DELETE', `/collections/${sc.j.id}`);
  await b.close();
}
console.log(bad ? bad + ' FAILED' : 'ALL PASS');
process.exit(bad ? 1 : 0);
