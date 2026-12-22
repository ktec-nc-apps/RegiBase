#!/usr/bin/env node
// rb.mjs — lets an AI read and write its memory and secrets in RegiBase (Nextcloud). Node 18 or later.
// Works with any AI that can run commands. See docs/ai-guide/ for how to set it up.
//
// Usage: node rb.mjs <command> ...
//   index                          print the index (the memory named MEMORY, or "index" in the settings)
//   list [word]                    names, machine and last update of the memories (names containing word)
//   get <name>                     print one memory
//   search <word>                  names of the memories whose text contains word
//   put <name> [--kind K] [--machine M]   write one memory from standard input (an existing name is replaced;
//                                  the text before is kept as a version of the record, so it can be put back)
//                                  If somebody else has changed it since you read it (get, index), nothing is
//                                  written and it says so: read it again, put your change in, write again.
//                                  --force writes over theirs.
//   del <name>                     delete one memory
//   sec-list [word]                titles, type, ID and URL of the secrets (never the values)
//   sec-get <title>                print one secret, decrypted
//   sec-put <title> [--kind K] [--id ID] [--url U] [--body TEXT]   value from standard input, saved encrypted
//                                  (--force as with put)
//
// Settings: rb.config.json next to this file, or the file named by RB_CONFIG:
//   { "base": "https://cloud.example.com", "user": "ai-memory", "password": "<app password>",
//     "masterKey": "<master key>", "memory": <collection number>, "secret": <collection number> }
// Optional: "index" (default "MEMORY"), "machine" (default: this computer's name).
//
// To tell whether a record changed since it was read, the record's number and time (never what is
// in it) are noted in <home>/.cache/rb-mjs/, apart for each session (CLAUDE_CODE_SESSION_ID or RB_SESSION).
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(process.env.RB_CONFIG || join(here, 'rb.config.json'), 'utf8'));
const H = { Authorization: 'Basic ' + Buffer.from(cfg.user + ':' + cfg.password).toString('base64'),
  'OCS-APIRequest': 'true', 'Content-Type': 'application/json', Accept: 'application/json' };
const INDEX = cfg.index || 'MEMORY';

async function api(method, path, body) {
  for (let i = 0; ; i++) {
    let r;
    try {
      r = await fetch(cfg.base.replace(/\/+$/, '') + '/apps/regibase/api' + path, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
      if (r.status >= 500 && method === 'GET' && i < 2) throw new Error('retry');
    } catch (e) {
      // Tried again only when nothing can have been written: a second POST made the record twice.
      const never = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(e.cause && e.cause.code);
      if (i >= 2 || (method !== 'GET' && !never)) throw e;
      await new Promise((s) => setTimeout(s, 1000 * (i + 1))); continue;
    }
    const t = await r.text();
    if (r.ok) return t ? JSON.parse(t) : null;
    const err = new Error(method + ' ' + path + ' → ' + r.status + ' ' + t.slice(0, 200));
    err.status = r.status; try { err.code = JSON.parse(t).code; } catch (e) { /* not JSON */ }
    throw err;
  }
}
const rows = (j) => Array.isArray(j) ? j : (j.records || j);
const data = (r) => typeof r.data === 'string' ? JSON.parse(r.data) : r.data || {};

// Encryption as RegiBase does it: PBKDF2-SHA256 → AES-256-GCM, "rbenc1:<iv>:<ciphertext>"
let keyP;
function masterKey() {
  if (!keyP) keyP = (async () => {
    const s = await api('GET', '/settings');
    if (!s.enc_enabled || !s.enc_salt) throw new Error('no master key is set in RegiBase');
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(cfg.masterKey), 'PBKDF2', false, ['deriveKey']);
    const k = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: Buffer.from(s.enc_salt, 'base64'), iterations: Number(s.enc_kdf_iter) || 250000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const v = await dec(k, s.enc_verifier).catch(() => null);   // a wrong key fails to decrypt
    if (v !== 'regibase-ok') throw new Error('wrong master key');
    return { key: k, id: s.enc_key_id };
  })();
  return keyP;
}
// The key a collection's secrets are under: the master key, or the collection's own key (it gets one
// when it is shared with its secrets), which is kept wrapped with the master key. id: its name, sent
// with what is encrypted with it, so that nothing is stored under a key that was changed meanwhile.
async function keyFor(coll) {
  const m = await masterKey();
  const c = await api('GET', `/collections/${coll}`);
  if (c.is_owner === false) throw new Error('this collection belongs to somebody else: its secrets can only be read and written on the page');
  if (!c.key_wrap) return m;
  const raw = await dec(m.key, c.key_wrap).catch(() => { throw new Error('the key of the collection does not open with the master key'); });
  return { key: await crypto.subtle.importKey('raw', Buffer.from(raw, 'base64'), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']), id: c.key_id };
}
async function dec(k, v) {
  if (typeof v !== 'string' || !v.startsWith('rbenc1:')) return v;
  const [iv, ct] = v.slice(7).split(':');
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(iv, 'base64') }, k, Buffer.from(ct, 'base64')));
}
async function enc(k, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode(String(text)));
  return 'rbenc1:' + Buffer.from(iv).toString('base64') + ':' + Buffer.from(ct).toString('base64');
}

async function stdin() { const c = []; for await (const x of process.stdin) c.push(x); return Buffer.concat(c).toString('utf8'); }
function opts(a) { const o = {}, rest = []; for (let i = 0; i < a.length; i++) { if (a[i] === '--force') o.force = true; else if (a[i].startsWith('--')) o[a[i].slice(2)] = a[++i]; else rest.push(a[i]); } return { o, rest }; }
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const machine = () => cfg.machine || ((process.env.COMPUTERNAME || os.hostname()) + (process.env.WSL_DISTRO_NAME ? '_WSL' : ''));

// Find by name: RegiBase's search narrows the list, then the name must match exactly
async function findByTitle(coll, title) {
  const list = rows(await api('GET', `/collections/${coll}/records?q=${encodeURIComponent(title)}`));
  return list.find((r) => (data(r).title || r.title) === title) || null;
}

// When each record was last changed, as of the last time this session read or wrote it
const seenDir = join(os.homedir(), '.cache', 'rb-mjs');
const seenFile = join(seenDir, createHash('sha256').update(cfg.base + '|' + cfg.user + '|' + (process.env.RB_SESSION || process.env.CLAUDE_CODE_SESSION_ID || '')).digest('hex').slice(0, 24) + '.json');
function seen() { try { return JSON.parse(readFileSync(seenFile, 'utf8')); } catch (e) { return {}; } }
function note(r) {
  if (!r || !r.id || !r.updated_at) return;
  try {
    mkdirSync(seenDir, { recursive: true, mode: 0o700 });
    writeFileSync(seenFile, JSON.stringify({ ...seen(), [r.id]: r.updated_at }), { mode: 0o600 });
    for (const f of readdirSync(seenDir)) if (Date.now() - statSync(join(seenDir, f)).mtimeMs > 30 * 864e5) unlinkSync(join(seenDir, f));
  } catch (e) { /* without it a write is still checked against what was read just before */ }
}
/** Write over record r, unless it was changed since it was read. */
async function replace(r, d, title, key) {
  const was = seen()[r.id];
  const changed = () => new Error(`"${title}" was changed by somebody else after you read it. Nothing was written. Read it again, put your change into it, and write it again (or use --force to write over theirs).`);
  if (!('force' in o) && was && was !== r.updated_at) throw changed();
  try {
    note(await api('PUT', `/records/${r.id}`, { data: { ...data(r), ...d }, _manualVersion: true, _base: r.updated_at || '', ...(key ? { _key: key } : {}) }));
  } catch (e) { throw e.code === 'conflict' ? changed() : e; }
}

const [cmd, ...args] = process.argv.slice(2);
const { o, rest } = opts(args);
try {
  switch (cmd) {
    case 'index': { const r = await findByTitle(cfg.memory, INDEX); note(r); process.stdout.write(r ? data(r).memo || '' : `(there is no index named ${INDEX} yet)\n`); break; }
    case 'list': {
      for (const r of rows(await api('GET', `/collections/${cfg.memory}/records` + (rest[0] ? `?q=${encodeURIComponent(rest[0])}` : '')))) {
        const d = data(r); if (!rest[0] || (d.title || '').includes(rest[0])) console.log([d.title, d.machine || '', d.last_updated || ''].join('\t'));
      }
      break;
    }
    case 'get': { const r = await findByTitle(cfg.memory, rest[0]); if (!r) { console.error('not found: ' + rest[0]); process.exit(1); } note(r); process.stdout.write(data(r).memo || ''); break; }
    case 'search': { for (const r of rows(await api('GET', `/collections/${cfg.memory}/records?q=${encodeURIComponent(rest[0] || '')}`))) console.log(data(r).title); break; }
    case 'put': {
      const title = rest[0]; if (!title) throw new Error('no name given');
      const memo = o.text != null ? o.text : await stdin();
      const r = await findByTitle(cfg.memory, title);
      const d = { title, machine: o.machine || (r && data(r).machine) || machine(), memo, last_updated: now(), ...(o.kind ? { kind: o.kind } : {}) };
      if (r) { await replace(r, d, title); console.log('replaced ' + title); }
      else { d.creation_date = now(); note(await api('POST', `/collections/${cfg.memory}/records`, { data: d })); console.log('created ' + title); }
      break;
    }
    case 'del': { const r = await findByTitle(cfg.memory, rest[0]); if (!r) throw new Error('not found: ' + rest[0]); await api('DELETE', `/records/${r.id}`); console.log('deleted ' + rest[0]); break; }
    case 'sec-list': {
      for (const r of rows(await api('GET', `/collections/${cfg.secret}/records` + (rest[0] ? `?q=${encodeURIComponent(rest[0])}` : '')))) { const d = data(r); console.log([d.title, d.kind || '', d.id || '', d.url || ''].join('\t')); }
      break;
    }
    case 'sec-get': {
      const r = await findByTitle(cfg.secret, rest[0]); if (!r) { console.error('not found: ' + rest[0]); process.exit(1); }
      note(r); const d = data(r);
      const enced = typeof d.secret === 'string' && d.secret.startsWith('rbenc1:');
      console.log(JSON.stringify({ ...d, secret: enced ? await dec((await keyFor(cfg.secret)).key, d.secret) : d.secret }, null, 2));
      break;
    }
    case 'sec-put': {
      const title = rest[0]; if (!title) throw new Error('no title given');
      const k = await keyFor(cfg.secret); const val = o.secret != null ? o.secret : (await stdin()).replace(/\r?\n$/, '');
      const r = await findByTitle(cfg.secret, title);
      const d = { title, ...(o.kind ? { kind: o.kind } : {}), ...(o.id ? { id: o.id } : {}), ...(o.url ? { url: o.url } : {}), ...(o.body ? { body: o.body } : {}), secret: await enc(k.key, val) };
      if (r) { await replace(r, d, title, k.id); console.log('replaced ' + title); }
      else { note(await api('POST', `/collections/${cfg.secret}/records`, { data: d, ...(k.id ? { _key: k.id } : {}) })); console.log('created ' + title); }
      break;
    }
    default: console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).join('\n'));
  }
} catch (e) { console.error('rb: ' + e.message); process.exit(1); }
