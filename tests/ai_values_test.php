<?php
/** What the AI assistant's tools write, and what they say about it. */
require __DIR__ . '/boot.php';
require __DIR__ . '/memdb.php';

use OCA\RegiBase\Service\AiTools;

$w = world();
$l = stub(OCP\IL10N::class, ['t' => static fn ($s, $p = []) => vsprintf($s, (array)$p)]);
$t = build(AiTools::class, ['service' => $w->svc, 'config' => $w->config, 'session' => stub(OCP\ISession::class),
	'l10nFactory' => stub(OCP\L10N\IFactory::class, ['get' => static fn () => $l])]);
$run = static fn (string $m, mixed ...$a): array => (new ReflectionMethod(AiTools::class, $m))->invoke($t, ...$a);

echo "== 4: fields whose name is only digits\n";
$c = $w->coll('alice', 'Sales', [['key' => 'shop', 'is_title' => true], ['key' => '2024'], ['key' => '2025']]);
$r = $w->record($c, ['shop' => 'Old name', '2024' => '100', '2025' => '200']);
$run('updateRecords', 'alice', [['id' => $r, 'data' => ['shop' => 'New name']]]);
check('keep their values when another field is changed', $w->data($r) == ['shop' => 'New name', '2024' => '100', '2025' => '200'], json_encode($w->data($r)));
$run('updateRecords', 'alice', [['id' => $r, 'data' => ['2025' => '250']]]);
check('and can be changed themselves', $w->data($r) == ['shop' => 'New name', '2024' => '100', '2025' => '250'], json_encode($w->data($r)));

echo "== 9: several choices\n";
$c = $w->coll('alice', 'Tags', [['key' => 'n', 'is_title' => true], ['key' => 'tags', 'type' => 'checkbox']]);
$made = $run('createRecords', 'alice', $c, [['n' => 'x', 'tags' => ['a', 'b']]]);
check('are stored as the page stores them', $w->data($made['ids'][0])['tags'] === 'a, b', json_encode($w->data($made['ids'][0])));
$run('updateRecords', 'alice', [['id' => $made['ids'][0], 'data' => ['tags' => ['b', 'c']]]]);
check('when changed as well', $w->data($made['ids'][0])['tags'] === 'b, c', json_encode($w->data($made['ids'][0])));

echo "== 10: the report of what was done\n";
$c = $w->coll('alice', 'Logins', [['key' => 'title', 'is_title' => true], ['key' => 'pw', 'secret' => true], ['key' => 'memo']]);
$a = $w->record($c, ['pw' => 'hunter2']);
$b = $w->record($c, ['title' => 'Named', 'pw' => 'hunter3']);
$up = $run('updateRecords', 'alice', [['id' => $a, 'data' => ['memo' => '']], ['id' => $b, 'data' => ['memo' => 'm']]]);
$del = $run('deleteRecords', 'alice', [$a, $b]);
check('never has a password in it', !str_contains(json_encode([$up, $del]), 'hunter'), json_encode([$up['_report'], $del['_report']]));
check('and still names what can be named', str_contains($up['_report'], 'Named') && str_contains($del['_report'], 'Named'), $up['_report']);

echo "== a long text\n";
$c = $w->coll('alice', 'Notes', [['key' => 'title', 'is_title' => true], ['key' => 'memo', 'type' => 'textarea']]);
$long = str_repeat('line of a long memo. ', 200);
$r1 = $w->record($c, ['title' => 'One', 'memo' => $long . 'ends with walrus']);
$r2 = $w->record($c, ['title' => 'Two', 'memo' => $long . 'ends with badger']);
$ids = static fn (array $out): array => array_column($out['records'], 'id');
check('is searched to its end', $ids($run('findRecords', 'alice', ['collection_ids' => [$c], 'query' => 'walrus'])) === [$r1]);
check('two that differ only at the end are no duplicates', $run('findDuplicates', 'alice', ['collection_ids' => [$c], 'fields' => ['memo']])['groups'] === 0);
$all = $run('findRecords', 'alice', ['collection_ids' => [$c]])['records'];
check('is shortened among others, and the assistant is told', mb_strlen($all[0]['data']['memo']) === 2000 && ($all[0]['cut_fields'] ?? null) === ['memo'], json_encode($all[0]['cut_fields'] ?? null));
$one = $run('findRecords', 'alice', ['collection_ids' => [$c], 'query' => 'badger'])['records'][0];
check('and is whole when the record is asked for alone', $one['data']['memo'] === $long . 'ends with badger' && !isset($one['cut_fields']));

echo "== fields given only in part\n";
$c = (int)$w->svc->createCollection('alice', ['name' => 'T', 'fields' => [['key' => 't', 'label' => 'Title', 'type' => 'text', 'is_title' => true], ['key' => 'd', 'label' => 'Day', 'type' => 'date']]])['id'];
$run('setFields', 'alice', $c, [['key' => 't', 'label' => 'Name', 'is_title' => true], ['key' => 'd', 'label' => 'Date']]);
$f = array_map(static fn ($x) => $x['key'] . ':' . $x['label'] . ':' . $x['type'], $w->svc->getCollection('alice', $c)['fields']);
check('keep the type they had', $f === ['t:Name:text', 'd:Date:date'], json_encode($f));

finish();
