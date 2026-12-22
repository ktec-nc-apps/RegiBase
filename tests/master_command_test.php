<?php
/** occ regibase:master: the same changes from the command line, and "check", which only counts. */
require __DIR__ . '/dbworld.php';
use OCA\RegiBase\Command\MasterKey;
use OCA\RegiBase\Service\Kdf;
use Symfony\Component\Console\Application as Console;
use Symfony\Component\Console\Tester\CommandTester;

$w = dbWorld();
$occ = function (string $action, array $opt = []) use ($w): array {
	$w->req('');
	$app = new Console();
	$app->add($cmd = $w->make(MasterKey::class));
	$t = new CommandTester($cmd);
	try {
		$t->execute(['action' => $action, '--user' => 'alice', '--yes' => true] + $opt);
		return [$t->getStatusCode(), $t->getDisplay()];
	} catch (\Throwable $e) {
		return [1, $e->getMessage()];
	}
};
$set = fn (string $k) => $w->q("select configvalue v from oc_preferences where configkey = ?", [$k])[0]['v'] ?? '';
$key = fn (string $pw) => Kdf::derive($pw, $set('enc_salt'), (int)$set('enc_kdf_iter'));
$fields = [['key' => 'p', 'label' => 'Password', 'secret' => true, 'is_title' => true], ['key' => 'n', 'label' => 'Note']];
$cid = (int)$w->call('POST', 'collections', ['name' => 'L', 'fields' => $fields], 'browser-aaaaaaaa')[1]['id'];
$rid = (int)$w->call('POST', "collections/$cid/records", ['data' => ['p' => 'Occ-0001', 'n' => 'x']])[1]['id'];
$w->call('PUT', "records/$rid", ['data' => ['p' => 'Occ-0002', 'n' => 'x']], 'browser-bbbbbbbb');
$w->conn->executeStatement("update oc_regibase_records set reading = 'occ-0002'");
$stored = fn () => json_decode($w->q('select data from oc_regibase_records where id = ?', [$rid])[0]['data'], true)['p'];

[$st, $out] = $occ('set', ['--new-password' => 'first password']);
check('set: every value and the reading are done', $st === 0 && $w->where('occ-000') === '' && unseal($key('first password'), $stored()) === 'Occ-0002', $out . $w->where('occ-000'));
$w->failAfter(1, 'regibase_history');
[$st, $out] = $occ('change', ['--password' => 'first password', '--new-password' => 'second password']);
$w->failAfter(0);
check('change with a database error: the first password still opens everything', $st !== 0 && unseal($key('first password'), $stored()) === 'Occ-0002', $out);
$idBefore = $w->call('GET', 'settings', [], 'browser-aaaaaaaa')[1]['enc_key_id'] ?? '';
$oldKey = $key('first password');
[$st, $out] = $occ('change', ['--password' => 'first password', '--new-password' => 'second password']);
$o = $w->call('GET', 'secrets/owned', [], 'browser-aaaaaaaa')[1];
$bad = 0;
foreach (array_merge($o['items'], $o['vers'], $o['hist']) as $it) {
	foreach ($it['data'] as $v) {
		$bad += unseal($key('second password'), $v) === null ? 1 : 0;
	}
}
check('change: everything opens with the second', $st === 0 && $bad === 0 && count($o['hist']) > 0, $out . " $bad");
[$st] = $w->call('PUT', "records/$rid", ['data' => ['p' => seal($oldKey, 'lost'), 'n' => 'x'], '_key' => $idBefore], 'browser-aaaaaaaa');
check('a page still open with the first key is refused', $st === 409, (string)$st);

[$st, $out] = $occ('check', ['--password' => 'second password']);
check('check: nothing found', $st === 0 && str_contains($out, 'Nothing found'), $out);
// what an earlier version could leave behind
$w->conn->executeStatement('update oc_regibase_records set data = ?, reading = ? where id = ?', [json_encode(['p' => seal($oldKey, 'x'), 'n' => 'y']), 'left-over-reading', $rid]);
$h = $w->q("select id, undo_data from oc_regibase_history where op = 'record.update' order by id limit 1")[0];
$p = OCA\RegiBase\Service\HistoryService::unpack($h['undo_data']);
$p['data']['p'] = 'Left-Plain';
$w->conn->executeStatement('update oc_regibase_history set undo_data = ? where id = ?', [OCA\RegiBase\Service\HistoryService::pack($p), $h['id']]);
$w->conn->executeStatement("insert into oc_regibase_records (collection_id, data, reading, sort, created_at, updated_at) values (99999, '{}', '', 1, '', '')");
$before = $w->dump();
[$st, $out] = $occ('check', ['--password' => 'second password']);
$line = fn (string $n) => preg_match('/^  ' . $n . '\s+plain text: (\d+)\D+(\d+)\D+(\d+)/m', $out, $m) ? array_map('intval', array_slice($m, 1)) : [];
check('check: counts a value under an old key, a plain one, a plain reading, a stray row', $line('records') === [0, 1, 1] && ($line('undo history')[0] ?? 0) === 1 && preg_match('/^  records\s+1$/m', $out) === 1, $out);
check('shows no value and changes nothing', !preg_match('/left-|rbenc1:/i', $out) && $before == $w->dump(), $out);
[$st, $out] = $occ('change', ['--password' => 'second password', '--new-password' => 'third password']);
check('change: a record value that does not open stops it, nothing is written', $st !== 0 && $before == $w->dump(), $out);

$w->conn->executeStatement('update oc_regibase_records set data = ? where id = ?', [json_encode(['p' => seal($key('second password'), 'again'), 'n' => 'y']), $rid]);
[$st, $out] = $occ('remove', ['--password' => 'second password']);
check('remove: back to plain text, encryption off', $st === 0 && $stored() === 'again' && $set('enc_enabled') === '' && $w->where('rbenc1:') === '', $out . $w->where('rbenc1:'));

finish();
