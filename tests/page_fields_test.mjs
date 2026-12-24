/**
 * Changing the fields (page.mjs): when the server does not take the new fields, the records
 * are as they were, and the page says so.
 *
 * Run: RB_TEST_DB_SOCKET=/path/s.sock node tests/page_fields_test.mjs
 */
import { page, server } from './page.mjs';
let bad = 0;
const check = (name, ok, got = '') => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  (' + String(got).slice(0, 300) + ')')); if (!ok) bad++; };
const srv = await server({ fresh: true }); if (!srv) process.exit(0);
const p = await page(srv);
const c = (await p.raw('POST', 'collections', { name: 'A', fields: [{ key: 't', label: 'Name', type: 'text', is_title: true }, { key: 'm', label: 'Memo', type: 'text' }] })).body.id;
await p.vm.loadCollections(); await p.vm.selectCollection(c);
await p.save(null, { t: 'A', m: 'one' }); await p.save(null, { t: 'B', m: 'two' });
const stored = async () => (await srv.sql('select data from oc_regibase_records order by id')).map((r) => JSON.parse(r.data).m || '').join();
const drop = async () => {
  p.vm.openSchemaEditor(); p.vm.removeSchemaField(1);
  await p.vm.saveSchema(); p.vm.schemaAck = true;
  try { await p.vm.confirmSchemaMigrate(); } catch (e) { /* what the browser only writes to its console */ }
};
let n = p.said.length;
await srv.send({ fail: 1, table: 'regibase_fields' }); await drop(); await srv.send({ fail: 0 });
check('the new fields refused: every value is still there', (await stored()) === 'one,two' && p.vm.current.fields.length === 2, (await stored()) + ' ' + p.vm.current.fields.length);
check('and it is said', p.said.length > n, p.said.slice(n));
await drop();
check('taken: the values of the removed field are gone with it', (await stored()) === ',' && p.vm.current.fields.length === 1, await stored());
srv.stop();
console.log(bad ? `\n${bad} FAILED` : '\nALL PASS');
process.exit(bad ? 1 : 0);
