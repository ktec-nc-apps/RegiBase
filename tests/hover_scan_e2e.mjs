// RegiBase: what the page looks like with the pointer on each thing, in every view and both themes.
// For each hovered thing it measures the contrast of every text inside it (against what is really
// behind it) and flags a text that is hard to read, and takes a picture. USER_, PASS_, URL_, OUT_ (a folder).
import { chromium } from '/root/editbase-tests/pw.mjs';
import { mkdirSync } from 'node:fs';
const { USER_, PASS_, URL_, OUT_ = '/tmp/hover-scan' } = process.env;
mkdirSync(OUT_, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const B = URL_.replace(/\/+$/, '') + '/apps/regibase/api';
const H = { Authorization: 'Basic ' + Buffer.from(USER_ + ':' + PASS_).toString('base64'), 'OCS-APIRequest': 'true', 'Content-Type': 'application/json', Accept: 'application/json' };
const api = async (m, p, b) => { const r = await fetch(B + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} return { s: r.status, j }; };
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await b.newContext({ viewport: { width: 1500, height: 950 }, ignoreHTTPSErrors: true });
const page = await ctx.newPage();
const errs = []; page.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
const vm = (src) => page.evaluate(async (src) => { const el = document.querySelector('#regibase-root'); const p = (el.__vue_app__._instance || el.__vue_app__._container._vnode.component).proxy; return await (new Function('vm', 'return (async () => {' + src + '})();'))(p); }, src);
const col = await api('POST', '/collections', { name: 'Hover scan', color: '#2563eb', description: 'A description that shows when the pointer is on the collection.', fields: [
  { key: 'title', label: 'Title', type: 'text', is_title: true },
  { key: 'note', label: 'Note', type: 'text' },
  { key: 'pw', label: 'Password', type: 'password', secret: true },
] });
const cid = col.j.id;
for (let i = 1; i <= 6; i++) await api('POST', `/collections/${cid}/records`, { data: { title: 'Record number ' + i + ' with a fairly long title to see how it is cut', note: 'Some words about record ' + i, pw: 'rbenc1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB' } });
const out = [];
try {
  await page.goto(URL_ + '/login'); await page.fill('#user', USER_); await page.fill('#password', PASS_); await page.click('button[type=submit]'); await sleep(2500);
  await page.goto(URL_ + '/apps/regibase/');
  for (let i = 0; i < 50; i++) { await sleep(400); if (await vm('return !!(vm && vm.collections);').catch(() => false)) break; }
  await vm(`await vm.selectCollection(${cid}); return 1;`); await sleep(800);
  // WHAT: for a view, the things to put the pointer on
  const things = {
    list: ['.rec-list .rec-row', '.rec-list .rec-copy', '.rec-list .rec-check'],
    card: ['.rec-grid .rec-card', '.rec-grid .rec-copy', '.rec-grid .rec-check'],
    table: ['.rec-table tbody tr:nth-child(2) td:nth-child(2)', '.rec-table tbody tr:nth-child(2) td.rt-frozen', '.rec-table .rec-copy', '.rec-table thead th:nth-child(2)'],
    note: ['.note-list .note-titem:nth-child(2)', '.note-list .note-titem.on', '.note-chead .nc-acts .btn', '.note-cbody .detail-row .dv .icon-btn', '.note-cbody .detail-row .dv'],
    any: ['.coll-item', '.coll-item.active', '.cat-head', '.vbtn:not(.on)', '.listtoolbar .btn', '.coll-home'],
  };
  const measure = (sel) => page.evaluate((sel) => {
    const cv = document.createElement('canvas'); cv.width = cv.height = 1; const cx = cv.getContext('2d', { willReadFrequently: true });
    const rgba = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
    const over = (top, under) => { const a = top[3]; return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1]; };
    const back = (el) => { const chain = []; for (let e = el; e; e = e.parentElement) chain.push(e); let c = [255, 255, 255, 1]; for (const e of chain.reverse()) { const bg = rgba(getComputedStyle(e).backgroundColor); if (bg[3] > 0) c = over(bg, c); } return c; };
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const root = document.querySelector('#regibase-root'); const el = root.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect(); const res = { rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], texts: [] };
    const all = [el, ...el.querySelectorAll('*')];
    for (const e of all) {
      const own = [...e.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).map((n) => n.textContent.trim()).join(' ');
      if (!own) continue;
      const cs = getComputedStyle(e); const fg = over(rgba(cs.color), back(e)); const bg = back(e);
      res.texts.push({ text: own.slice(0, 24), ratio: Math.round(ratio(fg, bg) * 100) / 100, size: cs.fontSize });
    }
    return res;
  }, sel);
  for (const theme of ['light', 'dark']) {
    await vm(`document.querySelector('#regibase-root').setAttribute('data-rbtheme', '${theme}'); return 1;`);
    for (const view of ['list', 'card', 'table', 'note']) {
      await vm(`vm.current.view = '${view}'; return 1;`); await sleep(700);
      if (view === 'note') { await vm(`const r = vm.visibleRecords[0]; if (r) vm.selNoteRec(r); return 1;`); await sleep(500); }
      for (const sel of [...things[view], ...things.any]) {
        const loc = page.locator('#regibase-root ' + sel).first();
        if (!(await loc.count())) { out.push({ theme, view, sel, missing: true }); continue; }
        await page.mouse.move(5, 5); await sleep(120);
        const before = await measure(sel);
        if (!(await loc.isVisible())) { out.push({ theme, view, sel, missing: true }); continue; }
        try { await loc.hover({ timeout: 3000 }); } catch (e) { out.push({ theme, view, sel, missing: true }); continue; }
        await sleep(350);
        const after = await measure(sel);
        const worst = (m) => (m && m.texts.length ? Math.min(...m.texts.map((t) => t.ratio)) : null);
        const row = { theme, view, sel, before: worst(before), after: worst(after), texts: (after ? after.texts : []).filter((t) => t.ratio < 4.5) };
        out.push(row);
        if ((row.after != null && row.after < 4.5) || (row.before != null && row.after != null && row.after < row.before - 1)) {
          const rc = after.rect; const clip = { x: Math.max(0, rc[0] - 40), y: Math.max(0, rc[1] - 30), width: Math.min(1100, rc[2] + 120), height: Math.min(300, rc[3] + 70) };
          await page.screenshot({ path: `${OUT_}/${theme}-${view}-${sel.replace(/[^a-z0-9]+/gi, '_').slice(0, 40)}.png`, clip });
        }
      }
      await page.mouse.move(5, 5);
      await page.screenshot({ path: `${OUT_}/${theme}-${view}-full.png` });
    }
  }
} finally { await api('DELETE', `/collections/${cid}`); }
for (const r of out) {
  if (r.missing) { console.log(`--   ${r.theme} ${r.view} ${r.sel}: not on the page`); continue; }
  const flag = (r.after != null && r.after < 4.5) ? 'LOW ' : ((r.before != null && r.after != null && r.after < r.before - 1) ? 'DROP' : 'ok  ');
  console.log(`${flag} ${r.theme} ${r.view} ${r.sel}: contrast ${r.before} -> ${r.after}` + (r.texts.length ? '  ' + JSON.stringify(r.texts) : ''));
}
console.log('page errors: ' + JSON.stringify(errs));
await b.close();
process.exit(0);
