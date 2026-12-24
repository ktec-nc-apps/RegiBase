/**
 * Search and replace in the page (page.mjs): what is put in is what was typed, and a number
 * typed into a number field is replaced like one an import brought (as text).
 */
import { page, server } from './page.mjs';
let bad = 0;
const check = (name, ok, got = '') => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  (' + String(got).slice(0, 300) + ')')); if (!ok) bad++; };
const srv = await server({ fresh: true }); if (!srv) process.exit(0);
const p = await page(srv);
const c = (await p.raw('POST', 'collections', { name: 'A', fields: [{ key: 't', label: 'Name', type: 'text', is_title: true }, { key: 'y', label: 'Year', type: 'number' }] })).body.id;
await p.vm.loadCollections(); await p.vm.selectCollection(c);
await p.save(null, { t: 'typed', y: 2025 }); await p.save(null, { t: 'imported', y: '2025' }); await p.save(null, { t: 'price', y: '' });
const replace = async (search, to, regex = false) => {
  Object.assign(p.vm, { search, searchRegex: regex, replaceWith: to }); await p.vm.loadRecords(); await p.vm.applyReplace();
  Object.assign(p.vm, { search: '', searchRegex: false }); await p.vm.loadRecords();
  return Object.fromEntries(p.vm.records.map((r) => [r.id, r.data]));
};
let d = Object.values(await replace('2025', '2026')).map((x) => String(x.y ?? ''));
check('a year typed by hand and one imported are both replaced', d.filter((x) => x === '2026').length === 2, JSON.stringify(d));
d = Object.values(await replace('price', 'US$$ $& $\' 5')).map((x) => x.t);
check('"$" is only a "$"', d.includes('US$$ $& $\' 5'), JSON.stringify(d));
d = Object.values(await replace('(im)(ported)', '$2-$1', true)).map((x) => x.t);
check('in a regular expression it still means the group', d.includes('ported-im'), JSON.stringify(d));
srv.stop();
console.log(bad ? `\n${bad} FAILED` : '\nALL PASS');
