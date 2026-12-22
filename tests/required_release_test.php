<?php
/**
 * Regression test: a required field that holds values can be removed (or change type) in the
 * field editor. The page takes the values out record by record before it saves the fields,
 * naming the fields released; only the collection's owner can do that.
 *
 * Run: php tests/required_release_test.php
 */
declare(strict_types=1);
require __DIR__ . '/boot.php';
require __DIR__ . '/memdb.php';

function setup(): array {
	$w = world();
	$a = $w->coll('alice', 'A', [['key' => 'name', 'is_title' => true], ['key' => 'tel']]);
	foreach ($w->fields->where(fn ($f) => $f->getFieldKey() === 'tel') as $f) {
		$f->setRequired(true);
	}
	$r = $w->record($a, ['name' => 'Sato', 'tel' => '03']);
	return [$w, $a, $r];
}

function save(World $w, string $uid, int $r, array $released): string {
	$api = apiController($uid, ['service' => $w->svc, 'config' => $w->config, 'l' => stub(OCP\IL10N::class)], ['data' => ['name' => 'Sato'], '_released' => $released]);
	$res = $api->updateRecord($r);
	return $res->getStatus() . ' ' . json_encode($res->getData());
}

attempt('the owner removing the field', function (): void {
	[$w, , $r] = setup();
	$res = save($w, 'alice', $r, ['tel']);
	check('the value is taken out', str_starts_with($res, '200') && !isset($w->data($r)['tel']), $res);
});

attempt('an ordinary save still needs it', function (): void {
	[$w, , $r] = setup();
	save($w, 'alice', $r, []);
	check('refused', ($w->data($r)['tel'] ?? '') === '03');
});

attempt('somebody it is shared with cannot release a field', function (): void {
	[$w, $a, $r] = setup();
	$w->share($a, 'alice', 'bob', 'edit');
	save($w, 'bob', $r, ['tel']);
	check('refused', ($w->data($r)['tel'] ?? '') === '03');
});

finish();
