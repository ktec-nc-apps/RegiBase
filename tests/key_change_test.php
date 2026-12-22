<?php
/**
 * Setting, changing and removing the master key: after each of them every secret value, in the
 * records, their versions and the undo history, is under the key in use, and nothing saved from
 * another page meanwhile is lost or stored under the old key.
 */
require __DIR__ . '/dbworld.php';

$w = dbWorld();
const PAGE1 = 'browser-aaaaaaaa';
const PAGE2 = 'browser-bbbbbbbb';
const SCRIPT = '';
const FIELDS = [['key' => 't', 'label' => 'Name', 'is_title' => true], ['key' => 'p', 'label' => 'Password', 'type' => 'password', 'secret' => true]];

/** Every stored value that is not under $key (or, with null, is not plain): "table: value". */
function strays(DbWorld $w, ?string $key): array {
	$out = [];
	$o = $w->call('GET', 'secrets/owned')[1];
	foreach (['items', 'vers', 'hist'] as $k) {
		foreach ($o[$k] as $it) {
			foreach ($it['data'] as $v) {
				if ($key === null ? str_starts_with($v, 'rbenc1:') : unseal($key, $v) === null) {
					$out[] = $k . ' ' . ($it['id'] ?? $it['ref']);
				}
			}
		}
	}
	return $out;
}
$none = fn (array $l) => $l === [];

echo "== 1: the versions by session and the history after a key is set, changed, removed\n";
$cid = $w->call('POST', 'collections', ['name' => 'Logins', 'fields' => FIELDS], PAGE1)[1]['id'];
$rid = $w->call('POST', "collections/$cid/records", ['data' => ['t' => 'Bank', 'p' => 'Plain-0001']])[1]['id'];
$w->call('PUT', "records/$rid", ['data' => ['t' => 'Bank', 'p' => 'Plain-0002']], PAGE2);
$k1 = random_bytes(32);
[$st] = rekey($w->req('browser-cccccccc'), fn ($v) => seal($k1, $v), $s1 = keySettings($k1));
check('a master key is set', $st === 200, (string)$st);
check('no plain password is left in any table', $w->where('plain-000') === '', $w->where('plain-000'));
check('everything opens with the key', $none(strays($w, $k1)), implode(', ', strays($w, $k1)));
$k2 = random_bytes(32);
[$st] = rekey($w->req('browser-dddddddd'), fn ($v) => seal($k2, (string)unseal($k1, $v)), array_diff_key(keySettings($k2), ['enc_enabled' => 1]));
check('the master key is changed', $st === 200, (string)$st);
check('nothing is left under the old key', $none(strays($w, $k2)), implode(', ', strays($w, $k2)));
$last = max(array_map(fn ($x) => (int)$x['id'], $w->q('select id from oc_regibase_versions')));
[$st] = $w->call('POST', "collections/$cid/sessions/$last/restore", [], PAGE1);
$p = json_decode($w->q('select data from oc_regibase_records where id = ?', [$rid])[0]['data'] ?? '{}', true)['p'] ?? '';
check('a version put back after the change opens with the new key', $st === 200 && in_array(unseal($k2, $p), ['Plain-0001', 'Plain-0002'], true), $st . ' ' . substr($p, 0, 12));
[$st] = rekey($w->req('browser-eeeeeeee'), fn ($v) => (string)unseal($k2, $v), ['clear' => true]);
check('the master key is removed, and no ciphertext is left behind', $st === 200 && $none(strays($w, null)) && $w->where('rbenc1:') === '', $st . ' ' . $w->where('rbenc1:'));

echo "== 2: saved from another page while the key is being changed\n";
$w = dbWorld();
$cid = $w->call('POST', 'collections', ['name' => 'Logins', 'fields' => FIELDS], PAGE1)[1]['id'];
$rid = $w->call('POST', "collections/$cid/records", ['data' => ['t' => 'Bank', 'p' => 'one']])[1]['id'];
rekey($w, fn ($v) => seal($k1, $v), $s1);
$id1 = $w->call('GET', 'settings')[1]['enc_key_id'] ?? 'old';
$got = $w->call('GET', 'secrets/owned', [], PAGE1)[1];
$w->call('PUT', "records/$rid", ['data' => ['t' => 'Bank', 'p' => seal($k1, 'two')], '_key' => $id1], PAGE2);
[$st, $r] = rekey($w->req(PAGE1), fn ($v) => seal($k2, (string)unseal($k1, $v)), $s2 = keySettings($k2), $got);
$now = fn () => json_decode($w->q('select data from oc_regibase_records where id = ?', [$rid])[0]['data'], true)['p'];
check('a record changed meanwhile: the key change is refused, the new value is there', $st === 409 && unseal($k1, $now()) === 'two', $st . ' ' . var_export(unseal($k1, $now()) ?? unseal($k2, $now()), true));
$got = $w->call('GET', 'secrets/owned', [], PAGE1)[1];
$w->call('POST', "collections/$cid/records", ['data' => ['t' => 'New', 'p' => seal($k1, 'three')], '_key' => $id1], PAGE2);
[$st] = rekey($w->req(PAGE1), fn ($v) => seal($k2, (string)unseal($k1, $v)), $s2, $got);
check('a record added meanwhile: refused too', $st === 409, (string)$st);
[$st] = rekey($w->req(PAGE1), fn ($v) => seal($k2, (string)unseal($k1, $v)), $s2);
check('read again, it goes through, and everything is under the new key', $st === 200 && $none(strays($w, $k2)), $st . ' ' . implode(', ', strays($w, $k2)));
$count = (int)$w->q('select count(*) n from oc_regibase_records')[0]['n'];
$tries = [
	'a record changed by a page with the old key' => ['PUT', "records/$rid", ['data' => ['t' => 'Bank', 'p' => seal($k1, 'four')], '_key' => $id1]],
	'a record added by it' => ['POST', "collections/$cid/records", ['data' => ['t' => 'X', 'p' => seal($k1, 'five')], '_key' => $id1]],
	'a batch from it' => ['POST', "collections/$cid/records/bulk", ['updates' => [['id' => $rid, 'data' => ['t' => 'Bank', 'p' => seal($k1, 'six')]]], '_key' => $id1]],
	'a page left open since before keys had names' => ['PUT', "records/$rid", ['data' => ['t' => 'Bank', 'p' => seal($k1, 'seven')]]],
];
foreach ($tries as $what => [$verb, $path, $body]) {
	[$st, $r] = $w->call($verb, $path, $body, PAGE2);
	check($what . ' is told to reload; nothing is stored', $st === 409 && ($r['code'] ?? '') === 'key_changed' && unseal($k2, $now()) === 'two'
		&& (int)$w->q('select count(*) n from oc_regibase_records')[0]['n'] === $count, $st . ' ' . json_encode($r));
}
[$st] = $w->call('PUT', "records/$rid", ['data' => ['t' => 'Bank 2', 'p' => $now()], '_key' => $id1], PAGE2);
check('it can still save what is not secret', $st === 200 && unseal($k2, $now()) === 'two', (string)$st);
[$st] = $w->call('PUT', "records/$rid", ['data' => ['t' => 'Bank', 'p' => seal($k2, 'eight')]], SCRIPT);
check('a script that sends no key name works as before', $st === 200 && unseal($k2, $now()) === 'eight', (string)$st);
[$st] = $w->call('POST', 'secrets/rekey', ['items' => [], 'settings' => keySettings($k1)], SCRIPT);
check('a key change without the stamp of what it read is refused from anywhere', $st === 409, (string)$st);
$got = $w->call('GET', 'secrets/owned', [], PAGE1)[1];
[$st] = $w->call('POST', 'secrets/rekey', ['items' => [], 'settings' => keySettings($k1), 'stamp' => $got['stamp'] ?? null], PAGE1);
check('a key change that leaves a value out is refused', $st === 400 && unseal($k2, $now()) === 'eight', (string)$st);
[$st] = $w->call('PUT', 'settings', keySettings($k1), PAGE1);
check('the settings alone cannot put another key in place', $st === 409 && $w->q("select configvalue v from oc_preferences where configkey = 'enc_salt'")[0]['v'] === $s2['enc_salt'], (string)$st);

echo "== 1: a field made secret later\n";
$w = dbWorld();
rekey($w->req(PAGE1), fn ($v) => $v, $s1);
$open = [FIELDS[0], ['key' => 'p', 'label' => 'Pin']];
$cid = $w->call('POST', 'collections', ['name' => 'Cards', 'fields' => $open])[1]['id'];
$rid = $w->call('POST', "collections/$cid/records", ['data' => ['t' => 'Card', 'p' => 'Pin-7001']])[1]['id'];
$w->call('PUT', "records/$rid", ['data' => ['t' => 'Card', 'p' => 'Pin-7002']], PAGE2);
$w->call('PUT', "collections/$cid/fields", ['fields' => FIELDS], PAGE2);
$got = $w->call('GET', 'secrets/owned?collection=' . $cid)[1];
[$st] = rekey($w, fn ($v) => str_starts_with($v, 'rbenc1:') ? $v : seal($k1, $v), [], $got, ['collection' => $cid]);
check('the values it had are encrypted everywhere', $st === 200 && $w->where('pin-700') === '', $st . ' ' . $w->where('pin-700'));

echo "== 12: the reading beside a record\n";
$w = dbWorld();
$cid = $w->call('POST', 'collections', ['name' => 'Secrets', 'fields' => [['key' => 'p', 'label' => 'Password', 'secret' => true, 'is_title' => true], ['key' => 'n', 'label' => 'Note']]], PAGE1)[1]['id'];
$w->call('POST', "collections/$cid/records", ['data' => ['p' => 'TitleSecret', 'n' => 'my note']]);
// as an earlier version stored it
$w->conn->executeStatement("update oc_regibase_records set reading = 'titlesecret'");
rekey($w, fn ($v) => seal($k1, $v), $s1);
check('has no plain password after a key is set', $w->where('titlesecret') === '', $w->where('titlesecret'));

echo "== a collection's own key\n";
$w = dbWorld();
rekey($w->req(PAGE1), fn ($v) => $v, $s1);
$id1 = $w->call('GET', 'settings')[1]['enc_key_id'] ?? 'old';
$cid = $w->call('POST', 'collections', ['name' => 'Shared', 'fields' => FIELDS])[1]['id'];
$rid = $w->call('POST', "collections/$cid/records", ['data' => ['t' => 'Wifi', 'p' => seal($k1, 'wifi-1')], '_key' => $id1])[1]['id'];
$w->call('PUT', "records/$rid", ['data' => ['t' => 'Wifi', 'p' => seal($k1, 'wifi-2')], '_key' => $id1], PAGE2);
$dek = random_bytes(32);
$got = $w->call('GET', 'secrets/owned?collection=' . $cid, [], PAGE1)[1];
[$st] = rekey($w, fn ($v) => seal($dek, (string)unseal($k1, $v)), ['coll_wraps' => [$cid => seal($k1, base64_encode($dek))]], $got, ['collection' => $cid]);
check('is set, and versions and history follow', $st === 200 && $none(strays($w, $dek)), $st . ' ' . implode(', ', strays($w, $dek)));
[$st] = $w->call('PUT', "records/$rid", ['data' => ['t' => 'Wifi', 'p' => seal($k1, 'wifi-3')], '_key' => $id1], PAGE2);
check('a page that still uses the master key there is refused', $st === 409, (string)$st);
$cidKey = $w->call('GET', "collections/$cid")[1]['key_id'] ?? '';
[$st] = $w->call('PUT', "records/$rid", ['data' => ['t' => 'Wifi', 'p' => seal($dek, 'wifi-3')], '_key' => $cidKey], PAGE2);
check('one that uses the collection key saves', $st === 200 && $none(strays($w, $dek)), (string)$st);
$got = $w->call('GET', 'secrets/owned', [], PAGE1)[1];
$body = ['items' => [], 'vers' => [], 'hist' => [], 'stamp' => $got['stamp'] ?? null, 'settings' => $s2 + ['coll_wraps' => [$cid => seal($k2, base64_encode($dek))]]];
[$st] = $w->call('POST', 'secrets/rekey', $body, PAGE1);
check('the master key changes around it; the collection key keeps its name', $st === 200 && ($w->call('GET', "collections/$cid")[1]['key_id'] ?? '') === $cidKey && $none(strays($w, $dek)), (string)$st);

echo "== a database error in the middle of a key change\n";
foreach (['regibase_records', 'regibase_version_items', 'regibase_history', 'preferences', 'regibase_keys'] as $table) {
	$before = $w->dump() + ['p' => json_encode($w->q('select * from oc_preferences order by configkey'))];
	$got = $w->call('GET', 'secrets/owned', [], PAGE1)[1];
	$dek2 = random_bytes(32);
	$k3 = random_bytes(32);
	$w->failAfter($table === 'regibase_keys' ? 2 : 1, $table);
	[$st] = rekey($w, fn ($v) => (string)unseal($dek, $v), ['clear' => true, 'coll_wraps' => [$cid => null]], $got);
	$w->failAfter(0);
	check("$table fails: an error, and everything is as it was", $st >= 500 && $before == $w->dump() + ['p' => json_encode($w->q('select * from oc_preferences order by configkey'))], (string)$st);
}

echo "== two requests at the same moment\n";
$other = dbWorld(false);
$w->req(PAGE1);
$k3 = random_bytes(32);
$held = null;
// just before the key change writes its first row, another connection tries to save
$w->conn->pauseOn = 'preferences';
$got = $w->call('GET', 'secrets/owned', [], PAGE1)[1];
$w->conn->pause = function () use ($other, $rid, $dek, $cidKey, &$held, $w): void {
	$other->conn->executeStatement('set session innodb_lock_wait_timeout = 1');
	$held = $other->call('PUT', "records/$rid", ['data' => ['t' => 'Wifi', 'p' => seal($dek, 'wifi-9')], '_key' => $cidKey], PAGE2);
	$w->req(PAGE1);
};
$body = ['items' => [], 'vers' => [], 'hist' => [], 'stamp' => $got['stamp'] ?? null, 'settings' => keySettings($k3) + ['coll_wraps' => [$cid => seal($k3, base64_encode($dek))]]];
[$st] = $w->call('POST', 'secrets/rekey', $body, PAGE1);
check('a save waits for the key change to end (here: until it gives up)', $st === 200 && $held !== null && $held[0] >= 500, $st . ' ' . json_encode($held));

echo "== a shared collection deleted, the master key removed, the collection brought back\n";
$own = random_bytes(32);
$got = $w->call('GET', 'secrets/owned', [], PAGE1)[1];
$open = fn ($v) => unseal($k3, $v) ?? unseal($dek, $v);
$cid = (int)$w->call('POST', 'collections', ['name' => 'House', 'fields' => [['key' => 't', 'label' => 'T', 'is_title' => true], ['key' => 'p', 'label' => 'P', 'secret' => true]]], PAGE1)[1]['id'];
$w->conn->executeStatement('update oc_regibase_collections set key_wrap = ? where id = ?', [seal($k3, base64_encode($own)), $cid]);
$w->call('POST', "collections/$cid/records", ['data' => ['t' => 'Door', 'p' => seal($own, 'door-1')], '_key' => $w->call('GET', "collections/$cid", [], PAGE1)[1]['key_id'] ?? ''], PAGE1);
$w->conn->executeStatement("insert into oc_regibase_shares (collection_id, owner_uid, recipient_uid, recipient_type, perm, pw_hash, auth_salt, enc_key, enc_salt, created_at) values (?, 'alice', 'bob', 'user', 'edit', 'x', 'x', ?, 'c2FsdHNhbHQ=', '2026-01-01T00:00:00Z')", [$cid, seal(random_bytes(32), base64_encode($own))]);
$w->call('DELETE', "collections/$cid", [], PAGE1);
$got = $w->call('GET', 'secrets/owned', [], PAGE1)[1];
$none = array_map(fn () => null, (array)$got['wraps']);
[$st, $a] = rekey($w, fn ($v) => (string)($open($v) ?? unseal($own, $v) ?? $v), ['clear' => true, 'coll_wraps' => $none], $got);
check('(the key is removed)', $st === 200, json_encode($a));
$w->call('POST', 'history/undo', [], PAGE1);
$c = $w->q("select id, key_wrap from oc_regibase_collections where name = 'House'")[0] ?? [];
$sh = $w->q('select enc_key from oc_regibase_shares where collection_id = ?', [$c['id'] ?? 0]);
check('it comes back readable, and its share without a key nobody else has', ($c['key_wrap'] ?? null) === null && count($sh) === 1 && $sh[0]['enc_key'] === null
	&& (json_decode($w->q('select data from oc_regibase_records where collection_id = ?', [$c['id'] ?? 0])[0]['data'] ?? '{}', true)['p'] ?? '') === 'door-1', json_encode([$c, $sh]));

finish();
