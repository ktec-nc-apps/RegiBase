// RegiBase HTTP API: a required field may not be left empty (GitHub #3 follow-up).
// The same rule as the page: a new record is checked in full; an edit only where it empties a
// field that had a value. Run with USER_, PASS_ and URL_ (a user made for the run).
const { USER_, USER2_, PASS_, URL_ } = process.env;
const B = URL_.replace(/\/+$/, '') + '/apps/regibase/api';
const hdr = (u) => ({ Authorization: 'Basic ' + Buffer.from(u + ':' + PASS_).toString('base64'), 'OCS-APIRequest': 'true', 'Content-Type': 'application/json', Accept: 'application/json' });
const H = hdr(USER_);
const api = async (m, p, b, h = H) => { const r = await fetch(B + p, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} return { s: r.status, j, t }; };
let bad = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) bad += 1; };
const col = await api('POST', '/collections', { name: 'API required e2e', fields: [
  { key: 'title', label: 'Title', type: 'text', is_title: true, required: true },
  { key: 'author', label: 'Author', type: 'text' },
  { key: 'isbn', label: 'ISBN', type: 'text', required: true },
] });
ok(col.s === 201, 'a collection with two required fields is made (' + col.s + ')');
const cid = col.j.id;
try {
  let r = await api('POST', `/collections/${cid}/records`, { data: { title: 'Dune', author: 'Frank Herbert' } });
  ok(r.s === 400 && /ISBN/.test(r.j && r.j.error), 'a new record without a required field is refused with its name: ' + r.s + ' ' + (r.j && r.j.error));
  r = await api('POST', `/collections/${cid}/records`, { data: { title: '   ', isbn: '1' } });
  ok(r.s === 400, 'spaces only count as empty (' + r.s + ')');
  r = await api('POST', `/collections/${cid}/records`, { data: { title: 'Dune', author: 'Frank Herbert', isbn: '978-0441013593' } });
  ok(r.s === 201, 'a complete new record is made (' + r.s + ')');
  const id = r.j.id;
  const u0 = await api('POST', `/collections/${cid}/records`, { data: { title: 'Undo me', isbn: '1' } });   // before Author is made required
  r = await api('PUT', `/records/${id}`, { data: { author: 'x' } });
  ok(r.s === 400 && /Title|ISBN/.test(r.j && r.j.error), 'an update that leaves out required values is refused: ' + r.s + ' ' + (r.j && r.j.error));
  r = await api('GET', `/records/${id}`);
  ok(r.j.data.title === 'Dune' && r.j.data.isbn === '978-0441013593', 'and the record is unchanged');
  r = await api('PUT', `/records/${id}`, { data: { ...r.j.data, author: 'F. Herbert' } });
  ok(r.s === 200 && r.j.data.author === 'F. Herbert', 'an update that keeps them is saved (' + r.s + ')');
  // a field made required later: records without it can still be edited
  const r2 = await api('POST', `/collections/${cid}/records`, { data: { title: 'Emma', isbn: '1' } });
  const full = await api('GET', `/collections/${cid}`);
  const fields = full.j.fields.map((f) => ({ ...f, required: f.key === 'author' ? true : f.required }));
  const pf = await api('PUT', `/collections/${cid}/fields`, { fields });
  ok(pf.s === 200, 'Author is made required later (' + pf.s + ')');
  r = await api('PUT', `/records/${r2.j.id}`, { data: { title: 'Emma (2nd ed.)', isbn: '1' } });
  ok(r.s === 200, 'a record that never had an Author can still be edited (' + r.s + ')');
  // bulk update (find and replace) follows the same rule
  r = await api('POST', `/collections/${cid}/records/bulk`, { updates: [{ id, data: { title: '', author: 'F. Herbert', isbn: '978-0441013593' } }] });
  ok(r.s === 400, 'a bulk update that empties a required field is refused (' + r.s + ')');
  r = await api('GET', `/records/${id}`);
  ok(r.j.data.title === 'Dune', 'and writes nothing');
  r = await api('POST', `/collections/${cid}/records/bulk`, { updates: [{ id, data: { title: 'Dune!', author: 'F. Herbert', isbn: '978-0441013593' } }] });
  ok(r.s === 200, 'a bulk update that keeps them is saved (' + r.s + ')');

  // ---- value types: what the page counts as a value, the server does too
  const vt = await api('POST', '/collections', { name: 'API required types e2e', fields: [
    { key: 'title', label: 'Title', type: 'text', is_title: true },
    { key: 'n', label: 'Count', type: 'number', required: true },
    { key: 'd', label: 'Day', type: 'date', required: true },
    { key: 'yes', label: 'Agreed', type: 'checkbox', required: true },
    { key: 'tags', label: 'Tags', type: 'text', required: true },
  ] });
  try {
    const mk = (data) => api('POST', `/collections/${vt.j.id}/records`, { data });
    r = await mk({ title: 'zero', n: 0, d: '2026-12-06', yes: false, tags: ['a'] });
    ok(r.s === 201, 'the number 0, a date, false and a list are values (' + r.s + ' ' + (r.j && r.j.error || '') + ')');
    r = await mk({ title: 'str', n: '0', d: '2026-12-06', yes: 'false', tags: 'a' });
    ok(r.s === 201, 'the same sent as text (' + r.s + ')');
    r = await mk({ title: 'null', n: null, d: '2026-12-06', yes: true, tags: 'a' });
    ok(r.s === 400, 'null is empty (' + r.s + ')');
    r = await mk({ title: 'list', n: 1, d: '2026-12-06', yes: true, tags: [] });
    ok(r.s === 400, 'an empty list is empty (' + r.s + ')');
  } finally { await api('DELETE', `/collections/${vt.j.id}`); }

  // ---- the message comes in the user's language
  await fetch(URL_.replace(/\/+$/, '') + '/ocs/v2.php/cloud/users/' + USER_, { method: 'PUT', headers: H, body: JSON.stringify({ key: 'language', value: 'ja' }) });
  r = await api('POST', `/collections/${cid}/records`, { data: { title: 'x' } });
  ok(r.s === 400 && /^(Author|ISBN) は必須です$/.test(r.j.error), 'in Japanese: ' + (r.j && r.j.error));
  await fetch(URL_.replace(/\/+$/, '') + '/ocs/v2.php/cloud/users/' + USER_, { method: 'PUT', headers: H, body: JSON.stringify({ key: 'language', value: 'en' }) });

  // ---- undo puts back an earlier state even where a required field was empty then
  r = await api('PUT', `/records/${u0.j.id}`, { data: { title: 'Undo me', isbn: '1', author: 'A' } });   // Author is required now; it was empty
  ok(r.s === 200, 'Author is filled in (' + r.s + ')');
  r = await api('POST', '/history/undo', { collection: cid });
  ok(r.s === 200, 'undo runs (' + r.s + ' ' + r.t.slice(0, 120) + ')');
  r = await api('GET', `/records/${u0.j.id}`);
  ok(r.j.data.author === undefined || r.j.data.author === '', 'and the record is back without the Author it had then');

  // ---- a share that cannot see the secrets
  if (USER2_) {
    const sc = await api('POST', '/collections', { name: 'API required shared e2e', fields: [
      { key: 'title', label: 'Title', type: 'text', is_title: true, required: true },
      { key: 'pw', label: 'Password', type: 'password', secret: true, required: true },
    ] });
    try {
      const own = await api('POST', `/collections/${sc.j.id}/records`, { data: { title: 'Server', pw: 'rbenc1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB' } });
      ok(own.s === 201, 'the owner adds a record with its secret (' + own.s + ')');
      r = await api('POST', `/collections/${sc.j.id}/shares`, { recipient: USER2_, perm: 'edit' });
      ok(r.s === 200 || r.s === 201, 'shared to a second user, without the key (' + r.s + ' ' + r.t.slice(0, 100) + ')');
      const H2 = hdr(USER2_);
      const seen = await api('GET', `/records/${own.j.id}`, null, H2);
      ok(seen.s === 200 && !('pw' in seen.j.data), 'the second user does not see the secret (' + seen.s + ')');
      r = await api('PUT', `/records/${own.j.id}`, { data: { ...seen.j.data, title: 'Server 2' } }, H2);
      ok(r.s === 200, 'and can still edit the record without sending it (' + r.s + ' ' + (r.j && r.j.error || '') + ')');
      r = await api('GET', `/records/${own.j.id}`);
      ok(r.j.data.title === 'Server 2' && String(r.j.data.pw).startsWith('rbenc1:'), 'the secret is kept');
    } finally { await api('DELETE', `/collections/${sc.j.id}`); }
  }
} finally {
  const d = await api('DELETE', `/collections/${cid}`);
  ok(d.s === 200, 'the test collection is deleted (' + d.s + ')');
}
console.log(bad ? bad + ' FAILED' : 'ALL PASS');
process.exit(bad ? 1 : 0);
