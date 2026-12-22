<?php
/**
 * The table of key names (0.26.2) added to a database of 0.26.1: nothing that was there changes,
 * running it again does nothing, and what was encrypted before opens and can be saved as before.
 */
require __DIR__ . '/dbworld.php';

$w = dbWorld();
$fresh = $w->q('show tables');
check('an empty database gets the table', count($w->q("show tables like 'oc_regibase_keys'")) === 1);
$w->migrate();
check('running every migration again changes nothing', $w->q('show tables') === $fresh);

// a database as 0.26.1 left it
$w->conn->executeStatement('drop table oc_regibase_keys');
$k = random_bytes(32);
$dek = random_bytes(32);
$s = keySettings($k);
foreach (['enc_enabled' => '1', 'enc_salt' => $s['enc_salt'], 'enc_verifier' => $s['enc_verifier']] as $n => $v) {   // no enc_kdf_iter: older still
	$w->conn->executeStatement("insert into oc_preferences values ('alice', 'regibase', ?, ?)", [$n, $v]);
}
$own = seal($k, base64_encode($dek));
foreach ([[1, 'Plain', null], [2, 'Shared', $own]] as [$id, $name, $wrap]) {
	$w->conn->executeStatement("insert into oc_regibase_collections (id, user_id, name, icon, color, view, record_sort, files_folder, key_wrap, sort, created_at, updated_at) values (?, 'alice', ?, '', '', 'table', 'created_desc', 'RegiBase', ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')", [$id, $name, $wrap, $id]);
	foreach ([['t', 0, 1], ['p', 1, 0]] as $i => [$key, $sec, $title]) {
		$w->conn->executeStatement("insert into oc_regibase_fields (collection_id, field_key, label, type, secret, is_title, sort) values (?, ?, ?, 'text', ?, ?, ?)", [$id, $key, $key, $sec, $title, $i]);
	}
	$key = $wrap === null ? $k : $dek;
	$w->conn->executeStatement("insert into oc_regibase_records (id, collection_id, data, reading, sort, created_at, updated_at) values (?, ?, ?, 'old', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')", [$id, $id, json_encode(['t' => 'Old', 'p' => seal($key, 'now-' . $id)])]);
	$w->conn->executeStatement("insert into oc_regibase_history (user_id, collection_id, op, summary, undo_data, created_at) values ('alice', ?, 'record.update', 'Edited: Old', ?, '2026-01-01T00:00:00Z')", [$id, json_encode(['kind' => 'set_data', 'id' => $id, 'data' => ['t' => 'Old', 'p' => seal($key, 'before-' . $id)]])]);
}
$all = function () use ($w): array {
	$out = [];
	foreach ($w->q("show tables where `Tables_in_{$w->name}` <> 'oc_regibase_keys'") as $t) {
		$t = reset($t);
		$out[$t] = [$w->q("show create table `$t`"), $w->q("select * from `$t`")];
	}
	return $out;
};
$before = $all();
$w->migrate(RB_LIB);
$w->migrate(RB_LIB);
check('a database of 0.26.1 gets the table, and no other table or row changes', $all() == $before && count($w->q("show tables like 'oc_regibase_keys'")) === 1);

$set = $w->call('GET', 'settings')[1];
$c1 = $w->call('GET', 'collections/1')[1];
$c2 = $w->call('GET', 'collections/2')[1];
check('the keys in use have names', ($set['enc_key_id'] ?? '') !== '' && ($c1['key_id'] ?? '') === $set['enc_key_id'] && ($c2['key_id'] ?? '') !== '' && $c2['key_id'] !== $c1['key_id'], json_encode([$set['enc_key_id'] ?? null, $c1['key_id'] ?? null, $c2['key_id'] ?? null]));
$p = fn (int $id) => json_decode($w->q('select data from oc_regibase_records where id = ?', [$id])[0]['data'], true)['p'];
[$a] = $w->call('PUT', 'records/1', ['data' => ['t' => 'Old', 'p' => seal($k, 'new-1')], '_key' => $c1['key_id'] ?? '']);
[$b] = $w->call('PUT', 'records/2', ['data' => ['t' => 'Old', 'p' => seal($dek, 'new-2')], '_key' => $c2['key_id'] ?? '']);
check('and saving works under both', $a === 200 && $b === 200 && unseal($k, $p(1)) === 'new-1' && unseal($dek, $p(2)) === 'new-2', "$a $b");
[$a] = $w->call('PUT', 'records/1', ['data' => ['t' => 'Old', 'p' => seal($k, 'open-tab')]]);
check('a page left open over the update still saves, as long as the key is the same', $a === 200 && unseal($k, $p(1)) === 'open-tab', (string)$a);
foreach ([1 => [$k, 'before-1'], 2 => [$dek, 'before-2']] as $id => [$key, $want]) {
	for ($i = 0; $i < 3; $i++) {
		$w->call('POST', 'history/undo', ['collection' => $id]);
	}
	check("an undo entry from before goes back to its value ($id)", unseal($key, $p($id)) === $want, (string)unseal($key, $p($id)));
}
finish();
