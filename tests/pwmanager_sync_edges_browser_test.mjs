/*
 * Sync with a KeePass file against any mixture of changes on both sides (js/pwmanager.js), in a
 * real browser with the libraries RegiBase ships. After every sync both sides hold the same, no
 * value of the side that changed it is lost, and a second sync finds nothing to do. And what
 * RegiBase shows in its own way (an entry without a title, a group name with a space at its end)
 * is not written into the file.
 * Run: node tests/pwmanager_sync_edges_browser_test.mjs [first seed] [how many]
 */
import { chromium } from '/root/editbase-tests/pw.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const js = process.env.RB_JS_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'js');
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await b.newPage();
await page.route('http://localhost:8123/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>t</title>' }));
await page.goto('http://localhost:8123/');
for (const f of ['vendor/kdbxweb.min.js', 'vendor/argon2.umd.min.js', 'pwmanager.js']) await page.addScriptTag({ content: readFileSync(join(js, f), 'utf8') });
let fail = 0;
const ok = (c, m, extra = '') => { console.log((c ? 'PASS  ' : 'FAIL  ') + m + (c ? '' : '  (' + extra + ')')); if (!c) fail++; };

const r = await page.evaluate(async ([first, count]) => {
  const P = window.RBPw; const k = window.kdbxweb; const PW = 'pw';
  await P.writeKdbx([P.entry({ title: 'x' })], { password: 'x' });
  const L = { title: 'Title', group: 'Group', url: 'URL', username: 'User', password: 'Password', totp: 'TOTP', notes: 'Memo', tags: 'Tags', kpid: 'KeePass ID' };
  const newDb = () => { const db = k.Kdbx.create(new k.Credentials(k.ProtectedValue.fromString(PW)), 'T'); db.setVersion(4); db.setKdf(k.Consts.KdfId.Argon2id); const VT = k.VarDictionary.ValueType; db.header.kdfParameters.set('M', VT.UInt64, new k.Int64(1024 * 1024)); db.header.kdfParameters.set('I', VT.UInt64, new k.Int64(1)); return db; };
  const prot = (s) => k.ProtectedValue.fromString(s); const val = (v) => (v == null ? '' : v instanceof k.ProtectedValue ? v.getText() : String(v));
  const T0 = Date.parse('2026-01-01T00:00:00Z');
  /** RegiBase's side: fields and records, as the page keeps them. */
  const rb = (file) => {
    const col = P.toCollection(file.entries, L, { path: 'a.kdbx' });
    const w = { fields: col.fields, records: [], seq: 0, clock: T0 + 1e9 };
    w.stamp = () => new Date(w.clock += 60000).toISOString().replace(/\.\d+Z/, 'Z');
    w.records = col.records.map((d) => ({ id: ++w.seq, data: d, updated_at: w.stamp() }));
    w.sync = async (buf, choice) => {
      const f = await P.readKdbx(buf, PW, null);
      const plan = P.planSync(w.fields, w.records, f, L); const applied = P.syncApply(plan, choice || {}); const saved = await P.syncSave(f);
      if (plan.fields) w.fields = plan.fields;
      const at = {}; for (const x of w.records) at[x.id] = x.updated_at;
      for (const u of applied.update) { const x = w.records.find((y) => y.id === u.id); x.data = u.data; x.updated_at = at[x.id] = w.stamp(); }
      const ids = applied.add.map((a) => { const x = { id: ++w.seq, data: a.data, updated_at: w.stamp() }; w.records.push(x); at[x.id] = x.updated_at; return x.id; });
      w.records = w.records.filter((x) => !applied.del.includes(x.id));
      const s = P.syncStateAfter(applied, at, ids);
      w.fields = w.fields.map((x) => (x.key === P.UUID_KEY ? { ...x, options: { ...(x.options || {}), kdbx: { ...((x.options || {}).kdbx || {}), sync: s } } } : x));
      return { plan, saved };
    };
    return w;
  };
  const out = { fuzz: [] };

  { // ---- what RegiBase shows in its own way
    const db = newDb(); const g = db.createGroup(db.getDefaultGroup(), 'Work ');
    const e = db.createEntry(g); e.fields.set('Title', ''); e.fields.set('URL', 'https://a.test'); e.fields.set('UserName', 'me'); e.fields.set('Password', prot('1')); e.times.lastModTime = new Date(T0);
    let buf = await db.save(); const w = rb(await P.readKdbx(buf, PW, null));
    ({ saved: buf } = await w.sync(buf));
    const x = w.records[0]; out.shown = x.data.title; x.data = { ...x.data, password: '2' }; x.updated_at = w.stamp();
    ({ saved: buf } = await w.sync(buf));
    const f = await P.readKdbx(buf, PW, null); const en = f.db.getDefaultGroup().groups.flatMap((q) => q.entries.map((z) => [q.name, val(z.fields.get('Title')), val(z.fields.get('Password'))]));
    out.own = JSON.stringify(en); out.groups = JSON.stringify(f.db.getDefaultGroup().groups.map((q) => q.name).filter((n) => n !== 'Recycle Bin'));
    x.data = { ...x.data, title: 'Named', group: 'Home' }; x.updated_at = w.stamp();
    ({ saved: buf } = await w.sync(buf));
    out.named = JSON.stringify((await P.readKdbx(buf, PW, null)).entries.map((z) => [z.group, z.title]));
  }

  for (let seed = first; seed < first + count; seed++) { // ---- any mixture of changes
    let s = seed * 7919; const rnd = (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; };
    const db = newDb(); const word = () => ['', 'a', 'ß "x"', 'two\nlines', ' sp ', 'タグ', 'x'.repeat(rnd(50))][rnd(7)] + rnd(1000);
    const groups = ['', 'Bank', 'Bank/Old', 'Web'];
    const groupOf = (d, path) => { let g = d.getDefaultGroup(); for (const n of path.split('/').filter(Boolean)) g = g.groups.find((c) => c.name === n) || d.createGroup(g, n); return g; };
    const names = ['PIN', 'constructor', 'Memo', 'Ext ra'];
    const change = (e, t) => { const n = ['Title', 'UserName', 'Password', 'URL', 'Notes', names[rnd(4)]][rnd(6)]; const v = rnd(6) === 0 && n !== 'Title' ? '' : word(); if (v === '' && names.includes(n)) e.fields.delete(n); else e.fields.set(n, n === 'Password' || n === 'PIN' ? prot(v) : v); e.times.lastModTime = new Date(t); };
    for (let i = 0; i < 5; i++) { const e = db.createEntry(groupOf(db, groups[rnd(4)])); e.fields.set('Title', 'E' + i); for (let j = 0; j < 4; j++) change(e, T0); }
    let buf = await db.save(); const w = rb(await P.readKdbx(buf, PW, null)); const log = []; let bad = '';
    ({ saved: buf } = await w.sync(buf));
    let kpClock = Date.now() + 1e9;   // KeePass's clock is not behind this computer's
    for (let round = 0; round < 4 && !bad; round++) {
      const f = await P.readKdbx(buf, PW, null); const live = []; const bin = f.db.meta.recycleBinUuid && f.db.meta.recycleBinUuid.id;
      (function walk(g) { if (bin && g.uuid.id === bin) return; live.push(...g.entries); g.groups.forEach(walk); })(f.db.getDefaultGroup());
      const kpTouched = new Set(); const rbTouched = new Set();
      for (let i = rnd(4); i > 0 && live.length; i--) { const e = live[rnd(live.length)]; if (rnd(5) === 0) f.db.move(e, groupOf(f.db, groups[rnd(4)])); change(e, kpClock += 5000); kpTouched.add(e.uuid.id); }
      if (rnd(3) === 0) { const e = f.db.createEntry(groupOf(f.db, 'Web')); e.fields.set('Title', 'new kp ' + round); e.times.lastModTime = new Date(kpClock += 5000); }
      buf = await f.db.save();
      for (let i = rnd(4); i > 0 && w.records.length; i--) {
        const x = w.records[rnd(w.records.length)]; const fs = w.fields.filter((q) => q.key !== P.UUID_KEY && q.key !== 'title'); const q = fs[rnd(fs.length)]; const v = q.key === 'group' ? groups[rnd(4)] : word();
        x.data = { ...x.data, [q.key]: v }; if (v === '') delete x.data[q.key]; x.updated_at = w.stamp(); rbTouched.add(x.data[P.UUID_KEY]);
      }
      if (rnd(3) === 0) { const x = { id: ++w.seq, data: { title: 'new rb ' + round, password: word() }, updated_at: w.stamp() }; w.records.push(x); }
      if (rnd(5) === 0) w.fields = w.fields.concat([{ key: 'own' + round, label: 'Own ' + round, type: 'text' }]);
      const kpWas = Object.fromEntries((await P.readKdbx(buf, PW, null)).entries.map((e) => [e.uuid, e])); const rbWas = new Map(w.records.map((x) => [x.id, { ...x.data }]));
      const one = await w.sync(buf); buf = one.saved;
      const file = await P.readKdbx(buf, PW, null); const byId = Object.fromEntries(file.entries.map((e) => [e.uuid, e]));
      log.push(`round ${round}: kp ${kpTouched.size} rb ${rbTouched.size}`);
      // both sides hold the same
      const two = P.planSync(w.fields, w.records, file, L);
      const left = ['toRb', 'toKp', 'conflicts', 'addRb', 'addKp', 'deletedKp', 'deletedRb'].filter((q) => two[q].length);
      if (left.length) bad = 'a second sync finds ' + JSON.stringify(left.map((q) => [q, two[q][0]]));
      if (w.records.length !== file.entries.length) bad = bad || `${w.records.length} records, ${file.entries.length} entries`;
      // a change made on one side only is on both now
      const flat = (e) => JSON.stringify([e.group, e.title, e.username, e.password, e.url, e.notes, e.custom.map((c) => [c.name, c.value]).sort()]);
      for (const id of kpTouched) if (!rbTouched.has(id) && byId[id] && flat(byId[id]) !== flat(kpWas[id])) bad = bad || 'changed in KeePass only, but the file is other now: ' + flat(kpWas[id]) + ' ' + flat(byId[id]);
      for (const x of w.records) { const was = rbWas.get(x.id); if (was && !kpTouched.has(x.data[P.UUID_KEY])) for (const q of Object.keys(was)) if (q !== P.UUID_KEY && q !== 'tags' && was[q] !== x.data[q]) bad = bad || `changed in RegiBase only, but ${q} is other now: ` + JSON.stringify([was[q], x.data[q]]); }
    }
    out.fuzz.push([seed, bad, log.join('; ')]);
  }
  return out;
}, [Number(process.argv[2] || 1), Number(process.argv[3] || 12)]);
ok(r.shown === 'https://a.test' && r.own === '[["Work ","","2"]]' && r.groups === '["Work "]', 'an entry without a title in the group "Work ": only the password goes into the file', r.shown + ' ' + r.own + ' ' + r.groups);
ok(r.named === '[["Home","Named"]]', 'a title and a group given in RegiBase do go into it', r.named);
for (const [seed, bad, log] of r.fuzz) ok(!bad, `seed ${seed}: both sides the same after every sync, nothing lost`, bad + ' after ' + log);
console.log(fail ? '\n' + fail + ' FAILED' : '\nALL PASS');
await b.close(); process.exit(fail ? 1 : 0);
