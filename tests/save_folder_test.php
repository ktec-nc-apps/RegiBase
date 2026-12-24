<?php
/**
 * Regression test: attachments of one collection are not taken away by what is done to another
 * one whose save folder is the same folder, or the folder around it.
 *
 * Run: RB_TEST_DB_SOCKET=/path/s.sock php tests/save_folder_test.php
 */
declare(strict_types=1);
require __DIR__ . '/dbworld.php';
require __DIR__ . '/filetree.php';

const FIELDS = [['label' => 'Name', 'key' => 'name', 'type' => 'text', 'is_title' => true], ['label' => 'Picture', 'key' => 'pic', 'type' => 'image']];

function files(): DbWorld {
	$w = dbWorld();
	$w->tree = new FileTree();
	return $w;
}
function coll(DbWorld $w, string $name): int {
	return (int)$w->call('POST', 'collections', ['name' => $name, 'fields' => FIELDS, 'folder_choice' => 'share'])[1]['id'];
}
/** @return array{0: int, 1: int} the record and its picture */
function add(DbWorld $w, int $c, string $name): array {
	$id = $w->call('POST', 'images', ['collection_id' => $c, 'dataUrl' => PNG])[1]['id'];
	return [(int)$w->call('POST', "collections/$c/records", ['data' => ['name' => $name, 'pic' => $id]])[1]['id'], (int)$id];
}
/** The folder picture $id is in; '' when it is in the trash. */
function at(DbWorld $w, int $id): string {
	$p = array_search($id, $w->tree->ls('alice'), true);
	return $p === false ? '' : dirname($p);
}

foreach (['a folder inside it' => ['Clients', 'Clients/2026'], 'the same folder under another name' => ['Memo.', 'Memo']] as $what => [$one, $other]) {
	attempt($what, function () use ($what, $one, $other): void {
		$w = files();
		[$a, $b] = [coll($w, $one), coll($w, $other)];
		add($w, $a, 'a');
		[, $pic] = add($w, $b, 'b');
		$w->call('DELETE', "collections/$a?delete_folder=1");
		check("$what: deleting $one with its folder leaves the files of $other", at($w, $pic) !== '');
	});
}

attempt('a folder nobody else uses still goes', function (): void {
	$w = files();
	[$a, $b] = [coll($w, 'Clients'), coll($w, 'Clients 2026')];
	[, $pa] = add($w, $a, 'a');
	[, $pb] = add($w, $b, 'b');
	check('not said to be shared', $w->call('GET', "collections/$a")[1]['folder_shared'] === false);
	$w->call('DELETE', "collections/$a?delete_folder=1");
	check('its files are in the trash, the others are not', at($w, $pa) === '' && at($w, $pb) === 'RegiBase/Clients 2026');
});

attempt('another save folder for one of them', function (): void {
	$w = files();
	[$a, $b] = [coll($w, 'Clients'), coll($w, 'Clients/2026')];
	[, $pa] = add($w, $a, 'a');
	[, $pb] = add($w, $b, 'b');
	$w->call('PATCH', "collections/$a", ['files_folder' => 'RegiBase/Customers']);
	check('its own files go along', at($w, $pa) === 'RegiBase/Customers', at($w, $pa));
	check('the files of the other one stay', at($w, $pb) === 'RegiBase/Clients/2026', at($w, $pb));
	$w->call('PATCH', "collections/$b", ['name' => '2026', 'files_folder' => 'RegiBase/2026']);
	check('alone in its folder: the folder is moved', at($w, $pb) === 'RegiBase/2026', at($w, $pb));
});

attempt('one of two collections with the same folder is renamed, folder and all', function (): void {
	$w = files();
	[$a, $b] = [coll($w, 'Memo'), coll($w, 'Memo')];
	[, $pa] = add($w, $a, 'a');
	[, $pb] = add($w, $b, 'b');
	$w->call('PATCH', "collections/$a", ['name' => 'Notes', 'rename_folder' => true]);
	check('its own files go along', at($w, $pa) === 'RegiBase/Notes', at($w, $pa));
	check('the files of the other one stay', at($w, $pb) === 'RegiBase/Memo', at($w, $pb));
});

attempt('held pictures', function (): void {
	$w = files();
	[$a, $b] = [coll($w, 'Memo'), coll($w, 'Memo')];
	[$ra, $pa] = add($w, $a, 'a');
	[$rb, $pb] = add($w, $b, 'b');
	// through a script (no session of the page, so no version by session keeps them)
	$w->call('DELETE', "records/$ra", [], '');
	$w->call('DELETE', "records/$rb", [], '');
	$w->call('DELETE', "history?collection=$a");
	check('clearing the snapshots of one lets its own go', at($w, $pa) === '');
	check('and not what the other can still bring back', at($w, $pb) !== '');
	$w->call('POST', 'history/undo', ['collection' => $b]);
	check('undone there: the picture is back in its place', at($w, $pb) === 'RegiBase/Memo', at($w, $pb));
	$w->call('DELETE', "records/$rb", [], '');
	$w->call('DELETE', "history?collection=$b");
	check('cleared there as well: it goes', at($w, $pb) === '');
});

attempt('a settings change refused for its secret key changes nothing', function (): void {
	$w = files();
	$a = coll($w, 'Memo');
	[, $p] = add($w, $a, 'a');
	$n = count($w->q('select id from oc_regibase_history'));
	[$s] = $w->call('PATCH', "collections/$a", ['files_folder' => 'RegiBase/Other', 'secret' => true, 'secret_pin' => '12']);
	check('refused', $s === 400, (string)$s);
	check('no entry in the history, the folder where it was', count($w->q('select id from oc_regibase_history')) === $n && at($w, $p) === 'RegiBase/Memo', at($w, $p));
	[$s] = $w->call('PATCH', "collections/$a", ['files_folder' => 'RegiBase/Other', 'secret' => true]);
	check('secret without a key: the same', $s === 400 && at($w, $p) === 'RegiBase/Memo', $s . at($w, $p));
	[$s] = $w->call('PATCH', "collections/$a", ['secret' => true, 'secret_pin' => '123456']);
	check('with a key it is taken', $s === 200, (string)$s);
	[$s, $c] = $w->call('PATCH', "collections/$a", ['secret' => true, 'name' => 'Memo 2']);
	check('and kept by a later change', $s === 200 && $c['secret'] === true, json_encode([$s, $c['secret'] ?? null]));
});

finish();
