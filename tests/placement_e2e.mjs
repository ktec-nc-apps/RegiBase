// RegiBase: a record that is moved or duplicated is put at the front of the list in the collection it
// lands in (or at the back, as the user's setting says), whichever way the list is sorted.
// USER_, PASS_, URL_.
import { chromium } from '/root/editbase-tests/pw.mjs';
const { USER_, PASS_, URL_ } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const B = URL_.replace(/\/+$/, '') + '/apps/regibase/api';
const H = { Authorization: 'Basic ' + Buffer.from(USER_ + ':' + PASS_).toString('base64'), 'OCS-APIRequest': 'true', 'Content-Type': 'application/json', Accept: 'application/json' };
const api = async (m, p, b) => { const r = await fetch(B + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} return { s: r.status, j, t }; };
let bad = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) bad += 1; };
const made = [];
const mkColl = async (name, sort) => {
  const c = await api('POST', '/collections', { name, record_sort: sort, fields: [{ key: 'title', label: 'Title', type: 'text', is_title: true }, { key: 'note', label: 'Note', type: 'text' }] });
  made.push(c.j.id);
  if (sort) await api('PATCH', `/collections/${c.j.id}`, { record_sort: sort });
  for (const t of ['A', 'B', 'C']) await api('POST', `/collections/${c.j.id}/records`, { data: { title: t + ' original', note: t } });
  return c.j.id;
};
const listIds = async (cid) => (await api('GET', `/collections/${cid}/records`)).j.map((r) => r.id);
const xfer = (from, to, ids, mode = 'copy') => api('POST', '/transfer', { sourceCollectionId: from, targetCollectionId: to, recordIds: ids, mode, mapping: { title: 'title', note: 'note' } });
const setWhere = (w) => api('PUT', '/settings', { record_placement: w });
let startWhere = null;
try {
  const st = await api('GET', '/settings');
  startWhere = st.j.record_placement;
  ok(startWhere === 'front', 'the setting starts at "front" (' + startWhere + ')');
  let r = await setWhere('sideways');
  ok(r.j.record_placement === 'front', 'a value that is not front or back is ignored (' + r.j.record_placement + ')');

  for (const sort of ['created_desc', 'created_asc']) {
    for (const where of ['front', 'back']) {
      await setWhere(where);
      const cid = await mkColl('Placement ' + sort + ' ' + where, sort);
      const ids0 = await listIds(cid);
      const src = (await api('GET', `/collections/${cid}/records`)).j;
      const pick = src.filter((x) => /^(A|B) /.test(x.title)).sort((a, b) => a.title.localeCompare(b.title));   // A then B
      const t = await xfer(cid, cid, pick.map((x) => x.id));
      const newIds = t.j && t.j.ids;
      ok(t.s === 200 && Array.isArray(newIds) && newIds.length === 2 && t.j.placement === where, sort + '/' + where + ': duplicated two (' + t.s + ' ' + JSON.stringify(t.j) + ')');
      const after = await listIds(cid);
      const head = after.slice(0, 2), tail = after.slice(-2);
      const want = where === 'front' ? head : tail;
      ok(JSON.stringify(want) === JSON.stringify(newIds), sort + '/' + where + ': the two copies are at the ' + where + ', in the order they were picked (list ' + JSON.stringify(after) + ', copies ' + JSON.stringify(newIds) + ')');
      ok(after.length === ids0.length + 2, sort + '/' + where + ': nothing else changed in number');
    }
  }
  // moved into another collection
  await setWhere('front');
  const from = await mkColl('Placement move from', 'created_desc');
  const to = await mkColl('Placement move to', 'created_asc');
  const fromRecs = (await api('GET', `/collections/${from}/records`)).j;
  const mv = await xfer(from, to, [fromRecs[0].id], 'move');
  const toList = await listIds(to);
  ok(mv.s === 200 && toList[0] === mv.j.ids[0], 'a moved record goes to the front of an oldest-first list too (' + JSON.stringify(toList) + ' ' + JSON.stringify(mv.j.ids) + ')');
  await setWhere('back');
  const cp = await xfer(from, to, [fromRecs[1].id], 'copy');
  const toList2 = await listIds(to);
  ok(toList2[toList2.length - 1] === cp.j.ids[0], 'and with "back" a copy goes to the end of it');
  // an empty collection
  const empty = await api('POST', '/collections', { name: 'Placement empty', fields: [{ key: 'title', label: 'Title', type: 'text', is_title: true }] }); made.push(empty.j.id);
  const e1 = await xfer(from, empty.j.id, [fromRecs[2].id], 'copy');
  ok(e1.s === 200 && (await listIds(empty.j.id)).length === 1, 'a copy into an empty collection works');

  // ---- the page: a list sorted by name cannot be placed by the saved order, so the page holds them
  const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const ctx = await b.newContext({ viewport: { width: 1400, height: 950 }, ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
  page.on('dialog', async (d) => { await d.accept(); });
  await page.goto(URL_ + '/login'); await page.fill('#user', USER_); await page.fill('#password', PASS_); await page.click('button[type=submit]'); await sleep(2500);
  await page.goto(URL_ + '/apps/regibase/');
  const vm = (src) => page.evaluate(async (src) => { const el = document.querySelector('#regibase-root'); const p = (el.__vue_app__._instance || el.__vue_app__._container._vnode.component).proxy; return await (new Function('vm', 'return (async () => {' + src + '})();'))(p); }, src);
  for (let i = 0; i < 50; i++) { await sleep(400); if (await vm('return !!(vm && vm.collections);').catch(() => false)) break; }
  try {
    // the setting in the settings window: it shows, and what is chosen there is kept
    await setWhere('front');
    await vm(`await vm.openSettings(); return 1;`); await sleep(600);
    const sel = page.locator('#regibase-root .modal select[aria-label="Moved and duplicated records"]');
    ok(await sel.count() === 1 && await sel.isVisible() && await sel.inputValue() === 'front', 'the settings window shows "Moved and duplicated records", at the front');
    await sel.selectOption('back');
    await vm(`await vm.saveSettings(); return 1;`); await sleep(800);
    ok((await api('GET', '/settings')).j.record_placement === 'back', 'choosing "back" there and saving keeps it');
    await setWhere('front');
    const cid = await mkColl('Placement by name', 'title_asc');
    await vm(`await vm.selectCollection(${cid}); return 1;`); await sleep(800);
    const titles = async () => JSON.parse(await vm(`return JSON.stringify(vm.visibleRecords.map((r) => r.title));`));
    ok(JSON.stringify(await titles()) === JSON.stringify(['A original', 'B original', 'C original']), 'a list by name: A, B, C');
    await setWhere('front');
    await vm(`vm.selectedIds = [vm.records.find((r) => r.title === 'C original').id]; await vm.duplicateInPlace(); return 1;`); await sleep(900);
    let t = await titles();
    ok(t.length === 4 && t[0] === 'C original' && t[1] === 'A original', 'front: the copy of C is shown first although C sorts last: ' + JSON.stringify(t));
    await vm(`vm.pin = null; return 1;`);
    await setWhere('back');
    await vm(`vm.selectedIds = [vm.records.find((r) => r.title === 'A original').id]; await vm.duplicateInPlace(); return 1;`); await sleep(900);
    t = await titles();
    ok(t[t.length - 1] === 'A original' && t.length === 5, 'back: the copy of A is shown last although A sorts first: ' + JSON.stringify(t));
    // it is let go on leaving the collection
    await vm(`await vm.selectCollection(${from}); await vm.selectCollection(${cid}); return 1;`); await sleep(800);
    t = await titles();
    ok(JSON.stringify(t) === JSON.stringify([...t].sort((x, y) => x.localeCompare(y))), 'after leaving and coming back the list is by name again: ' + JSON.stringify(t));
    ok(errs.length === 0, 'no page errors ' + JSON.stringify(errs));
  } finally { await b.close(); }
} finally {
  if (startWhere) await setWhere(startWhere);
  for (const id of made) await api('DELETE', `/collections/${id}`);
}
console.log(bad ? bad + ' FAILED' : 'ALL PASS');
process.exit(bad ? 1 : 0);
