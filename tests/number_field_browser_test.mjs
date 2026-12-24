/**
 * Number fields in the real page: every digit typed is kept.
 * Needs RB_TEST_DB_SOCKET, Playwright and Chrome (realpage.mjs).
 */
import { server } from './page.mjs';
import { realPage } from './realpage.mjs';
let bad = 0;
const check = (name, ok, got = '') => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  (' + String(got).slice(0, 300) + ')')); if (!ok) bad++; };
const srv = await server({ fresh: true }); if (!srv) process.exit(0);
const send = (verb, path, params = {}) => srv.send({ verb, path, params, uid: 'alice', browser: 'browser-real0001' });
const c = (await send('POST', 'collections', { name: 'Accounts', fields: [{ key: 't', label: 'Name', type: 'text', is_title: true }, { key: 'n', label: 'Number', type: 'number' }] })).body.id;
const { page, errors, close } = await realPage(srv);
page.on('dialog', (d) => d.accept());
await page.getByText('Accounts').first().click();
const data = async () => (await send('GET', `collections/${c}/records`)).body.map((r) => r.data);
const box = () => page.locator('.modal input[type=number]');
const add = async (name, n) => {
  await page.getByRole('button', { name: '＋ New record' }).first().click();
  await page.locator('.modal input[type=text]').first().fill(name);
  await box().click(); await page.keyboard.type(n, { delay: 5 });
  await page.locator('.modal button[type=submit]').click(); await page.waitForTimeout(400);
};
for (const [n, want] of [['9876543210123457', '9876543210123457'], ['0.12345678901234567', '0.12345678901234567'], ['-12.5', '-12.5'], ['2025', '2025']]) {
  await add('x' + n, n);
  const got = (await data()).find((d) => d.t === 'x' + n);
  check(n + ' is kept as it was typed', got && String(got.n) === want, JSON.stringify(got));
}
check('an ordinary number stays a number', typeof (await data()).find((d) => d.t === 'x2025').n === 'number');
check('no error on the page', errors.length === 0, errors.join());
await close(); srv.stop();
console.log(bad ? `\n${bad} FAILED` : '\nALL PASS');
