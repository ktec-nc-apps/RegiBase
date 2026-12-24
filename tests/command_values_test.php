<?php
/** occ regibase:get, :export, :find, :records: a value is printed as it is, whatever is in it. */
require __DIR__ . '/dbworld.php';
use OCA\RegiBase\Command\ExportCollection;
use OCA\RegiBase\Command\FindRecords;
use OCA\RegiBase\Command\GetRecord;
use OCA\RegiBase\Command\Records;
use Symfony\Component\Console\Application as Console;
use Symfony\Component\Console\Tester\CommandTester;

$w = dbWorld();
$occ = function (string $class, array $in) use ($w): string {
	$w->req('');
	$app = new Console();
	$app->add($cmd = $w->make($class));
	$t = new CommandTester($cmd);
	$t->execute($in + ['--user' => 'alice']);
	return $t->getDisplay();
};
$values = ['a\\<b', '<info>x</info>y', 'end\\', '<comment>', '</>z', 'say \\"hi\\"', "two\nlines", '<fg=red>r'];
$c = (int)$w->call('POST', 'collections', ['name' => 'L', 'fields' => [['key' => 't', 'label' => 'Title', 'is_title' => true], ['key' => 'p', 'label' => 'Password', 'type' => 'password', 'secret' => true]]], 'browser-aaaaaaaa')[1]['id'];
$ids = array_map(fn ($v) => (int)$w->call('POST', "collections/$c/records", ['data' => ['t' => $v, 'p' => $v]])[1]['id'], $values);

$got = array_map(fn ($id) => $occ(GetRecord::class, ['collection' => (string)$c, 'record' => (string)$id, '--field' => 'p', '--reveal' => true]), $ids);
check('get --field: every value as it is', $got === $values, json_encode($got));
$got = array_map(fn ($id) => json_decode($occ(GetRecord::class, ['collection' => (string)$c, 'record' => (string)$id, '--output' => 'json', '--reveal' => true]), true)['fields'][1]['value'] ?? null, $ids);
check('get --output json', $got === $values, json_encode($got));
$j = json_decode($occ(ExportCollection::class, ['collection' => (string)$c, '--reveal' => true]), true);
$got = array_map(fn ($r) => $r['values']['p'], $j['records'] ?? []);
sort($got);
$want = $values;
sort($want);
check('export as JSON', $got === $want, json_encode($got));
// read by the rules of RFC 4180: a quote inside quotes is doubled, a backslash is a character
$csv = $occ(ExportCollection::class, ['collection' => (string)$c, '--format' => 'csv', '--reveal' => true]);
preg_match_all('/(?:"((?:[^"]|"")*)"|([^",\n]*)),(?:"((?:[^"]|"")*)"|([^",\n]*))\n/', $csv, $m, PREG_SET_ORDER | PREG_UNMATCHED_AS_NULL);
$got = array_map(fn ($r) => str_replace('""', '"', $r[3] ?? $r[4] ?? ''), array_slice($m, 1));
sort($got);
check('export as CSV', $got === $want, json_encode($got) . $csv);
foreach ([[Records::class, []], [FindRecords::class, ['query' => 'x</info>']]] as [$class, $in]) {
	$out = $occ($class, ['collection' => (string)$c] + $in);
	check((new ReflectionClass($class))->getShortName() . ': shown as it is', str_contains($out, '<info>x</info>y'), $out);
}
finish();
