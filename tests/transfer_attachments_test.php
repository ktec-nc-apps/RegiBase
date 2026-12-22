<?php
/**
 * Regression test: the attachments of records moved or copied to another collection are in
 * that collection's folder, so deleting the source does not take them.
 *
 * Run: php tests/transfer_attachments_test.php
 */
declare(strict_types=1);
require __DIR__ . '/boot.php';
require __DIR__ . '/memdb.php';

const FIELDS = [['key' => 'name', 'is_title' => true], ['key' => 'pic', 'type' => 'image']];

function setup(): array {
	$w = world();
	$a = $w->coll('alice', 'A', FIELDS);
	$b = $w->coll('alice', 'B', FIELDS);
	$r = $w->record($a, ['name' => 'Sato', 'pic' => '11']);
	$w->files->where['alice|11'] = 'RegiBase/A';
	$w->files->readable['alice|11'] = true;
	return [$w, $a, $b, $r];
}

function move(World $w, int $a, int $b, array $ids, string $mode): void {
	$w->svc->transferRecords('alice', ['sourceCollectionId' => $a, 'targetCollectionId' => $b, 'mode' => $mode,
		'recordIds' => $ids, 'mapping' => ['name' => 'name', 'pic' => 'pic']]);
}

function pics(World $w, int $cid): array {
	return array_map(fn ($r) => (string)(json_decode($r->getData(), true)['pic'] ?? ''), $w->recs->where(fn ($r) => (int)$r->getCollectionId() === $cid));
}

attempt('move', function (): void {
	[$w, $a, $b, $r] = setup();
	move($w, $a, $b, [$r], 'move');
	check('the same file, now in the target folder', pics($w, $b) === ['11'] && $w->files->where['alice|11'] === 'RegiBase/B', $w->files->where['alice|11']);
	$w->svc->undo('alice', $b);
	check('undone: back in the source folder', pics($w, $a) === ['11'] && $w->files->where['alice|11'] === 'RegiBase/A', $w->files->where['alice|11']);
});

attempt('copy', function (): void {
	[$w, $a, $b, $r] = setup();
	move($w, $a, $b, [$r], 'copy');
	$p = pics($w, $b)[0] ?? '';
	check('the copy has a file of its own in the target folder', $p !== '11' && ($w->files->where['alice|' . $p] ?? '') === 'RegiBase/B', $p);
	check('the source keeps its file', pics($w, $a) === ['11'] && $w->files->where['alice|11'] === 'RegiBase/A');
});

attempt('move while another record of the source uses the file', function (): void {
	[$w, $a, $b, $r] = setup();
	$w->record($a, ['name' => 'Suzuki', 'pic' => '11']);
	move($w, $a, $b, [$r], 'move');
	$p = pics($w, $b)[0] ?? '';
	check('the source keeps it', $w->files->where['alice|11'] === 'RegiBase/A');
	check('the moved record gets a copy', $p !== '11' && ($w->files->where['alice|' . $p] ?? '') === 'RegiBase/B', $p);
});

attempt('a file kept elsewhere is only referred to', function (): void {
	[$w, $a, $b, $r] = setup();
	$w->files->where['alice|11'] = 'Photos';
	move($w, $a, $b, [$r], 'move');
	check('it stays where it is', pics($w, $b) === ['11'] && $w->files->where['alice|11'] === 'Photos');
});

finish();
