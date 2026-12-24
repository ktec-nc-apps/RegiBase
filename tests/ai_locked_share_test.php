<?php
/** The assistant's search over everything, for somebody who was given a collection with a share password. */
require __DIR__ . '/dbworld.php';
use OCA\RegiBase\Service\AiTools;

$w = dbWorld();
$make = function (string $uid, string $name) use ($w): int {
	$c = (int)$w->call('POST', 'collections', ['name' => $name, 'fields' => [['key' => 't', 'label' => 'T', 'is_title' => true]]], 'browser-aaaaaaaa', $uid)[1]['id'];
	$w->call('POST', "collections/$c/records", ['data' => ['t' => "in $name"]]);
	return $c;
};
$make('alice', 'Mine');
$open = $make('bob', 'Open');
$w->call('POST', "collections/$open/shares", ['recipient' => 'alice', 'perm' => 'view']);
$locked = $make('bob', 'Locked');
$w->call('POST', "collections/$locked/shares", ['recipient' => 'alice', 'perm' => 'view', 'auth' => str_repeat('ab', 32), 'auth_salt' => base64_encode(random_bytes(16))]);
$w->req('', [], 'alice');
$tools = $w->make(AiTools::class)->tools(static fn () => ['collections', 'records']);
$run = static function (string $tool, array $a) use ($tools): array {
	$out = $tools[$tool]['run']('alice', $a);
	return is_string($out) ? json_decode($out, true) : $out;
};
$r = $run('find_records', []);
$names = array_column($r['records'] ?? [], 'collection_name');
sort($names);
check('the others are searched, and the closed one is named', $names === ['Mine', 'Open'] && ($r['not_searched'] ?? null) === ['Locked'], json_encode($r));
$r = $run('find_duplicates', []);
check('duplicates: the same', isset($r['groups']) && ($r['not_searched'] ?? null) === ['Locked'], json_encode($r));
$r = $run('find_records', ['collection_ids' => [$locked]]);
check('asked for by its number, it is refused', isset($r['error']) && !isset($r['records']), json_encode($r));
finish();
