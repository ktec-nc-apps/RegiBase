// RegiBase AI tools (as AI-Hub calls them): a required field may not be left empty, but a required
// secret field is left to the person (the assistant never writes a secret value).
// Runs on the Nextcloud server itself (calls the tools through PHP as www-data). USER_, PASS_, URL_.
import { execFileSync } from 'node:child_process';
import { writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const { USER_, PASS_, URL_ } = process.env;
const NC = process.env.NC_ || '/var/www/nextcloud';
const B = URL_.replace(/\/+$/, '') + '/apps/regibase/api';
const H = { Authorization: 'Basic ' + Buffer.from(USER_ + ':' + PASS_).toString('base64'), 'OCS-APIRequest': 'true', 'Content-Type': 'application/json', Accept: 'application/json' };
const api = async (m, p, b) => { const r = await fetch(B + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} return { s: r.status, j }; };
let bad = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) bad += 1; };
const dir = mkdtempSync(join(tmpdir(), 'rbai-'));
const php = join(dir, 'run.php');
writeFileSync(php, `<?php
require '${NC}/lib/base.php';
$tools = \\OCP\\Server::get(\\OCA\\RegiBase\\Service\\AiTools::class)->tools(fn () => \\OCA\\RegiBase\\Service\\AiService::SOURCES);
[$uid, $name, $args] = [$argv[1], $argv[2], json_decode($argv[3], true)];
echo $tools[$name]['run']($uid, $args);
`);
execFileSync('chmod', ['-R', 'a+rX', dir]);
const tool = (name, args) => JSON.parse(execFileSync('sudo', ['-u', 'www-data', 'php', php, USER_, name, JSON.stringify(args)], { encoding: 'utf8' }));
const col = await api('POST', '/collections', { name: 'AI required e2e', fields: [
  { key: 'title', label: 'Title', type: 'text', is_title: true, required: true },
  { key: 'note', label: 'Note', type: 'text' },
  { key: 'pw', label: 'Password', type: 'password', secret: true, required: true },
] });
ok(col.s === 201, 'a collection with a required title and a required secret is made');
const cid = col.j.id;
try {
  let o = tool('create_records', { collection_id: cid, records: [{ note: 'no title' }] });
  ok(/Title/.test(o.error || ''), 'the assistant cannot add a record without its title: ' + (o.error || JSON.stringify(o)));
  o = tool('create_records', { collection_id: cid, records: [{ title: 'Mail server', note: 'n' }] });
  ok(o.created === 1, 'it can add one with the title, leaving the required secret to the person: ' + JSON.stringify(o).slice(0, 120));
  const id = o.ids && o.ids[0];
  o = tool('update_records', { updates: [{ id, data: { title: '' } }] });
  ok(o.updated === 0 && o.failed && /Title/.test(o.failed[0].why), 'it cannot empty the title: ' + JSON.stringify(o.failed));
  o = tool('update_records', { updates: [{ id, data: { note: 'changed' } }] });
  ok(o.updated === 1, 'it can change another field while the secret is still empty: ' + JSON.stringify(o).slice(0, 120));
  const r = await api('GET', `/records/${id}`);
  ok(r.j.data.title === 'Mail server' && r.j.data.note === 'changed', 'the record holds what the assistant wrote');
} finally {
  const d = await api('DELETE', `/collections/${cid}`);
  ok(d.s === 200, 'the test collection is deleted');
  rmSync(dir, { recursive: true, force: true });
}
console.log(bad ? bad + ' FAILED' : 'ALL PASS');
process.exit(bad ? 1 : 0);
