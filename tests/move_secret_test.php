<?php
/**
 * Secret values and whole records on the way from one collection to another: moved, copied,
 * duplicated, exported and imported, or brought back by a version.
 */
require __DIR__ . '/dbworld.php';

$w = dbWorld();
$k = random_bytes(32);
$k2 = random_bytes(32);
rekey($w, fn ($v) => $v, keySettings($k));
$id = $w->call('GET', 'settings')[1]['enc_key_id'] ?? '';
$login = [['key' => 't', 'label' => 'Name', 'is_title' => true], ['key' => 'p', 'label' => 'Password', 'type' => 'password', 'secret' => true], ['key' => 'n', 'label' => 'Note'], ['key' => 'q', 'label' => 'Pin', 'secret' => true]];
$plain = [['key' => 't', 'label' => 'Name', 'is_title' => true], ['key' => 'memo', 'label' => 'Memo', 'type' => 'textarea']];
$coll = fn (string $name, array $fields, array $more = []) => (int)$w->call('POST', 'collections', ['name' => $name, 'fields' => $fields] + $more)[1]['id'];
$add = fn (int $cid, array $d) => (int)$w->call('POST', "collections/$cid/records", ['data' => $d, '_key' => $id])[1]['id'];
$rows = fn (int $cid) => array_map(fn ($r) => json_decode($r['data'], true), $w->q('select data from oc_regibase_records where collection_id = ? order by id', [$cid]));

echo "== 5: secret values without a field to go to\n";
$a = $coll('Logins', $login);
$b = $coll('Notes', $plain);
$r = $add($a, ['t' => 'Bank', 'p' => seal($k, 'pw-1'), 'n' => 'hello', 'q' => seal($k, '1234')]);
$go = ['sourceCollectionId' => $a, 'targetCollectionId' => $b, 'recordIds' => [$r], 'mapping' => ['t' => 't'], 'appendUnmappedTo' => 'memo'];
[$st, $res] = $w->call('POST', 'transfer', $go + ['mode' => 'copy']);
$c = $rows($b)[0] ?? [];
check('are not written into a memo when it is copied, and the answer counts them', $st < 300 && ($c['memo'] ?? '') === 'Note: hello' && ($res['secrets_left'] ?? 0) === 2, $st . ' ' . json_encode([$c, $res]));
[$st, $res] = $w->call('POST', 'transfer', $go + ['mode' => 'move']);
check('a move that would lose them is asked about first', $st === 409 && ($res['code'] ?? '') === 'secrets_left' && ($res['values'] ?? 0) === 2 && count($rows($a)) === 1 && count($rows($b)) === 1, $st . ' ' . json_encode($res));
[$st] = $w->call('POST', 'transfer', $go + ['mode' => 'move', 'dropSecrets' => true]);
check('and done once agreed', $st < 300 && count($rows($a)) === 0 && !str_contains(json_encode($rows($b)), 'rbenc1:'), (string)$st);
$r = $add($a, ['t' => 'Bank', 'p' => seal($k, 'pw-1'), 'n' => 'hello', 'q' => seal($k, '1234')]);
$d = $coll('One secret', [['key' => 't', 'label' => 'Name', 'is_title' => true], ['key' => 's', 'label' => 'Secret', 'secret' => true], ['key' => 'o', 'label' => 'Open']]);
[$st, $res] = $w->call('POST', 'transfer', ['sourceCollectionId' => $a, 'targetCollectionId' => $d, 'recordIds' => [$r], 'mode' => 'copy', 'mapping' => ['t' => 't', 'p' => 's', 'q' => 's']]);
$s = $rows($d)[0]['s'] ?? '';
check('two of them into one field: one arrives and opens, the other is counted', unseal($k, $s) === 'pw-1' && ($res['secrets_left'] ?? 0) === 1, json_encode($res) . ' ' . strlen($s));
[$st, $res] = $w->call('POST', 'transfer', ['sourceCollectionId' => $a, 'targetCollectionId' => $d, 'recordIds' => [$r], 'mode' => 'copy', 'mapping' => ['t' => 't', 'p' => 'o']]);
check('nor into a field that is not secret', !isset($rows($d)[1]['o']), json_encode($rows($d)[1] ?? null));

echo "== 6: a secret collection duplicated\n";
$s = $coll('Closed', $login, ['secret' => true, 'secret_pin' => '123456']);
$w->conn->executeStatement("update oc_regibase_collections set map_provider = 'osm' where id = ?", [$s]);
[$st, $res] = $w->call('POST', "collections/$s/duplicate", ['name' => 'Closed copy', 'with_records' => true]);
$row = $w->q('select secret, secret_hash, map_provider from oc_regibase_collections order by id desc limit 1')[0];
check('the copy is secret too, with the same 6-digit key and map', (int)$row['secret'] === 1 && password_verify('123456', (string)$row['secret_hash']) && $row['map_provider'] === 'osm', $st . ' ' . json_encode($row));
$w->sess = [];
$names = json_encode($w->call('GET', 'collections', [], 'browser-dddddddd')[1]);
check('and is not listed until it is opened', !str_contains($names, 'Closed copy'), '');

echo "== 7: a version put back after its record was moved on\n";
$w->req('browser-aaaaaaaa');
$x = $coll('X', $login);
$y = $coll('Y', $login);
$r1 = $add($x, ['t' => 'edited', 'n' => '1']);
$r2 = $add($x, ['t' => 'untouched', 'n' => '1', 'p' => seal($k, 'v1')]);
$w->call('PUT', "records/$r2", ['data' => ['t' => 'untouched', 'n' => '1', 'p' => seal($k, 'v2')], '_key' => $id]);
$w->call('POST', 'transfer', ['sourceCollectionId' => $x, 'targetCollectionId' => $y, 'recordIds' => [$r1, $r2], 'mode' => 'move', 'mapping' => ['t' => 't', 'n' => 'n', 'p' => 'p']], 'browser-bbbbbbbb');
$there = array_column($w->q('select id, data from oc_regibase_records where collection_id = ?', [$y]), 'id', 'data');
$moved = 0;
foreach ($there as $data => $rid) {
	$moved = str_contains($data, 'edited') ? (int)$rid : $moved;
}
$w->call('PUT', "records/$moved", ['data' => ['t' => 'edited', 'n' => 'work done in Y']], 'browser-cccccccc');
$vid = (int)$w->q('select max(id) i from oc_regibase_versions where collection_id = ?', [$x])[0]['i'];
$w->failAfter(2, 'regibase_records');
[$st] = $w->call('POST', "collections/$x/sessions/$vid/restore");
$w->failAfter(0);
check('a database error: nothing is half done', $st >= 500 && count($rows($x)) === 0 && count($rows($y)) === 2, $st . ' ' . count($rows($x)) . ' ' . count($rows($y)));
[$st, $res] = $w->call('POST', "collections/$x/sessions/$vid/restore");
check('X has its records again', $st === 200 && count($rows($x)) === 2, $st . ' ' . count($rows($x)));
check('the one edited in Y is kept there, the other is not doubled, and the answer says so', count($rows($y)) === 1 && ($rows($y)[0]['n'] ?? '') === 'work done in Y' && ($res['kept'] ?? 0) === 1, json_encode([$rows($y), $res['kept'] ?? null]));
check('no version is left of a record that is gone', (int)$w->q('select count(*) n from oc_regibase_rec_vers v left join oc_regibase_records r on r.id = v.record_id where r.id is null')[0]['n'] === 0);

echo "== 16: exported as JSON and imported again\n";
$full = [['key' => 't', 'label' => 'Name', 'is_title' => true, 'required' => true], ['key' => '2024', 'label' => '2024', 'type' => 'select', 'options' => ['yes', 'no'], 'list_show' => false], ['key' => 'p', 'label' => 'Password', 'type' => 'password', 'secret' => true]];
$e = $coll('Export', $full);
$add($e, ['t' => 'one', '2024' => 'yes', 'p' => seal($k, 'exported')]);
$json = $w->call('GET', "collections/$e/export?format=json")[1];
$import = function (string $text) use ($w): array {
	$cols = $w->call('POST', 'import/analyze', ['csv' => $text])[1]['columns'] ?? [];
	return $w->call('POST', 'import/commit', ['csv' => $text, 'collection' => ['name' => 'Back'], 'columns' => $cols]);
};
[$st, $res] = $import($json);
$f = array_column($w->call('GET', 'collections/' . ($res['collectionId'] ?? 0))[1]['fields'] ?? [], null, 'key');
check('the choices, "required" and what the list shows come back', ($f['2024']['options'] ?? null) === ['yes', 'no'] && ($f['t']['required'] ?? false) === true && ($f['2024']['list_show'] ?? true) === false, $st . ' ' . json_encode($f));
check('and the password opens', unseal($k, $rows($res['collectionId'] ?? 0)[0]['p'] ?? '') === 'exported');
[$st, $res] = $import('[{"2024":"a","2025":"b"}]');
check('4: names that are only digits can be imported', $st === 200 && ($rows($res['collectionId'] ?? 0)[0]['2024'] ?? '') === 'a' || in_array('a', $rows($res['collectionId'] ?? 0)[0] ?? [], true), $st . ' ' . json_encode($res));
$dek = random_bytes(32);
$got = $w->call('GET', "secrets/owned?collection=$e")[1];
rekey($w, fn ($v) => seal($dek, (string)unseal($k, $v)), ['coll_wraps' => [$e => seal($k, base64_encode($dek))]], $got, ['collection' => $e]);
$own = $w->call('GET', "collections/$e/export?format=json")[1];
[$st, $res] = $import($own);
$wrap = $w->q('select key_wrap from oc_regibase_collections where id = ?', [$res['collectionId'] ?? 0])[0]['key_wrap'] ?? '';
check('one with a key of its own brings that key', unseal((string)base64_decode((string)unseal($k, (string)$wrap)), $rows($res['collectionId'] ?? 0)[0]['p'] ?? '') === 'exported', (string)$st);
$n = (int)$w->q('select count(*) n from oc_regibase_collections')[0]['n'];
$got = $w->call('GET', 'secrets/owned')[1];
$wraps = array_map(fn ($x) => seal($k2, (string)unseal($k, $x)), $got['wraps']);
$tf = fn ($v) => unseal($k, $v) !== null ? seal($k2, unseal($k, $v)) : $v;
[$st] = rekey($w, $tf, ['coll_wraps' => $wraps] + keySettings($k2), $got);
check('(the master key is changed)', $st === 200, (string)$st);
check('after that the old files are refused instead of coming in unreadable', $import($json)[0] === 400 && $import($own)[0] === 400 && (int)$w->q('select count(*) n from oc_regibase_collections')[0]['n'] === $n);

finish();
