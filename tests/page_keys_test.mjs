/**
 * What the page itself does with keys and with another tab's work, one thing at a time (the
 * random order is in keys_random_test.mjs). RB_JS and REGIBASE_LIB choose an older version.
 */
import { page, server } from './page.mjs';

let bad = 0;
const check = (name, ok, got = '') => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  (' + String(got).slice(0, 300) + ')')); if (!ok) bad++; };
const srv = await server({ fresh: true }); if (!srv) process.exit(0);
const F = [{ key: 't', label: 'Name', type: 'text', is_title: true }, { key: 'p', label: 'Password', type: 'password', secret: true }, { key: 'n', label: 'Note', type: 'text' }];
let b = 0; const tab = () => page(srv, { fastKdf: true, browser: 'browser-' + String(++b).padStart(8, '0') });
const go = async (p, c) => { await p.vm.loadCollections(); await p.vm.selectCollection(c); await p.idle(); };
const text = async () => JSON.stringify([await srv.sql('select data, reading from oc_regibase_records'), await srv.sql('select data from oc_regibase_rec_vers'), await srv.sql('select data from oc_regibase_version_items'), await srv.sql('select undo_data from oc_regibase_history')]);
const rec = (p, t) => p.vm.records.find((r) => r.data.t === t);
const plain = async (p, t) => p.vm.secretPlain(rec(p, t).data.p);

console.log('== 1: plain text');
const a = await tab(); const early = await tab();   // opened before there was a key
const c = (await a.raw('POST', 'collections', { name: 'A', fields: F })).body.id;
await go(a, c); await a.save(null, { t: 'one', p: 'first-pw', n: 'n' }); await a.setKey('password-1');
// written by an import on the server: plain text, changed once so that a version and the history have it too
const id = (await a.raw('POST', `collections/${c}/records`, { data: { t: 'two', p: 'import-pw' } })).body.id
  || (await srv.send({ verb: 'POST', path: `collections/${c}/records`, params: { data: { t: 'two', p: 'import-pw' } } })).body.id;
await srv.send({ verb: 'PUT', path: 'records/' + id, params: { data: { t: 'two', p: 'import-pw2' } } });
const o = await tab(); await o.unlock('password-1'); await go(o, c);
for (let i = 0; i < 40 && /import-pw/.test(await text()); i++) await new Promise((r) => setTimeout(r, 25));
check('what an import left is encrypted when the collection is opened, its history with it', !/import-pw/.test(await text()), 'still there');
await go(o, c); check('and it opens', await plain(o, 'two') === 'import-pw2', await plain(o, 'two'));

console.log('== 2: another tab with the old key');
await go(o, c); await go(a, c);
check('(the key is changed in one tab)', await a.changeKey('password-1', 'password-2') === '', a.vm.encForm.err);
check('that tab reads and writes on without a reload', await plain(a, 'one') === 'first-pw' && await a.save(rec(a, 'one'), { p: 'second-pw' }) === '' && await plain(a, 'one') === 'second-pw', a.said.at(-1));
const m = await o.save(rec(o, 'two'), { p: 'lost?' });
const q = await tab(); await q.unlock('password-2'); await go(q, c);
check('the other is told to reload, its form stays open, and nothing is lost', /reload/.test(m) && o.vm.modal && o.vm.form.p === 'lost?' && await plain(q, 'two') === 'import-pw2', m + ' ' + await plain(q, 'two'));
const n0 = (await srv.sql('select count(*) n from oc_regibase_records'))[0].n;
o.vm.modal = null; const m2 = await o.save(null, { t: 'three', p: 'lost too?' });
check('the same for a new record', /reload/.test(m2) && (await srv.sql('select count(*) n from oc_regibase_records'))[0].n === n0, m2);

console.log('== 2: a tab from before there was a key, and a collection that has got its own');
const e = (await a.raw('POST', 'collections', { name: 'E', fields: F })).body.id;
await go(a, e); Object.assign(a.vm.sharePanel, { recipient: 'bob', recipientType: 'user', perm: 'edit', password: 'share-pw', shareSecrets: true, expires: '' }); await a.vm.addShare();
await go(early, e); const m3 = await early.save(null, { t: 'early', p: 'typed-early' });
check('it is told to reload, and nothing is stored in plain text', a.vm.current.key_wrap && /reload/.test(m3) && !/typed-early/.test(await text()), a.vm.sharePanel.err + m3);

console.log('== 15: the fields changed while somebody saves a record');
await go(a, c); await go(q, c);
await a.save(null, { t: 'four', p: 'x', n: '12' }); await a.save(null, { t: 'five', p: 'x', n: '13' }); await go(q, c); await go(a, c);
a.vm.openSchemaEditor(); const nf = a.vm.schemaFields.filter((f) => f.key !== 'n');   // takes the note away: every record is written
const plan = {}; const commit = a.vm.commitSchema; a.vm.commitSchema = async (x, y) => { Object.assign(plan, { x, y }); };
a.vm.schemaFields = nf; await a.vm.saveSchema(); if (a.vm.schemaPlan) Object.assign(plan, { x: a.vm.schemaPlan.fields, y: a.vm.schemaPlan.changed });
await q.save(rec(q, 'four'), { p: 'saved meanwhile', n: '99' });
a.vm.commitSchema = commit; await commit(plan.x, plan.y); await go(q, c);
const four = rec(q, 'four'); const five = rec(q, 'five');
check('the other’s record keeps what was saved', await plain(q, 'four') === 'saved meanwhile' && four.data.n === '99', await plain(q, 'four') + ' ' + four.data.n);
check('and the fields and the other records are as they were', q.vm.current.fields.length === 3 && five.data.n === '13' && /Somebody else/.test(a.said.join()), q.vm.current.fields.length + ' ' + five.data.n);

console.log('== 15: a refresh from KeePass');
await go(a, c); await go(q, c);
a.vm.pwr = { ...a.vm.pwr, busy: false, recs: JSON.parse(JSON.stringify(a.vm.records)), delGone: false, plan: { add: [], gone: [], fields: null, update: [{ id: rec(a, 'five').id, data: { ...rec(a, 'five').data, p: 'from keepass' } }] } };
await q.save(rec(q, 'five'), { n: 'mine' });
await a.vm.commitPwr(); await go(q, c);
check('does not write over a record changed after it was compared, and says so', rec(q, 'five').data.n === 'mine' && await plain(q, 'five') === 'x' && /changed in RegiBase/.test(a.vm.pwr.err), rec(q, 'five').data.n + ' ' + a.vm.pwr.err);

console.log('== 9: several choices stored as a list');
check('are read as the choices they are', JSON.stringify(a.vm.cbSplit(['a', 'b'], { options: ['a', 'b', 'c'] })) === '["a","b"]', JSON.stringify(a.vm.cbSplit(['a', 'b'], { options: ['a', 'b', 'c'] })));

console.log('== 1: a field made secret');
const d = (await a.raw('POST', 'collections', { name: 'D', fields: F })).body.id;
await go(a, d); await a.save(null, { t: 'five', p: 'x', n: 'note-was-open' }); await a.save(rec(a, 'five'), { n: 'note-now' }); await go(a, d);
a.vm.openSchemaEditor(); a.vm.schemaFields.find((f) => f.key === 'n').secret = true; await a.vm.saveSchema();
check('what it held is nowhere in plain text', !/note-was-open|note-now/.test(await text()) && await a.vm.secretPlain(rec(a, 'five').data.n) === 'note-now', a.said.at(-1));

console.log('== a number field made secret');
const G = [F[0], { key: 'pin', label: 'PIN', type: 'number' }];
const g = (await a.raw('POST', 'collections', { name: 'G', fields: G })).body.id;
await go(a, g); await a.save(null, { t: 'six', pin: 48151 }); await a.save(rec(a, 'six'), { pin: 62342 });   // a number box gives numbers
a.vm.openSchemaEditor(); a.vm.schemaFields.find((f) => f.key === 'pin').secret = true; await a.vm.saveSchema();
check('its numbers are nowhere in plain text', !/48151|62342/.test(await text()) && await a.vm.secretPlain(rec(a, 'six').data.pin) === '62342', a.said.at(-1));

console.log('== the type of a secret field changed');
const H = [F[0], { key: 'due', label: 'Due', type: 'text', secret: true }, { key: 'kind', label: 'Kind', type: 'text', secret: true }, { key: 'at', label: 'At', type: 'datetime', secret: true }];
const h = (await a.raw('POST', 'collections', { name: 'H', fields: H })).body.id;
await go(a, h); await a.save(null, { t: 'seven', due: '2027-05', kind: 'red', at: '2027-05-06 07:08' }); await a.save(null, { t: 'eight', due: 'soon', kind: 'blue', at: '2028-01-02 03:04' });
a.vm.openSchemaEditor();
for (const [k, type] of [['due', 'month'], ['kind', 'select'], ['at', 'date']]) a.vm.schemaFields.find((f) => f.key === k).type = type;
await a.vm.saveSchema();
check('only the value that does not fit is asked about', a.vm.schemaPlan && a.vm.schemaPlan.destructive.length === 1 && /1 value/.test(a.vm.schemaPlan.destructive[0]), JSON.stringify(a.vm.schemaPlan && a.vm.schemaPlan.destructive));
if (a.vm.schemaPlan) { a.vm.schemaAck = true; await a.vm.confirmSchemaMigrate(); }
const open = async (t) => { const d0 = rec(a, t).data; return JSON.stringify([await a.vm.secretPlain(d0.due), await a.vm.secretPlain(d0.kind), await a.vm.secretPlain(d0.at)]); };
check('the values are kept, and still encrypted', await open('seven') === '["2027-05","red","2027-05-06"]' && await open('eight') === '["","blue","2028-01-02"]' && ['due', 'kind', 'at'].every((k) => /^rbenc1:/.test(rec(a, 'seven').data[k])), await open('seven') + await open('eight'));
check('no secret value, encrypted or not, is among the choices', !/rbenc1|red|blue/.test(JSON.stringify(a.vm.current.fields.map((f) => f.options))), JSON.stringify(a.vm.current.fields.map((f) => f.options)));

console.log('== numbers in a secret field from before there was a key');
await a.removeKey('password-2');
const k2 = (await a.raw('POST', 'collections', { name: 'K', fields: G })).body.id;
await go(a, k2); await a.save(null, { t: 'nine', pin: 77123 });
a.vm.openSchemaEditor(); a.vm.schemaFields.find((f) => f.key === 'pin').secret = true; await a.vm.saveSchema();
check('(plain without a key)', /77123/.test(await text()));
await a.setKey('password-3'); await go(a, k2);
check('are encrypted when one is set', !/77123/.test(await text()) && await a.vm.secretPlain(rec(a, 'nine').data.pin) === '77123', a.vm.encForm.err);
await a.removeKey('password-3'); await go(a, k2);
check('and come back when it is removed', String(rec(a, 'nine').data.pin) === '77123', rec(a, 'nine').data.pin);
srv.stop();
console.log(bad ? `\n${bad} FAILED` : '\nALL PASS');
process.exit(bad ? 1 : 0);
