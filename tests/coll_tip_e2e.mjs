// RegiBase: the collection description that shows on hover never lies under the pointer, wherever on the
// item the pointer is, follows the pointer, and stays inside the window. USER_, PASS_, URL_.
import { chromium } from '/root/editbase-tests/pw.mjs';
const { USER_, PASS_, URL_ } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const B = URL_.replace(/\/+$/, '') + '/apps/regibase/api';
const H = { Authorization: 'Basic ' + Buffer.from(USER_ + ':' + PASS_).toString('base64'), 'OCS-APIRequest': 'true', 'Content-Type': 'application/json', Accept: 'application/json' };
const api = async (m, p, b) => { const r = await fetch(B + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} return { s: r.status, j }; };
let bad = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) bad += 1; };
const col = await api('POST', '/collections', { name: 'Tip e2e', description: 'A description that shows when the pointer is on the collection.\nSecond line of it, to make it taller.', fields: [{ key: 'title', label: 'Title', type: 'text', is_title: true }] });
for (let i = 1; i <= 4; i++) await api('POST', `/collections/${col.j.id}/records`, { data: { title: 'Record number ' + i + ' with a long title' } });
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await b.newContext({ viewport: { width: 1300, height: 800 }, ignoreHTTPSErrors: true });
const page = await ctx.newPage();
const errs = []; page.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
try {
  await page.goto(URL_ + '/login'); await page.fill('#user', USER_); await page.fill('#password', PASS_); await page.click('button[type=submit]'); await sleep(2500);
  await page.goto(URL_ + '/apps/regibase/'); await sleep(4000);
  const item = page.locator('#regibase-root .coll-item').filter({ hasText: 'Tip e2e' }).first();
  await item.click(); await sleep(800);
  const box = await item.boundingBox();
  const tip = async () => { const l = page.locator('#regibase-root .coll-tip').first(); return (await l.count()) ? await l.boundingBox() : null; };
  const hoverAt = async (x, y) => { await page.mouse.move(5, 5); await sleep(150); await page.mouse.move(x, y); await sleep(500); };
  // the pointer at three places on the item: far left, middle, and 3px from the right edge
  for (const [name, fx] of [['left', box.x + 12], ['middle', box.x + box.width / 2], ['right edge', box.x + box.width - 3]]) {
    const y = box.y + box.height / 2;
    await hoverAt(fx, y);
    const t = await tip();
    ok(!!t, name + ': the tip shows');
    if (!t) continue;
    // the arrow is about 12px wide and 20px tall below its tip: keep the tip clear of that
    const clear = t.x >= fx + 24 || t.y >= y + 40 || t.x + t.width <= fx - 4 || t.y + t.height <= y - 4;
    ok(clear, name + ': the tip is clear of the pointer (pointer ' + Math.round(fx) + ',' + Math.round(y) + '; tip ' + [t.x, t.y, t.width, t.height].map(Math.round) + ')');
    ok(t.x >= 0 && t.y >= 0 && t.x + t.width <= 1300 && t.y + t.height <= 800, name + ': the tip is inside the window');
  }
  // it follows the pointer
  await hoverAt(box.x + 20, box.y + box.height / 2);
  const t1 = await tip();
  await page.mouse.move(box.x + 120, box.y + box.height / 2 + 4, { steps: 4 }); await sleep(300);
  const t2 = await tip();
  ok(t1 && t2 && t2.x - t1.x > 60, 'the tip follows the pointer along the item (' + Math.round(t1.x) + ' -> ' + Math.round(t2.x) + ')');
  await page.mouse.move(700, 500); await sleep(300);
  ok(await page.locator('#regibase-root .coll-tip').count() === 0, 'it goes when the pointer leaves');
  // the pointer near the bottom of the window (put there by calling the placing itself: in a window that
  // short the buttons at the bottom of the sidebar cover the list): the tip goes above the pointer
  await page.setViewportSize({ width: 1300, height: 800 }); await sleep(400);
  await page.mouse.move(700, 500); await sleep(200);
  await page.evaluate(() => { const el = document.querySelector('#regibase-root'); const p = (el.__vue_app__._instance || el.__vue_app__._container._vnode.component).proxy; p.collTip = { show: true, name: 'Tip e2e', desc: 'A description.\nSecond line.\nThird line.', x: 0, y: 0, mouse: true }; p.placeCollTip(120, 760); });
  await sleep(500);
  const t3 = await tip();
  ok(t3 && t3.y + t3.height <= 760 && t3.y + t3.height <= 800 - 8, 'near the bottom edge it goes above the pointer (' + (t3 ? [t3.y, t3.height].map(Math.round) : 'none') + ', pointer 760)');
  await page.evaluate(() => { const el = document.querySelector('#regibase-root'); const p = (el.__vue_app__._instance || el.__vue_app__._container._vnode.component).proxy; p.placeCollTip(1290, 300); });
  await sleep(400);
  const t4 = await tip();
  ok(t4 && t4.x + t4.width <= 1300 - 7 && (t4.y >= 300 + 40 || t4.x + t4.width <= 1290 - 8), 'near the right edge it is pulled inside the window and stays clear of the pointer (' + (t4 ? [t4.x, t4.y, t4.width].map(Math.round) : 'none') + ', pointer 1290,300)');
  ok(errs.length === 0, 'no page errors ' + JSON.stringify(errs));
} finally { await api('DELETE', '/collections/' + col.j.id); await b.close(); }
console.log(bad ? bad + ' FAILED' : 'ALL PASS');
process.exit(bad ? 1 : 0);
