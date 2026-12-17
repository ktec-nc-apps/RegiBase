// RegiBase: the hint a title attribute carries is shown by the app below the pointer, clear of the hand
// pointer (the browser's own lay at the pointer and the hand hid its first letters). USER_, PASS_, URL_.
import { chromium } from '/root/editbase-tests/pw.mjs';
const { USER_, PASS_, URL_ } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const B = URL_.replace(/\/+$/, '') + '/apps/regibase/api';
const H = { Authorization: 'Basic ' + Buffer.from(USER_ + ':' + PASS_).toString('base64'), 'OCS-APIRequest': 'true', 'Content-Type': 'application/json', Accept: 'application/json' };
const api = async (m, p, b) => { const r = await fetch(B + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} return { s: r.status, j }; };
let bad = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) bad += 1; };
const col = await api('POST', '/collections', { name: 'Tip title e2e', fields: [{ key: 'title', label: 'Title', type: 'text', is_title: true }, { key: 'note', label: 'Note', type: 'text' }] });
for (let i = 1; i <= 3; i++) await api('POST', `/collections/${col.j.id}/records`, { data: { title: 'Record ' + i, note: 'n' + i } });
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await (await b.newContext({ viewport: { width: 1400, height: 900 }, ignoreHTTPSErrors: true })).newPage();
const errs = []; page.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
const vm = (src) => page.evaluate(async (src) => { const el = document.querySelector('#regibase-root'); const p = (el.__vue_app__._instance || el.__vue_app__._container._vnode.component).proxy; return await (new Function('vm', 'return (async () => {' + src + '})();'))(p); }, src);
const tipBox = async () => { const l = page.locator('#regibase-root .rb-tip').first(); return (await l.count()) ? { box: await l.boundingBox(), text: await l.innerText() } : null; };
try {
  await page.goto(URL_ + '/login'); await page.fill('#user', USER_); await page.fill('#password', PASS_); await page.click('button[type=submit]'); await sleep(2500);
  await page.goto(URL_ + '/apps/regibase/');
  for (let i = 0; i < 50; i++) { await sleep(400); if (await vm('return !!(vm && vm.collections);').catch(() => false)) break; }
  await vm(`await vm.selectCollection(${col.j.id}); return 1;`); await sleep(800);

  // the case of the photo: the view buttons at the top
  const vb = page.locator('#regibase-root .vbtn').nth(1);
  const bb = await vb.boundingBox(); const px = bb.x + bb.width / 2, py = bb.y + bb.height / 2;
  const want = await vb.getAttribute('title');
  await page.mouse.move(5, 5); await sleep(150); await page.mouse.move(px, py); await sleep(150);
  ok(await vb.getAttribute('title') === null, 'while the pointer is on it the browser has no title to show (' + want + ')');
  ok(!(await tipBox()), 'the hint is not there at once');
  await sleep(700);
  const t = await tipBox();
  ok(!!t && t.text === want, 'the app shows the hint after a short wait: "' + (t && t.text) + '"');
  if (t && process.env.OUT_) await page.screenshot({ path: process.env.OUT_ + '/tip-view-button.png', clip: { x: Math.max(0, px - 260), y: Math.max(0, py - 40), width: 560, height: 130 } });
  if (t) {
    // the hand pointer: its fingertip is the point; it reaches 10px left, 22px right and 37px below
    const clear = t.box.x >= px + 24 || t.box.y >= py + 40 || t.box.x + t.box.width <= px - 12 || t.box.y + t.box.height <= py - 6;
    ok(clear, 'the hint is clear of the pointer (pointer ' + [px, py].map(Math.round) + ', hint ' + [t.box.x, t.box.y, t.box.width, t.box.height].map(Math.round) + ')');
    ok(t.box.x >= 0 && t.box.y >= 0 && t.box.x + t.box.width <= 1400 && t.box.y + t.box.height <= 900, 'and inside the window');
  }
  await page.mouse.move(700, 600); await sleep(300);
  ok(!(await tipBox()) && await vb.getAttribute('title') === want, 'it goes and the button has its title back');
  // a press ends it
  await page.mouse.move(px, py); await sleep(700);
  await page.mouse.down(); await page.mouse.up(); await sleep(200);
  ok(!(await tipBox()), 'a click ends it');
  await vm(`vm.current.view = 'list'; return 1;`); await sleep(500);

  // every element with a title, in every view: the hint comes, is clear of the pointer, and the title returns
  const views = ['list', 'card', 'table', 'note'];
  let n = 0, shownOk = 0, clearOk = 0, backOk = 0; const odd = [];
  for (const view of views) {
    await vm(`vm.current.view = '${view}'; return 1;`); await sleep(700);
    if (view === 'note') { await vm(`const r = vm.visibleRecords[0]; if (r) vm.selNoteRec(r); return 1;`); await sleep(400); }
    const count = await page.locator('#regibase-root [title]').count();
    for (let i = 0; i < Math.min(count, 40); i++) {
      const el = page.locator('#regibase-root [title]').nth(i);
      if (!(await el.isVisible())) continue;
      const title = await el.getAttribute('title'); if (!title || !title.trim()) continue;
      const box = await el.boundingBox(); if (!box || box.width < 2 || box.height < 2) continue;
      const x = box.x + Math.min(box.width / 2, 40), y = box.y + box.height / 2;
      if (x < 0 || y < 0 || x > 1395 || y > 895) continue;
      await page.mouse.move(5, 5); await sleep(80); await page.mouse.move(x, y); await sleep(620);
      const hit = await page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e && e.closest ? !!e.closest('[title],[data-x]') || true : false; }, [x, y]);
      const tb = await tipBox();
      n += 1;
      if (tb) {
        shownOk += 1;
        const clear = tb.box.x >= x + 24 || tb.box.y >= y + 40 || tb.box.x + tb.box.width <= x - 12 || tb.box.y + tb.box.height <= y - 6;
        if (clear) clearOk += 1; else odd.push(view + ' ' + title.slice(0, 30) + ' clear?');
      } else odd.push(view + ' ' + title.slice(0, 30) + ' (no hint; element under the pointer may be another)');
      await page.mouse.move(700, 880); await sleep(150);
      if ((await el.getAttribute('title')) === title) backOk += 1; else odd.push(view + ' ' + title.slice(0, 30) + ' title not back');
    }
  }
  console.log('elements tried: ' + n + ', hint shown: ' + shownOk + ', clear of the pointer: ' + clearOk + ', title back: ' + backOk);
  if (odd.length) console.log('  odd: ' + JSON.stringify(odd.slice(0, 12)));
  ok(n >= 10 && shownOk >= n * 0.85 && clearOk === shownOk && backOk === n, 'across the views the hints come, clear of the pointer, and every title is put back');
  ok(errs.length === 0, 'no page errors ' + JSON.stringify(errs));
} finally { await api('DELETE', '/collections/' + col.j.id); await b.close(); }
console.log(bad ? bad + ' FAILED' : 'ALL PASS');
process.exit(bad ? 1 : 0);
