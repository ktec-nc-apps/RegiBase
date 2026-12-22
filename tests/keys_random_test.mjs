/**
 * Two tabs of the same person (and somebody a collection is shared with) do everything that
 * touches secret values, in a random order, some of it at the same moment and some of it with
 * a database error in the middle. After every step:
 *   - every record's secret value opens with the key in use for its collection, and is what was
 *     entered;
 *   - nothing encrypted anywhere (records, versions, undo history) is under a key no longer in
 *     use, and while there is a master key no secret value is anywhere in plain text.
 * The page's own script does the work (page.mjs), on a real database (dbworld.php); what is
 * stored is checked here on its own, not with the app's code.
 *
 * Run:  RB_TEST_DB_SOCKET=… node tests/keys_random_test.mjs        RB_SEED, RB_STEPS, RB_RUNS
 */
import { webcrypto, createHash } from 'node:crypto';
import { server, page } from './page.mjs';

const STEPS = Number(process.env.RB_STEPS || 60); const RUNS = Number(process.env.RB_RUNS || 6);
const SEED = Number(process.env.RB_SEED || 1);
const dec64 = (s) => Buffer.from(s, 'base64');
async function keyOf(pw, salt) {   // one round, as page({ fastKdf })
  const b = await webcrypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveKey']);
  return webcrypto.subtle.deriveKey({ name: 'PBKDF2', salt: dec64(salt), iterations: 1, hash: 'SHA-256' }, b, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const rawKey = (b64) => webcrypto.subtle.importKey('raw', dec64(b64), { name: 'AES-GCM' }, false, ['decrypt']);
async function open(key, v) {
  const [, iv, ct] = v.split(':');
  try { return new TextDecoder().decode(await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: dec64(iv) }, key, dec64(ct))); } catch (e) { return null; }
}
const FIELDS = [{ key: 't', label: 'Name', type: 'text', is_title: true }, { key: 'p', label: 'Password', type: 'password', secret: true }, { key: 'n', label: 'Note', type: 'text' }];

async function run(seed) {
  let x = seed * 2654435761 >>> 0 || 1;
  const rnd = (n) => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n; };
  const pick = (a) => a[rnd(a.length)];
  const s1 = await server({ fresh: true }); if (!s1) return null;
  const s2 = await server(); const s3 = await server();
  const slow = () => rnd(4);
  let browsers = 0;
  const fresh = (srv, uid = 'alice') => page(srv, { fastKdf: true, slow, uid, browser: 'browser-' + String(++browsers).padStart(8, '0') });
  const tabs = [{ srv: s1 }, { srv: s2 }];
  let pw = null; let n = 0;
  const model = new Map();     // collection -> Map(record id -> {t, p})
  const entered = new Set();   // every secret value ever entered
  const notes = new Set();     // values of a field that was made secret later
  const log = []; const shared = new Map();   // collection -> share password of bob
  const passwords = new Set();   // every share password ever set
  const value = () => { const v = 'pw-' + seed + '-' + (++n) + '-' + 'z'.repeat(1 + rnd(5)); entered.add(v); return v; };
  const list = (m) => [...m.values()].map((r) => r.t + '=' + r.p).sort().join(' ');
  const copy = (m) => new Map([...m].map(([k, v]) => [k, { ...v }]));

  async function reopen(tab) {
    tab.p = await fresh(tab.srv);
    if (tab.p.vm.enc.enabled && !(await tab.p.unlock(pw))) throw new Error('the master key does not open the page');
  }
  const says = (tab, n0 = 0) => tab.p.said.slice(n0).join(' | ') + ' ' + (tab.p.vm.toast || '') + ' ' + (tab.p.vm.encForm ? tab.p.vm.encForm.err : '') + ' ' + tab.p.vm.sharePanel.err;
  const go = async (tab, cid) => { await tab.p.vm.loadCollections(); await tab.p.vm.selectCollection(cid); await tab.p.idle(); };
  /** Do $f in the tab; told to reload, it reloads and does it again. */
  async function act(tab, cid, f, again = true) {
    const n0 = tab.p.said.length; tab.p.vm.toast = ''; tab.p.vm.sharePanel.err = '';
    let err = '';
    try { if (cid) await go(tab, cid); await f(tab.p); await tab.p.idle(); } catch (e) { err = String(e.message || e); }
    const m = err + ' ' + says(tab, n0);
    if (again && /reload the page/.test(m)) { await reopen(tab); return act(tab, cid, f, false); }
    return m.trim();
  }

  // ---- what is stored
  async function keys() {
    const c = Object.fromEntries((await s1.sql("select configkey k, configvalue v from oc_preferences where userid = 'alice'")).map((r) => [r.k, r.v]));
    const on = c.enc_enabled === '1';
    const master = on ? await keyOf(pw || '-', c.enc_salt) : null;
    if (on && (await open(master, c.enc_verifier)) !== 'regibase-ok') throw new Error('the stored key is not the one set last');
    if (!on && pw !== null) throw new Error('encryption is off');
    const own = new Map();
    for (const r of await s1.sql("select id, key_wrap from oc_regibase_collections where key_wrap is not null and key_wrap <> ''")) {
      const raw = master ? await open(master, r.key_wrap) : null;
      if (!raw) throw new Error('the key of collection ' + r.id + ' does not open');
      own.set(Number(r.id), await rawKey(raw));
    }
    return { master, own };
  }
  /** What each collection holds now, opened with the key it should be under. */
  async function actual() {
    const { master, own } = await keys();
    const out = new Map((await s1.sql('select id from oc_regibase_collections')).map((r) => [Number(r.id), new Map()]));
    for (const r of await s1.sql('select id, collection_id, data from oc_regibase_records order by id')) {
      const d = JSON.parse(r.data); const cid = Number(r.collection_id);
      let p = d.p || '';
      if (p.startsWith('rbenc1:')) { p = await open(own.get(cid) || master, p); if (p === null) throw new Error('record ' + r.id + ' does not open with the key in use'); } else if (p !== '' && master) throw new Error('record ' + r.id + ' is in plain text');
      if (p !== '' && !entered.has(p)) throw new Error('record ' + r.id + ' holds something never entered');
      if (!out.has(cid)) throw new Error('a record without a collection');
      out.get(cid).set(Number(r.id), { t: d.t, p });
    }
    return out;
  }
  async function everywhere() {
    const { master, own } = await keys();
    const valid = [...(master ? [master] : []), ...own.values()];
    const rows = [];
    for (const [t, c] of [['records', 'data, reading'], ['rec_vers', 'data'], ['version_items', 'data'], ['versions', 'fields_before'], ['history', 'summary, undo_data'], ['collections', 'name, description']]) {
      for (const r of await s1.sql(`select id, ${c} from oc_regibase_${t}`)) rows.push([t, r]);
    }
    for (const [t, r] of rows) {   // the key of a deleted collection that can still be brought back
      const w = t === 'history' && r.undo_data && r.undo_data.kind === 'recreate_collection' && r.undo_data.dump && r.undo_data.dump.settings.key_wrap;
      if (w) { const raw = master && await open(master, w); if (!raw) throw new Error('the key of a deleted collection does not open'); valid.push(await rawKey(raw)); }
    }
    // a share's copy of the collection's key: under the share's password, and only of the key in use
    const copies = (await s1.sql('select s.id, s.enc_key, s.enc_salt, c.key_wrap from oc_regibase_shares s join oc_regibase_collections c on c.id = s.collection_id')).map((r) => ['share ' + r.id, r, r.key_wrap]);
    for (const [t, r] of rows) {
      if (t !== 'history' || !r.undo_data || r.undo_data.kind !== 'recreate_collection') continue;
      for (const s of (r.undo_data.dump.shares || [])) { copies.push(['a share in history ' + r.id, { ...s }, r.undo_data.dump.settings.key_wrap]); delete s.enc_key; }
    }
    for (const [what, s, wrap] of copies) {
      if (!s.enc_key) continue;
      if (!wrap) throw new Error(what + ' has a key the collection does not have');
      const own1 = master && await open(master, wrap); let opened = null;
      for (const p of passwords) if ((opened = await open(await keyOf(p, s.enc_salt), s.enc_key)) !== null) break;
      if (opened === null || opened !== own1) throw new Error(what + ' has another key than the collection');
    }
    for (const [t, r] of rows) {
      const text = JSON.stringify(r).replace(/\\+/g, '');
      for (const v of new Set(text.match(/rbenc1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+/g) || [])) {
        let ok = false;
        for (const k of valid) if ((await open(k, v)) !== null) { ok = true; break; }
        if (!ok) throw new Error(`${t} ${r.id} holds a value under a key no longer in use`);
      }
      if (master) {
        const low = text.toLowerCase();
        for (const v of (low.match(/pw-\d+-\d+-z+/g) || [])) if (entered.has(v)) throw new Error(`${t} ${r.id} holds a secret value in plain text`);
        for (const v of notes) if (low.includes(v)) throw new Error(`${t} ${r.id} holds the value of a field made secret in plain text`);
      }
    }
  }
  /** The store must be one of $wants (Map cid -> records); it becomes the model. */
  async function settle(...wants) {
    const now = await actual();
    const flat = (m) => [...m].map(([c, r]) => c + ': ' + list(r)).sort().join('\n');
    const f = flat(now);
    const i = wants.findIndex((w) => flat(w) === f);
    if (i < 0) throw new Error('the records are not what they should be\n-- expected\n' + wants.map(flat).join('\n-- or\n') + '\n-- stored\n' + f);
    model.clear(); for (const [k, v] of now) model.set(k, v);
    await everywhere();
    return i;
  }
  const whole = () => new Map([...model].map(([k, v]) => [k, copy(v)]));
  const which = async (...pws) => {   // which of these is the master key now
    const c = Object.fromEntries((await s1.sql("select configkey k, configvalue v from oc_preferences where userid = 'alice'")).map((r) => [r.k, r.v]));
    if (c.enc_enabled !== '1') return null;
    for (const q of pws) if (q !== null && (await open(await keyOf(q, c.enc_salt), c.enc_verifier)) === 'regibase-ok') return q;
    throw new Error('no password opens the store any more');
  };

  // ---- the steps. Each returns the state it should lead to.
  const colls = (min = 0) => [...model.keys()].filter((c) => model.get(c).size >= min);
  const rec = (p, id) => p.vm.records.find((r) => r.id === id);
  const adding = async (tab, cid) => {
    const after = whole(); const r = { t: 'r' + (++n), p: value() }; after.get(cid).set('new' + n, r);
    return [after, () => act(tab, cid, async (p) => { const m = await p.save(null, { ...r, n: 'note' }); if (m) throw new Error(m); })];
  };
  const editing = async (tab, cid, id = pick([...model.get(cid).keys()])) => {
    const after = whole(); const p1 = value(); after.get(cid).get(id).p = p1;
    return [after, () => act(tab, cid, async (p) => { const m = await p.save(rec(p, id), { p: p1 }); if (m) throw new Error(m); }), id];
  };
  const deleting = async (tab, cid, id = pick([...model.get(cid).keys()])) => {
    const after = whole(); after.get(cid).delete(id);
    return [after, () => act(tab, cid, (p) => p.vm.deleteRecord(rec(p, id))), id];
  };
  const rekeying = (tab) => {
    const old = pw; const next = pw !== null && rnd(4) === 0 ? null : 'master-' + (++n);
    return [next, () => act(tab, null, async (p) => {
      const m = old === null ? await p.setKey(next) : next === null ? await p.removeKey(old) : await p.changeKey(old, next);
      if (m) throw new Error(m);
    })];
  };
  const steps = {
    async collection(tab) {
      const r = await tab.p.raw('POST', 'collections', { name: 'C' + (++n), fields: FIELDS });
      model.set(r.body.id, new Map()); return [whole()];
    },
    async add(tab) { const [a, f] = await adding(tab, pick(colls())); return [a, f]; },
    async edit(tab) { const c = colls(1); if (!c.length) return null; return editing(tab, pick(c)); },
    async remove(tab) { const c = colls(1); if (!c.length) return null; return deleting(tab, pick(c)); },
    async key(tab) { const [next, f] = rekeying(tab); return [whole(), async () => { const m = await f(); pw = await which(pw, next); return m; }]; },
    async together(tab, other) {   // the key and a save at the same moment
      const c = pick(colls()); const [next, kf] = rekeying(tab);
      const [after, sf] = await (model.get(c).size && rnd(2) ? pick([editing, deleting]) : adding)(other, c);
      const before = whole();
      await Promise.all([act(tab, null, async () => {}), act(other, c, async () => {})]);
      await Promise.all([kf().catch((e) => String(e)), (async () => {
        try { return await sf(); } catch (e) { return String(e.message || e); }   // reloading with the password being changed can fail
      })()]);
      pw = await which(pw, next);
      await reopen(tab); await reopen(other); await go(tab, c);
      return [after, null, null, [before]];
    },
    async undo(tab, other) {   // a few changes, perhaps another key, and all of them taken back
      const c = pick(colls()); const before = whole(); const used = new Set();
      const turns = 1 + rnd(3); let made = 0; const mids = [];
      for (let i = 0; i < turns; i++) {
        const free = [...model.get(c).keys()].filter((k) => !used.has(k));
        const [after, f, id] = await (free.length && rnd(3) ? pick([editing, deleting])(tab, c, pick(free)) : adding(tab, c));
        mids.push(whole()); used.add(id); const m = await f(); if (await settle(after, whole()) === 0) made++; else throw new Error('refused: ' + m);
        for (const k of model.get(c).keys()) if (!before.get(c).has(k)) used.add(k);
      }
      if (rnd(3) === 0) { const [next, f] = rekeying(other); await f(); pw = await which(pw, next); await settle(whole()); }
      mids.push(whole());
      return [before, async () => { let m = ''; for (let i = 0; i < made; i++) m += await act(tab, c, (p) => p.vm.doUndo()); return m; }, null, mids];
    },
    async session(tab, other) {   // a session's changes put back by its version
      if (!colls(1).length) return null;   // a version begins with the first record changed or deleted
      const c = pick(colls(1)); const before = whole();
      await reopen(tab); const b = browsers;
      for (let i = 0; i < 1 + rnd(3); i++) {
        const [after, f] = await (i === 0 || (model.get(c).size && rnd(3)) ? pick([editing, deleting]) : adding)(tab, c);
        await f(); await settle(after);
      }
      if (rnd(3) === 0) { const [next, f] = rekeying(other); await f(); pw = await which(pw, next); }
      const v = await s1.sql('select max(id) id from oc_regibase_versions where collection_id = ? and session_key like ?', [c, 'browser-' + String(b).padStart(8, '0') + '%']);
      if (!v[0].id) { return [whole()]; }
      return [before, () => act(tab, c, (p) => p.vm.restoreSessVersion({ id: Number(v[0].id) }))];
    },
    async share(tab) {   // with its secrets: the collection gets a key of its own
      const c = pick(colls()); if (pw === null || shared.has(c)) return null;
      const w = 'share-' + (++n);
      passwords.add(w);
      return [whole(), async () => act(tab, c, async (p) => {
        Object.assign(p.vm.sharePanel, { recipient: 'bob', recipientType: 'user', perm: 'edit', password: w, shareSecrets: true, expires: '' });
        await p.vm.addShare(); if (p.vm.sharePanel.err) throw new Error(p.vm.sharePanel.err); shared.set(c, w);
      })];
    },
    async unshare(tab) {
      const c = [...shared.keys()].filter((k) => model.has(k)); if (!c.length) return null; const id = pick(c);
      return [whole(), () => act(tab, id, async (p) => { await p.vm.removeShare({ recipient_uid: 'bob', recipient_type: 'user' }); shared.delete(id); })];
    },
    async bob() {   // the other person edits a secret they were given
      const own = (await s1.sql("select id from oc_regibase_collections where key_wrap is not null and key_wrap <> ''")).map((r) => Number(r.id));
      const c = [...shared.keys()].filter((k) => own.includes(k) && model.get(k) && model.get(k).size); if (!c.length) return null;
      const id = pick(c); const has = await s1.sql("select enc_key from oc_regibase_shares where collection_id = ? and recipient_uid = 'bob'", [id]);
      if (!has.length || !has[0].enc_key) return null;
      const r = pick([...model.get(id).keys()]); const after = whole(); const p1 = value(); after.get(id).get(r).p = p1;
      const b = { srv: s3, p: await fresh(s3, 'bob') };
      await b.p.vm.loadCollections();
      Object.assign(b.p.vm.shareUnlock, { open: true, cid: id, password: shared.get(id), next: null });
      await b.p.vm.doShareUnlock();
      await b.p.vm.selectCollection(id);
      const m = await b.p.save(rec(b.p, r), { p: p1 });
      if (m) throw new Error('bob could not save: ' + m);
      return [after];
    },
    async transfer(tab) {
      const from = colls(1); if (!from.length || model.size < 2) return null;
      const a = pick(from); const b = pick(colls().filter((k) => k !== a)); const mode = pick(['move', 'copy']);
      const ids = [...model.get(a).keys()].filter(() => rnd(2)); if (!ids.length) return null;
      const before = whole(); const after = whole();
      for (const i of ids) { after.get(b).set('x' + (++n), { ...model.get(a).get(i) }); if (mode === 'move') after.get(a).delete(i); }
      const own = (await keys()).own;
      return [after, () => act(tab, a, async (p) => {
        p.vm.selectedIds = ids; p.vm.openTransferBulk(mode); await p.vm.onTransferTarget(b); await p.vm.commitTransfer();
      }), null, own.has(a) || own.has(b) ? [before] : null];
    },
    async duplicate(tab) {
      const c = pick(colls()); if (model.size > 7) return null; const after = whole();
      return [after, () => act(tab, c, async (p) => { Object.assign(p.vm.dupForm, { name: 'D' + (++n), withRecords: true }); await p.vm.commitDuplicate(); const id = p.vm.current.id; if (id !== c) after.set(id, copy(model.get(c))); })];
    },
    async json(tab, other) {   // exported, perhaps another key, and imported
      if (model.size > 7) return null;
      const c = pick(colls(1)); if (!c) return null; const was = pw;
      const file = (await tab.p.raw('GET', `collections/${c}/export?format=json`)).body;
      if (rnd(3) === 0) { const [next, f] = rekeying(other); await f(); pw = await which(pw, next); }
      const before = whole(); const after = whole(); const recs = copy(model.get(c));
      const same = was === null || pw === was;
      return [same ? after : before, () => act(tab, null, async (p) => {
        const a = await p.raw('POST', 'import/analyze', { csv: file });
        const r = await p.raw('POST', 'import/commit', { csv: file, collection: { name: 'J' + (++n) }, columns: a.body.columns });
        if (r.status !== 200) throw new Error(r.body.error);
        after.set(r.body.collectionId, recs); await reopen(tab); await go(tab, r.body.collectionId);
      })];
    },
    async csv(tab) {   // comes in as plain text; the page encrypts it when it opens the collection
      if (model.size > 7) return null;
      const v = value(); const after = whole(); const t = 'c' + (++n);
      return [after, () => act(tab, null, async (p) => {
        const csv = `Name,Password\n${t},${v}\n`; const cols = (await p.raw('POST', 'import/analyze', { csv })).body.columns;
        cols[0].key = 't'; cols[1].key = 'p'; cols[1].secret = true;
        const r = await p.raw('POST', 'import/commit', { csv, collection: { name: 'V' + n }, columns: cols });
        after.set(r.body.collectionId, new Map([[1, { t, p: v }]])); await reopen(tab); await go(tab, r.body.collectionId);
      })];
    },
    async backup(tab, other) {   // the whole of it, put back after some changes and perhaps another key
      const then = whole(); const was = pw;
      const zip = (await tab.p.raw('POST', 'backup', { password: 'login' })).body;
      const c = pick(colls()); const [a, f] = await adding(other, c); await f(); await settle(a);
      if (rnd(2)) { const [next, kf] = rekeying(other); await kf(); pw = await which(pw, next); }
      const r = await tab.p.raw('POST', 'restore', { password: 'login', dataUrl: zip, mode: 'overwrite' });
      if (r.status !== 200) throw new Error('restore: ' + JSON.stringify(r.body));
      pw = was; shared.clear(); await reopen(tab); await reopen(other);
      const now = await actual();   // the collections have new ids
      const flat = (m) => [...m.values()].map(list).sort().join('\n');
      if (flat(now) !== flat(then)) throw new Error('the backup did not come back as it was');
      model.clear(); for (const [k, v] of now) model.set(k, v);
      return [whole()];
    },
    async collectionUndo(tab, other) {   // a collection deleted, perhaps another key, and brought back
      if (model.size < 2) return null;
      const c = pick(colls()); const recs = copy(model.get(c));
      const r = await tab.p.raw('DELETE', 'collections/' + c); if (r.status !== 200) throw new Error('delete: ' + JSON.stringify(r.body));
      model.delete(c); shared.delete(c); await settle(whole());
      if (rnd(2)) { const [next, f] = rekeying(other); await f(); pw = await which(pw, next); await settle(whole()); }
      const u = await tab.p.raw('POST', 'history/undo', {}); if (!u.body.undone) throw new Error('undo: ' + JSON.stringify(u.body));
      const id = [...(await actual()).keys()].find((k) => !model.has(k)); const after = whole(); after.set(id, recs);
      return [after];
    },
    async makeSecret(tab) {   // a field made secret: what it held goes from everywhere
      if (pw === null || model.size > 7) return null;
      const c = (await tab.p.raw('POST', 'collections', { name: 'S' + (++n), fields: FIELDS })).body.id;
      model.set(c, new Map()); const v1 = 'note-' + seed + '-' + (++n) + 'q'; const v2 = 'note-' + seed + '-' + (++n) + 'q'; const p1 = value();
      const after = whole(); after.get(c).set(1, { t: 'S', p: p1 });
      return [after, async () => {
        let m = await act(tab, c, async (p) => { await p.save(null, { t: 'S', p: p1, n: v1 }); });
        m += await act(tab, c, (p) => p.save(p.vm.records[0], { n: v2 }));
        m += await act(tab, c, async (p) => { p.vm.openSchemaEditor(); const f = p.vm.schemaFields.find((q) => q.key === 'n'); f.secret = true; await p.vm.saveSchema(); });
        notes.add(v1); notes.add(v2); return m;
      }];
    },
  };
  const names = Object.keys(steps); const heavy = new Set(['backup', 'collectionUndo', 'makeSecret', 'csv', 'json', 'duplicate', 'collection']);
  const canFail = new Set(['add', 'edit', 'remove', 'key', 'share', 'transfer', 'undo', 'session']);
  let now = '';
  try {
    for (const t of tabs) await reopen(t);
    for (let i = 0; i < 2; i++) { await steps.collection(tabs[0]); }
    await settle(whole());
    for (let i = 0; i < STEPS; i++) {
      const name = pick(names); if (heavy.has(name) && rnd(3)) { i--; continue; }
      const [a, b] = rnd(2) ? tabs : [tabs[1], tabs[0]];
      now = name; const r = await steps[name](a, b); if (!r) { i--; continue; }
      const [want, f, , or] = r; let m = ''; let failing = false;
      if (f) {
        failing = canFail.has(name) && rnd(4) === 0; const was = whole();
        if (failing) await a.srv.send({ fail: 1 + rnd(9), table: 'regibase_' });
        m = await f();
        if (failing) await a.srv.send({ fail: 0 });
        log.push(name + (failing ? ' (database error)' : '') + (m ? ': ' + m.slice(0, 90) : ''));
        if (failing) await reopen(a);
        await settle(want, ...(failing || name === 'transfer' ? or || [] : []), ...(failing ? [was] : []));
      } else { log.push(name); await settle(want, ...(or || [])); }
    }
    return { ok: true, steps: log.length };
  } catch (e) {
    return { ok: false, why: `step ${log.length + 1} (${now}): ${e.message}`, log };
  } finally { for (const s of [s1, s2, s3]) s.stop(); }
}

let bad = 0;
for (let i = 0; i < RUNS; i++) {
  const r = await run(SEED + i);
  if (r === null) process.exit(0);   // no database: said by the server
  if (r.ok) console.log(`PASS  seed ${SEED + i}: ${r.steps} steps`);
  else { bad++; console.log(`FAIL  seed ${SEED + i}: ${r.why}\n      after: ${r.log.slice(-8).join(' -> ')}`); }
}
void createHash;
console.log(bad ? `\n${bad} FAILED` : '\nALL PASS');
process.exit(bad ? 1 : 0);
