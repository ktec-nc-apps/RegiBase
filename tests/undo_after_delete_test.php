<?php
/**
 * Regression test: a deleted (or moved) record that undo brings back is the same record again,
 * so the older changes to it can still be undone, and a version by session does not bring it
 * back a second time. It used to come back under a new id: the next undo said "undone" and
 * changed nothing.
 *
 * Run: RB_TEST_DB_SOCKET=/path/s.sock php tests/undo_after_delete_test.php
 */
declare(strict_types=1);
require __DIR__ . '/dbworld.php';

const NAME = [['label' => 'Name', 'key' => 'name', 'type' => 'text', 'is_title' => true]];

function coll(DbWorld $w, string $name, array $fields = NAME): int {
	return (int)$w->call('POST', 'collections', ['name' => $name, 'fields' => $fields])[1]['id'];
}
function add(DbWorld $w, int $c, array $d): int {
	return (int)$w->call('POST', "collections/$c/records", ['data' => $d])[1]['id'];
}
function names(DbWorld $w, int $c): string {
	return implode(',', array_map(fn ($r) => $r['data']['name'] ?? '', $w->call('GET', "collections/$c/records", ['sort' => 'created_asc'])[1]));
}
function undo(DbWorld $w, int $c): array {
	return $w->call('POST', 'history/undo', ['collection' => $c])[1];
}

attempt('edit, edit, delete: undone one by one', function (): void {
	$w = dbWorld();
	$c = coll($w, 'A');
	$r = add($w, $c, ['name' => 'one']);
	$w->call('PUT', "records/$r", ['data' => ['name' => 'two']]);
	$w->call('PUT', "records/$r", ['data' => ['name' => 'three']]);
	$w->call('DELETE', "records/$r");
	$got = [];
	for ($i = 0; $i < 4; $i++) {
		undo($w, $c);
		$got[] = names($w, $c);
	}
	check('the record is what it was at every step', $got === ['three', 'two', 'one', ''], json_encode($got));
});

attempt('several records deleted at once, one of them edited and the order changed before', function (): void {
	$w = dbWorld();
	$c = coll($w, 'A');
	$a = add($w, $c, ['name' => 'a']);
	$b = add($w, $c, ['name' => 'b']);
	$order = fn () => array_column($w->q('select id from oc_regibase_records where collection_id = ? order by sort, id', [$c]), 'id');
	$was = $order();
	$w->call('PUT', "records/$b", ['data' => ['name' => 'b2']]);
	$w->call('PUT', "collections/$c/record-order", ['ids' => array_reverse($was)]);
	check('the order was changed', $order() !== $was);
	$w->call('POST', 'records/delete', ['ids' => [$a, $b]]);
	undo($w, $c);
	check('both are back, in the new order', $order() === array_reverse($was), json_encode($order()));
	undo($w, $c);
	check('the order before it', $order() === $was, json_encode($order()));
	undo($w, $c);
	check('the edit undone too', names($w, $c) === 'a,b', names($w, $c));
});

attempt('put back to a point before the deletion', function (): void {
	$w = dbWorld();
	$c = coll($w, 'A');
	$r = add($w, $c, ['name' => 'one']);
	$w->call('PUT', "records/$r", ['data' => ['name' => 'two']]);
	$edit = (int)$w->q('select max(id) m from oc_regibase_history')[0]['m'];
	$w->call('DELETE', "records/$r");
	$res = $w->call('POST', 'history/undo', ['collection' => $c, 'downTo' => $edit])[1];
	check('it is what it was before the edit', names($w, $c) === 'one' && $res['undone'] === 2, names($w, $c) . ' ' . json_encode($res));
});

attempt('edited, then moved', function (): void {
	$w = dbWorld();
	$c = coll($w, 'A');
	$t = coll($w, 'B');
	$r = add($w, $c, ['name' => 'one']);
	$w->call('PUT', "records/$r", ['data' => ['name' => 'two']]);
	$w->call('POST', 'transfer', ['sourceCollectionId' => $c, 'targetCollectionId' => $t, 'mode' => 'move', 'recordIds' => [$r], 'mapping' => ['name' => 'name']]);
	check('moved', names($w, $c) === '' && names($w, $t) === 'two');
	undo($w, $c);
	check('the move undone', names($w, $c) === 'two' && names($w, $t) === '');
	undo($w, $c);
	check('the edit undone', names($w, $c) === 'one', names($w, $c));
});

attempt('deleted in one session, undone in the next, then the first session put back', function (): void {
	$w = dbWorld();
	$c = coll($w, 'A');
	$r = add($w, $c, ['name' => 'one']);
	$w->call('DELETE', "records/$r", [], 'browser-bbbbbbbb');
	$w->req('browser-cccccccc');
	undo($w, $c);
	check('it is back', names($w, $c) === 'one');
	$v = $w->call('GET', "collections/$c/sessions")[1]['versions'];
	$w->call('POST', "collections/$c/sessions/" . end($v)['id'] . '/restore');
	check('one record, not two', names($w, $c) === 'one', names($w, $c));
});

attempt('deleted and undone in one session: the version says it is there', function (): void {
	$w = dbWorld();
	$c = coll($w, 'A');
	$r = add($w, $c, ['name' => 'one']);
	$w->call('DELETE', "records/$r");
	undo($w, $c);
	$v = $w->call('GET', "collections/$c/sessions")[1]['versions'][0];
	check('nothing deleted', $v['deleted'] === 0, json_encode($v));
});

attempt('a deletion recorded without the id still comes back', function (): void {
	$w = dbWorld();
	$c = coll($w, 'A');
	$r = add($w, $c, ['name' => 'one']);
	$w->call('DELETE', "records/$r");
	$h = $w->q('select id, undo_data from oc_regibase_history order by id desc limit 1')[0];
	$p = OCA\RegiBase\Service\HistoryService::unpack((string)$h['undo_data']);
	unset($p['record']['id']);
	$w->conn->executeStatement('update oc_regibase_history set undo_data = ? where id = ?', [json_encode($p), $h['id']]);
	undo($w, $c);
	check('it is back', names($w, $c) === 'one', names($w, $c));
});

finish();
