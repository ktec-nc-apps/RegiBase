<?php
/**
 * Merging a backup: records that differ only in their attachments are records of their own,
 * nothing comes in twice, and no copies of attachments are left over. And a backup of any size can be restored.
 *
 * Run: RB_TEST_DB_SOCKET=/path/s.sock php tests/merge_restore_test.php
 */
declare(strict_types=1);
require __DIR__ . '/dbworld.php';
require __DIR__ . '/filetree.php';

const FIELDS = [['label' => 'Name', 'key' => 'name', 'type' => 'text', 'is_title' => true], ['label' => 'Picture', 'key' => 'pic', 'type' => 'image']];

/** A world with one collection of these records: [name, own picture or not]. */
function receipts(array $records): array {
	$w = dbWorld();
	$w->tree = new FileTree();
	$c = (int)$w->call('POST', 'collections', ['name' => 'Receipts', 'fields' => FIELDS])[1]['id'];
	$ids = [];
	foreach ($records as [$name, $pic]) {
		$data = array_filter(['name' => $name, 'pic' => $pic ? $w->call('POST', 'images', ['collection_id' => $c, 'dataUrl' => PNG])[1]['id'] : '']);
		$ids[] = (int)$w->call('POST', "collections/$c/records", ['data' => $data])[1]['id'];
	}
	return [$w, $c, $ids];
}
function merge(DbWorld $w, string $zip): array {
	return $w->call('POST', 'restore', ['password' => 'pw', 'dataUrl' => $zip, 'mode' => 'merge'])[1];
}
/** What the records are: name, and whether its picture is a file of the user's. */
function shown(DbWorld $w, int $c): array {
	$files = array_values($w->tree->ls('alice'));
	$out = array_map(static fn ($r) => ($r['data']['name'] ?? '') . (isset($r['data']['pic']) ? (in_array((int)$r['data']['pic'], $files, true) ? '+picture' : '+GONE') : ''), $w->call('GET', "collections/$c/records")[1]);
	sort($out);
	return $out;
}
$leftOver = static fn (DbWorld $w): array => array_values(array_diff(
	array_values(array_filter($w->tree->ls('alice'), static fn ($p) => str_contains($p, '/_restored/') && !str_ends_with($p, '/'), ARRAY_FILTER_USE_KEY)),
	array_map(static fn ($r) => (int)(json_decode($r['data'], true)['pic'] ?? 0), $w->q('select data from oc_regibase_records'))));

attempt('photos without a name', function () use ($leftOver): void {
	[$w, $c, $ids] = receipts([['', true], ['', true], ['', true], ['Hotel', true], ['Taxi', false]]);
	$zip = $w->call('POST', 'backup', ['password' => 'pw'])[1];
	$all = shown($w, $c);
	check('merged into itself: nothing is added', merge($w, $zip)['records'] === 0 && shown($w, $c) === $all, json_encode(shown($w, $c)));
	check('and no copies are left over', $leftOver($w) === [], json_encode($w->tree->ls('alice')));
	$w->call('POST', 'records/delete', ['ids' => [$ids[1], $ids[2], $ids[3]]]);
	merge($w, $zip);
	check('the deleted ones come back, each with its picture', shown($w, $c) === $all, json_encode(shown($w, $c)));
	merge($w, $zip);
	check('a second time nothing is added', shown($w, $c) === $all, json_encode(shown($w, $c)));
	check('no copies are left over', $leftOver($w) === [], json_encode($w->tree->ls('alice')));
});

attempt('into an empty collection of the same name', function () use ($leftOver): void {
	[$w, $c, $ids] = receipts([['', true], ['', true], ['Hotel', true], ['Hotel', true], ['Taxi', false], ['Taxi', false]]);
	$zip = $w->call('POST', 'backup', ['password' => 'pw'])[1];
	$w->call('POST', 'records/delete', ['ids' => $ids]);
	merge($w, $zip);
	check('one of the same values and no attachment, the others all', shown($w, $c) === ['+picture', '+picture', 'Hotel+picture', 'Hotel+picture', 'Taxi'], json_encode(shown($w, $c)));
	check('no copies are left over', $leftOver($w) === [], json_encode($leftOver($w)));
});
attempt('a backup over 64 MB', function (): void {
	[$w, $c] = receipts([['Small', false]]);
	for ($i = 0; $i < 9; $i++) {
		$w->conn->insert('oc_regibase_records', ['collection_id' => $c, 'data' => json_encode(['name' => "Long $i" . str_repeat(' text', 1600000)]), 'reading' => '', 'created_at' => '', 'updated_at' => '', 'sort' => $i + 2]);
	}
	$zip = $w->call('POST', 'backup', ['password' => 'pw'])[1];
	$had = ini_get('memory_limit');
	ini_set('memory_limit', '2G');
	[$st, $res] = $w->call('POST', 'restore', ['password' => 'pw', 'dataUrl' => $zip, 'mode' => 'overwrite']);
	check('is restored where PHP has the memory for it', $st === 200 && $res['records'] === 10, $st . ' ' . json_encode($res));
	ini_set('memory_limit', '512M');
	check('and refused where it has not', $w->call('POST', 'restore', ['password' => 'pw', 'dataUrl' => $zip, 'mode' => 'overwrite'])[0] === 400);
	ini_set('memory_limit', $had);
});
finish();
