/**
 * tools/ai/rb.mjs against RegiBase on the test database: secrets in a collection with a key of its
 * own, and two sessions writing the same record.
 *   RB_TOOL   the rb.mjs under test (default: this app's)
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { page, server } from './page.mjs';

const tool = process.env.RB_TOOL || join(dirname(fileURLToPath(import.meta.url)), '../tools/ai/rb.mjs');
let bad = 0;
const check = (name, ok, got = '') => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  (' + String(got).slice(0, 300) + ')')); if (!ok) bad++; };
const srv = await server({ fresh: true }); if (!srv) process.exit(0);
let before = null;   // something done just before the next write arrives
const web = createServer((q, r) => {
  const b = []; q.on('data', (x) => b.push(x)); q.on('end', async () => {
    if (before && q.method !== 'GET') { const f = before; before = null; await f(); }
    const a = await srv.send({ verb: q.method, path: q.url.replace(/^.*\/api\//, ''), params: b.length ? JSON.parse(Buffer.concat(b).toString()) : {}, uid: 'alice', browser: '' });
    r.writeHead(a.status, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(a.body));
  });
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const home = mkdtempSync(join(tmpdir(), 'rbtool-'));
const p = await page(srv, {});
const make = async (name, fields) => (await p.raw('POST', 'collections', { name, fields })).body.id;
const memory = await make('Memory', [{ key: 'title', label: 'Title', is_title: true }, { key: 'machine', label: 'Machine' }, { key: 'creation_date', label: 'Created' }, { key: 'last_updated', label: 'Updated' }, { key: 'memo', label: 'Memory', type: 'textarea' }]);
const secret = await make('Secret', [{ key: 'title', label: 'Title', is_title: true }, { key: 'kind', label: 'Kind' }, { key: 'id', label: 'ID' }, { key: 'secret', label: 'Password', type: 'password', secret: true }, { key: 'url', label: 'URL' }, { key: 'body', label: 'Body' }]);
await p.setKey('the master key');
writeFileSync(join(home, 'cfg.json'), JSON.stringify({ base: `http://127.0.0.1:${web.address().port}`, user: 'alice', password: 'x', masterKey: 'the master key', memory, secret, machine: 'test' }));
const rb = (session, args, input = '') => new Promise((done) => {
  const c = spawn('node', [tool, ...args], { env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, RB_CONFIG: join(home, 'cfg.json'), RB_SESSION: session } });
  let out = ''; let err = ''; c.stdout.on('data', (x) => { out += x; }); c.stderr.on('data', (x) => { err += x; });
  c.on('close', (code) => done({ code, out, err })); c.stdin.end(input);
});
const memo = async (n) => (await rb('reader', ['get', n])).out;

let r = await rb('A', ['put', 'MEMORY'], 'line 1\n');
check('put makes a memory', r.code === 0 && await memo('MEMORY') === 'line 1\n', r.err);
await rb('A', ['get', 'MEMORY']); r = await rb('A', ['put', 'MEMORY'], 'line 1\nline 2\n');
check('get, then put: written, as before', r.code === 0 && await memo('MEMORY') === 'line 1\nline 2\n', r.err);
r = await rb('A', ['put', 'MEMORY'], 'line 1\nline 2\nline 3\n');
check('put again without reading again: written', r.code === 0, r.err);
r = await rb('new', ['put', 'MEMORY'], 'line 1\nline 2\nline 3\n');
check('put without ever having read it: written, as before', r.code === 0, r.err);
await rb('A', ['index']); await rb('B', ['get', 'MEMORY']);
await rb('B', ['put', 'MEMORY'], 'from B\n');
r = await rb('A', ['put', 'MEMORY'], 'from A\n');
check('changed by another session since it was read: refused, and it says what to do', r.code === 1 && await memo('MEMORY') === 'from B\n' && /Read it again/.test(r.err), r.code + r.err);
await rb('A', ['get', 'MEMORY']); r = await rb('A', ['put', 'MEMORY'], 'from B\nfrom A\n');
check('read again, it is written', r.code === 0 && await memo('MEMORY') === 'from B\nfrom A\n', r.err);
await rb('B', ['get', 'MEMORY']); await rb('A', ['put', 'MEMORY'], 'A again\n');
r = await rb('B', ['put', 'MEMORY', '--force'], 'B by force\n');
check('--force writes over it', r.code === 0 && await memo('MEMORY') === 'B by force\n', r.err);
const id = (await p.raw('GET', `collections/${memory}/records`)).body[0].id;
before = async () => { await srv.send({ verb: 'PUT', path: 'records/' + id, params: { data: { title: 'MEMORY', memo: 'in between' } }, uid: 'alice', browser: '' }); };
r = await rb('C', ['put', 'MEMORY'], 'from C\n');
check('changed in the moment between reading and writing: refused', r.code === 1 && await memo('MEMORY') === 'in between', r.code + r.err);

const stored = async (title) => { await p.vm.loadCollections(); await p.vm.selectCollection(secret); await p.idle(); const x = p.vm.records.find((q) => q.data.title === title); return x ? p.vm.secretPlain(x.data.secret) : null; };
r = await rb('A', ['sec-put', 'Router', '--kind', 'API'], 's3cret-1\n');
check('sec-put under the master key opens on the page', r.code === 0 && await stored('Router') === 's3cret-1', r.err);
await p.vm.selectCollection(secret);
Object.assign(p.vm.sharePanel, { recipient: 'bob', recipientType: 'user', perm: 'view', password: 'a share password', shareSecrets: true, expires: '' });
await p.vm.addShare();
check('(the collection is shared with its secrets)', !p.vm.sharePanel.err, p.vm.sharePanel.err);
r = await rb('A', ['sec-get', 'Router']);
check('sec-get reads it under the collection’s own key', r.code === 0 && JSON.parse(r.out || '{}').secret === 's3cret-1', r.err);
r = await rb('A', ['sec-put', 'Router'], 's3cret-2\n'); const r2 = await rb('A', ['sec-put', 'New one'], 's3cret-3\n');
check('sec-put writes what the page can open', r.code === 0 && r2.code === 0 && await stored('Router') === 's3cret-2' && await stored('New one') === 's3cret-3', r.err + r2.err + await stored('Router'));
check('and a change of the master key goes through afterwards', await p.changeKey('the master key', 'another master key') === '' && await stored('Router') === 's3cret-2', p.vm.encForm.err);
r = await rb('A', ['sec-put', 'Router'], 'x\n');
check('with the old master key in its settings it stops', r.code === 1 && await stored('Router') === 's3cret-2', r.code);
let notes = ''; try { for (const f of readdirSync(join(home, '.cache/rb-mjs'))) notes += readFileSync(join(home, '.cache/rb-mjs', f), 'utf8'); } catch (e) { /* the old one keeps none */ }
check('nothing of what is in the records is kept on this computer', !/s3cret|from|Router|MEMORY/.test(notes), notes);
web.close(); srv.stop(); rmSync(home, { recursive: true });
console.log(bad ? `\n${bad} FAILED` : '\nALL PASS');
process.exit(bad ? 1 : 0);
