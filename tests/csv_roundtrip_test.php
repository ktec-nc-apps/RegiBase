<?php
/**
 * CSV and JSON out and in again: every value comes back as it was, and files of other programs
 * are read as those programs mean them. What our CSV says is also read by PHP's own fgetcsv().
 *
 * Run: RB_TEST_DB_SOCKET=/path/s.sock php tests/csv_roundtrip_test.php
 */
declare(strict_types=1);
require __DIR__ . '/dbworld.php';

use OCA\RegiBase\Service\CsvImport;

const TYPES = ['text', 'textarea', 'password', 'number', 'date', 'month', 'datetime', 'datetime_sec', 'email', 'url', 'tel', 'select', 'radio', 'checkbox', 'address'];

function values(): array {
	return [
		'plain' => 'Sato', 'phone' => '+81 90-1234-5678', 'item list' => "- one\n- two", 'formula' => '=1+1', 'at' => '@sato', 'password' => '-x9"\'=,;', 'apostrophe' => "'-kept", 'two apostrophes' => "''=kept",
		'apostrophe word' => "'tis", 'leading zeros' => '0012', 'minus' => '-5', 'minus text' => '-5 °C', 'spaces around' => '  pass word ', 'lines' => "a\nb\n\nc", 'ends in a line' => "a\n", 'crlf' => "a\r\nb",
		'quote' => '5" disk', 'quotes' => '"x"', 'comma' => 'a,b;c', 'tab' => "a\tb", 'tab first' => "\ta", 'japanese' => '髙橋 ㈱ 〜 𠮷野家 🗾', 'date' => '2026-02-28', 'month' => '2026-02', 'time' => '2026-03-29 02:30:15',
		'long' => str_repeat('長い文', 30000), 'zero' => '0', 'space' => ' ', 'backslash' => 'C:\\new\\"x"\\', 'ciphertext' => 'rbenc1:AAAA:BBBB', 'percent' => '50%', 'choices' => 'red, green',
	];
}

/** Export $c, import what came out, and give the records of the new collection by name. */
function again(DbWorld $w, int $c, string $format): array {
	[$s, $file] = $w->call('GET', "collections/$c/export?format=$format");
	$file = (string)preg_replace('/^\xEF\xBB\xBF/', '', $file);   // the page takes the mark off
	$a = $w->call('POST', 'import/analyze', ['csv' => $file])[1];
	$r = $w->call('POST', 'import/commit', ['csv' => $file, 'mode' => 'new', 'collection' => ['name' => 'Back'], 'columns' => $a['columns']]);
	$out = [];
	foreach ($r[0] === 200 ? $w->call('GET', 'collections/' . $r[1]['collectionId'] . '/records')[1] : [] as $x) {
		$out[$x['data']['name'] ?? '?'] = $x['data'];
	}
	return $out;
}

foreach (['csv', 'json'] as $format) {
	attempt("$format: all values, all field types", function () use ($format): void {
		$w = dbWorld();
		$fields = [['label' => 'Name', 'key' => 'name', 'type' => 'text', 'is_title' => true]];
		foreach (TYPES as $t) {
			$fields[] = ['label' => $t === 'text' ? 'Size; colour; "x"' : ucfirst($t), 'key' => 'f_' . $t, 'type' => $t, 'secret' => $t === 'password'];
		}
		$c = (int)$w->call('POST', 'collections', ['name' => 'A', 'fields' => $fields])[1]['id'];
		$want = [];
		foreach (values() as $n => $v) {
			$d = ['name' => $n];
			foreach (TYPES as $t) {
				$d['f_' . $t] = $v;
			}
			$w->call('POST', "collections/$c/records", ['data' => $d]);
			$want[$n] = $d;
		}
		$got = again($w, $c, $format);
		$bad = [];
		foreach ($want as $n => $d) {
			if (array_values($got[$n] ?? []) !== array_values($d)) {
				$bad[] = $n . ': ' . mb_substr((string)json_encode(array_values($got[$n] ?? [])[1] ?? null, JSON_UNESCAPED_UNICODE), 0, 60);
			}
		}
		check("$format: every value comes back as it was", $bad === [] && count($got) === count($want), implode(' | ', $bad));
	});
}

attempt('what we write, read by PHP itself', function (): void {
	$f = fopen('php://temp', 'w+');
	$rows = array_map(static fn ($v) => [$v, 'x', $v], array_values(array_map(static fn ($v) => $v, values())));
	foreach ($rows as $r) {
		fwrite($f, implode(',', array_map([CsvImport::class, 'cell'], $r)) . "\r\n");
	}
	rewind($f);
	$ok = true;
	foreach ($rows as $r) {
		$g = fgetcsv($f, null, ',', '"', '');
		$ok = $ok && $g[0] === $g[2] && $g[1] === 'x' && ($g[0] === $r[0] || $g[0] === "'" . $r[0]);
	}
	check('the same cells', $ok && fgetcsv($f, null, ',', '"', '') === false);
	$bare = array_filter(values(), static fn ($v) => preg_match('/^"?[=@\t]|^"?[+-]\D/', CsvImport::cell($v)) === 1);
	check('nothing in it is a formula to a spreadsheet', $bare === [], json_encode(array_keys($bare)));
});

/** The cells of the first two rows after the heading, imported. */
function import(string $csv): array {
	$l = stub(OCP\IL10N::class, ['t' => static fn ($s, $p = []) => $s]);
	$b = CsvImport::buildRecords($csv, CsvImport::analyze($csv, $l)['columns']);
	return array_map('array_values', $b['records']);
}

foreach ([
	'a " inside a cell is a character' => ["Item,Size,Note\nMonitor,27\" wide,ok\nDisk,3.5\",ok\n", [['Monitor', '27" wide', 'ok'], ['Disk', '3.5"', 'ok']]],
	'lines ending in CR alone (Excel for Mac)' => ["Name,Tel\rSato,1\rKato,2\r", [['Sato', '1'], ['Kato', '2']]],
	'a cell in quotes after a space' => ["Name, Tel\nSato, \"1, 2\"\nKato, 3\n", [['Sato', '1, 2'], ['Kato', '3']]],
	'semicolons, with a " in the heading' => ["Name;27\" size;Tel\nSato;x;1\n", [['Sato', 'x', '1']]],
	'spaces: off a bare cell, kept in quotes' => ["Name,Password\nSato,\" a b \"\nKato, c \n", [['Sato', ' a b '], ['Kato', 'c']]],
	'an apostrophe another program meant' => ["Name,Password\nSato,'=abc\nKato,-def\n", [['Sato', "'=abc"], ['Kato', '-def']]],
	'our apostrophes after Excel saved the file again' => ["Name,Tel,Sum\r\nSato,'+81 90,\"-1,234,567\"\r\n", [['Sato', '+81 90', '-1,234,567']]],
	'two columns of one name' => ["Memo,Memo,Memo\na,b,c\n", [['a', 'b', 'c']]],
	'a row with fewer cells, and an empty one' => ["A,B,C\n1\n\n,2\n", [['1'], ['2']]],
	'a line break at the end of the last cell only' => ["A,B\n1,\"x\n\"", [['1', "x\n"]]],
] as $what => [$csv, $want]) {
	attempt($what, fn () => check($what, import($csv) === $want, json_encode(import($csv), JSON_UNESCAPED_UNICODE)));
}

attempt('numbers as the page stores them', function (): void {
	$w = dbWorld();
	$c = (int)$w->call('POST', 'collections', ['name' => 'A', 'fields' => [['label' => 'Name', 'key' => 'name', 'type' => 'text', 'is_title' => true], ['label' => 'N', 'key' => 'n', 'type' => 'number']]])[1]['id'];
	foreach (['a' => 1234567890.12345, 'b' => 0.1, 'c' => 123456789012345, 'd' => -5] as $n => $v) {
		$w->call('POST', "collections/$c/records", ['data' => ['name' => $n, 'n' => $v]]);
	}
	$got = array_map(static fn ($d) => $d['n'], again($w, $c, 'csv'));
	ksort($got);
	check('all digits are in the file', array_values($got) === ['1234567890.12345', '0.1', '123456789012345', '-5'], json_encode($got));
});

finish();
