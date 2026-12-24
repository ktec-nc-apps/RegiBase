/**
 * An attachment goes into the record it was chosen for, also when another record has been
 * opened by the time it has been sent (page.mjs).
 *
 * Run: RB_TEST_DB_SOCKET=/path/s.sock node tests/page_attach_test.mjs
 */
import { page, server } from './page.mjs';
let bad = 0;
const check = (name, ok, got = '') => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  (' + String(got).slice(0, 300) + ')')); if (!ok) bad++; };
const srv = await server({ fresh: true, files: true }); if (!srv) process.exit(0);
let wait = 0;
const p = await page(srv, { slow: () => wait });
const fields = [{ key: 't', label: 'Name', type: 'text', is_title: true }, { key: 'pic', label: 'Picture', type: 'image' }, { key: 'doc', label: 'File', type: 'file' }];
const c = (await p.raw('POST', 'collections', { name: 'A', fields })).body.id;
await p.vm.loadCollections(); await p.vm.selectCollection(c);
await p.save(null, { t: 'A' }); await p.save(null, { t: 'B' }); await p.vm.loadRecords();
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
p.vm.downscaleImage = async () => PNG; p.vm.readFileAsDataURL = async () => PNG;
const rec = (t) => p.vm.records.find((r) => r.data.t === t);
const [pic, doc] = [p.vm.current.fields[1], p.vm.current.fields[2]];

await p.vm.editRecord(rec('A')); await p.vm.handleImageFile({ type: 'image/png' }, pic); await p.vm.handleDocFile({ name: 'a.pdf' }, doc); await p.vm.saveRecord(); await p.vm.loadRecords();
check('chosen and saved: both are in the record', /^\d+$/.test(rec('A').data.pic) && /^\d+$/.test(rec('A').data.doc), JSON.stringify(rec('A').data) + p.said);
for (const [what, put, key] of [['a picture', () => p.vm.handleImageFile({ type: 'image/png' }, pic), 'pic'], ['a file', () => p.vm.handleDocFile({ name: 'b.pdf' }, doc), 'doc']]) {
  await p.vm.editRecord(rec('A')); wait = 150; const sending = put(); wait = 0;
  await new Promise((r) => setTimeout(r, 20)); await p.vm.editRecord(rec('B')); await sending;
  check(what + ' still on its way when the next record is opened is not put into that one', !p.vm.form[key], JSON.stringify(p.vm.form));
}
srv.stop();
console.log(bad ? `\n${bad} FAILED` : '\nALL PASS');
process.exit(bad ? 1 : 0);
