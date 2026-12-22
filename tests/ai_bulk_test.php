<?php
/**
 * Regression test: one call of the AI tools that adds or changes many records is one "Undo",
 * and an add that stops half way says how many records were added.
 *
 * Run: php tests/ai_bulk_test.php
 */
declare(strict_types=1);
require __DIR__ . '/boot.php';
require __DIR__ . '/memdb.php';

use OCA\RegiBase\Service\AiTools;

function tools(World $w): AiTools {
	$l = stub(OCP\IL10N::class, ['t' => static fn ($s, $p = []) => vsprintf($s, (array)$p)]);
	return build(AiTools::class, [
		'service' => $w->svc,
		'config' => $w->config,
		'session' => stub(OCP\ISession::class),
		'l10nFactory' => stub(OCP\L10N\IFactory::class, ['get' => static fn () => $l]),
	]);
}

function call(AiTools $t, string $method, mixed ...$args): array {
	return (new ReflectionMethod(AiTools::class, $method))->invoke($t, ...$args);
}

function names(World $w, int $cid): array {
	$n = array_map(fn ($r) => json_decode($r->getData(), true)['name'] ?? '', $w->recs->where(fn ($r) => (int)$r->getCollectionId() === $cid));
	sort($n);
	return $n;
}

attempt('records added and changed in one call', function (): void {
	$w = world();
	$a = $w->coll('alice', 'A', [['key' => 'name', 'is_title' => true]]);
	$t = tools($w);
	$made = call($t, 'createRecords', 'alice', $a, [['name' => 'a'], ['name' => 'b'], ['name' => 'c']]);
	call($t, 'updateRecords', 'alice', array_map(fn ($id) => ['id' => $id, 'data' => ['name' => 'z']], $made['ids']));
	$w->svc->undo('alice', $a);
	check('one undo takes back all the changes', names($w, $a) === ['a', 'b', 'c'], json_encode(names($w, $a)));
	$w->svc->undo('alice', $a);
	check('one more takes back all the added records', names($w, $a) === [], json_encode(names($w, $a)));
});

attempt('an add that stops half way', function (): void {
	$w = world();
	$a = $w->coll('alice', 'A', [['key' => 'name', 'is_title' => true]]);
	$res = call(tools($w), 'createRecords', 'alice', $a, [['name' => 'a'], ['name' => 'b'], ['nope' => 'x'], ['name' => 'd']]);
	check('says how many were added', ($res['created'] ?? null) === 2 && ($res['not_added'] ?? null) === 2, json_encode($res));
	check('and which one stopped it', ($res['failed'][0]['index'] ?? null) === 2, json_encode($res));
	check('nothing after it was added', names($w, $a) === ['a', 'b']);
});

finish();
