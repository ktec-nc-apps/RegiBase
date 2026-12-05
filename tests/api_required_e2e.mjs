// RegiBase HTTP API: a required field may not be left empty (GitHub #3 follow-up).
// The same rule as the page: a new record is checked in full; an edit only where it empties a
// field that had a value. Run with USER_, PASS_ and URL_ (a user made for the run).
const { USER_, PASS_, URL_ } = process.env;
const B = URL_.replace(/\/+$/, '') + '/apps/regibase/api';
const H = { Authorization: 'Basic ' + Buffer.from(USER_ + ':' + PASS_).toString('base64'), 'OCS-APIRequest': 'true', 'Content-Type': 'application/json', Accept: 'application/json' };
const api = async (m, p, b) => { const r = await fetch(B + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} return { s: r.status, j, t }; };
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
} finally {
  const d = await api('DELETE', `/collections/${cid}`);
  ok(d.s === 200, 'the test collection is deleted (' + d.s + ')');
}
console.log(bad ? bad + ' FAILED' : 'ALL PASS');
process.exit(bad ? 1 : 0);
