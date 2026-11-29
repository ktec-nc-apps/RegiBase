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
//   del <name>                     delete one memory
//   sec-list [word]                titles, type, ID and URL of the secrets (never the values)
//   sec-get <title>                print one secret, decrypted
//   sec-put <title> [--kind K] [--id ID] [--url U] [--body TEXT]   value from standard input, saved encrypted
//
// Settings: rb.config.json next to this file, or the file named by RB_CONFIG:
//   { "base": "https://cloud.example.com", "user": "ai-memory", "password": "<app password>",
//     "masterKey": "<master key>", "memory": <collection number>, "secret": <collection number> }
// Optional: "index" (default "MEMORY"), "machine" (default: this computer's name).
import { readFileSync } from 'node:fs';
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
    try {
      const r = await fetch(cfg.base.replace(/\/+$/, '') + '/apps/regibase/api' + path, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
      const t = await r.text();
      if (!r.ok) throw new Error(method + ' ' + path + ' → ' + r.status + ' ' + t.slice(0, 200));
      return t ? JSON.parse(t) : null;
    } catch (e) { if (i >= 2) throw e; await new Promise((s) => setTimeout(s, 1000 * (i + 1))); }
  }
}
const rows = (j) => Array.isArray(j) ? j : (j.records || j);
const data = (r) => typeof r.data === 'string' ? JSON.parse(r.data) : r.data || {};

// Encryption as RegiBase does it: PBKDF2-SHA256 → AES-256-GCM, "rbenc1:<iv>:<ciphertext>"
let keyP;
function masterKey() {
  if (!keyP) keyP = (async () => {
    const s = await api('GET', '/settings');
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(cfg.masterKey), 'PBKDF2', false, ['deriveKey']);
    const k = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: Buffer.from(s.enc_salt, 'base64'), iterations: Number(s.enc_kdf_iter) || 250000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const v = await dec(k, s.enc_verifier).catch(() => null);   // a wrong key fails to decrypt
    if (v !== 'regibase-ok') throw new Error('wrong master key');
    return k;
  })();
  return keyP;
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
function opts(a) { const o = {}, rest = []; for (let i = 0; i < a.length; i++) { if (a[i].startsWith('--')) o[a[i].slice(2)] = a[++i]; else rest.push(a[i]); } return { o, rest }; }
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const machine = () => cfg.machine || ((process.env.COMPUTERNAME || os.hostname()) + (process.env.WSL_DISTRO_NAME ? '_WSL' : ''));

// Find by name: RegiBase's search narrows the list, then the name must match exactly
async function findByTitle(coll, title) {
  const list = rows(await api('GET', `/collections/${coll}/records?q=${encodeURIComponent(title)}`));
  return list.find((r) => (data(r).title || r.title) === title) || null;
}

const [cmd, ...args] = process.argv.slice(2);
const { o, rest } = opts(args);
try {
  switch (cmd) {
    case 'index': { const r = await findByTitle(cfg.memory, INDEX); process.stdout.write(r ? data(r).memo || '' : `(there is no index named ${INDEX} yet)\n`); break; }
    case 'list': {
      for (const r of rows(await api('GET', `/collections/${cfg.memory}/records` + (rest[0] ? `?q=${encodeURIComponent(rest[0])}` : '')))) {
        const d = data(r); if (!rest[0] || (d.title || '').includes(rest[0])) console.log([d.title, d.machine || '', d.last_updated || ''].join('\t'));
      }
      break;
    }
    case 'get': { const r = await findByTitle(cfg.memory, rest[0]); if (!r) { console.error('not found: ' + rest[0]); process.exit(1); } process.stdout.write(data(r).memo || ''); break; }
    case 'search': { for (const r of rows(await api('GET', `/collections/${cfg.memory}/records?q=${encodeURIComponent(rest[0] || '')}`))) console.log(data(r).title); break; }
    case 'put': {
      const title = rest[0]; if (!title) throw new Error('no name given');
      const memo = o.text != null ? o.text : await stdin();
      const r = await findByTitle(cfg.memory, title);
      const d = { title, machine: o.machine || (r && data(r).machine) || machine(), memo, last_updated: now(), ...(o.kind ? { kind: o.kind } : {}) };
      if (r) { await api('PUT', `/records/${r.id}`, { data: { ...data(r), ...d }, _manualVersion: true }); console.log('replaced ' + title); }
      else { d.creation_date = now(); await api('POST', `/collections/${cfg.memory}/records`, { data: d }); console.log('created ' + title); }
      break;
    }
    case 'del': { const r = await findByTitle(cfg.memory, rest[0]); if (!r) throw new Error('not found: ' + rest[0]); await api('DELETE', `/records/${r.id}`); console.log('deleted ' + rest[0]); break; }
    case 'sec-list': {
      for (const r of rows(await api('GET', `/collections/${cfg.secret}/records` + (rest[0] ? `?q=${encodeURIComponent(rest[0])}` : '')))) { const d = data(r); console.log([d.title, d.kind || '', d.id || '', d.url || ''].join('\t')); }
      break;
    }
    case 'sec-get': {
      const r = await findByTitle(cfg.secret, rest[0]); if (!r) { console.error('not found: ' + rest[0]); process.exit(1); }
      const d = data(r); console.log(JSON.stringify({ ...d, secret: await dec(await masterKey(), d.secret) }, null, 2));
      break;
    }
    case 'sec-put': {
      const title = rest[0]; if (!title) throw new Error('no title given');
      const k = await masterKey(); const val = o.secret != null ? o.secret : (await stdin()).replace(/\r?\n$/, '');
      const r = await findByTitle(cfg.secret, title);
      const d = { title, ...(o.kind ? { kind: o.kind } : {}), ...(o.id ? { id: o.id } : {}), ...(o.url ? { url: o.url } : {}), ...(o.body ? { body: o.body } : {}), secret: await enc(k, val) };
      if (r) { await api('PUT', `/records/${r.id}`, { data: { ...data(r), ...d }, _manualVersion: true }); console.log('replaced ' + title); }
      else { await api('POST', `/collections/${cfg.secret}/records`, { data: d }); console.log('created ' + title); }
      break;
    }
    default: console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).join('\n'));
  }
} catch (e) { console.error('rb: ' + e.message); process.exit(1); }
