<?php
/**
 * What every route answers to somebody who may not: 403 or 404, never an internal error, never
 * a value, and nothing is changed. And a write under a key that is not in use any more: 409.
 *
 * Run: RB_TEST_DB_SOCKET=/path/s.sock php tests/refusals_test.php
 */
declare(strict_types=1);
require __DIR__ . '/dbworld.php';

const FIELDS = [['key' => 'name', 'label' => 'Name', 'type' => 'text', 'is_title' => true], ['key' => 'pw', 'label' => 'Password', 'type' => 'password', 'secret' => true], ['key' => 'note', 'label' => 'Note', 'type' => 'textarea']];
const PAGE = 'browser-aaaaaaaa';

$w = dbWorld();
$w->call('PUT', 'settings', ['version_when' => 'auto'], PAGE);
$c = (int)$w->call('POST', 'collections', ['name' => 'THE-NAME', 'fields' => FIELDS], PAGE)[1]['id'];
$r = (int)$w->call('POST', "collections/$c/records", ['data' => ['name' => 'THE-RECORD', 'pw' => 'THE-SECRET', 'note' => 'THE-NOTE']], PAGE)[1]['id'];
$w->call('PUT', "records/$r", ['data' => ['name' => 'THE-RECORD', 'pw' => 'THE-SECRET', 'note' => 'THE-NOTE 2']], PAGE);
$ver = (int)($w->call('GET', "records/$r/versions", [], PAGE)[1]['versions'][0]['number'] ?? 0);
check('the record has a version', $ver > 0);
$w->call('POST', "collections/$c/shares", ['recipient' => 'viewer', 'perm' => 'view'], PAGE);
$w->call('POST', "collections/$c/shares", ['recipient' => 'locked', 'perm' => 'delete', 'auth' => base64_encode(str_repeat('k', 32)), 'auth_salt' => base64_encode(str_repeat('s', 16))], PAGE);

$read = [['GET', "collections/$c"], ['GET', "collections/$c/export?format=csv"], ['GET', "collections/$c/export?format=json"], ['GET', "collections/$c/records"], ['GET', "records/$r"], ['GET', "records/$r/versions"], ['GET', "records/$r/versions/$ver"]];
$write = [
	['PATCH', "collections/$c", ['name' => 'X']], ['DELETE', "collections/$c"], ['POST', "collections/$c/duplicate", ['with_records' => true]], ['PUT', "collections/$c/fields", ['fields' => [FIELDS[0]]]],
	['GET', "collections/$c/shares"], ['POST', "collections/$c/shares", ['recipient' => 'other', 'perm' => 'delete']], ['PATCH', "collections/$c/shares/viewer", ['perm' => 'delete']], ['DELETE', "collections/$c/shares/viewer"],
	['PUT', "collections/$c/record-order", ['ids' => [$r]]], ['POST', "collections/$c/records", ['data' => ['name' => 'new']]], ['PUT', "records/$r", ['data' => ['name' => 'changed']]], ['DELETE', "records/$r"],
	['POST', "collections/$c/records/bulk", ['updates' => [['id' => $r, 'data' => ['name' => 'changed']]]]], ['POST', "records/$r/versions/restore", ['number' => $ver]],
	['GET', "collections/$c/sessions"], ['POST', "collections/$c/sessions/1/restore"], ['GET', "secrets/owned?collection=$c"],
];
$state = fn (): string => md5(json_encode(array_map(fn ($t) => $w->q("select * from oc_regibase_$t order by id"), ['records', 'fields', 'collections', 'shares', 'versions', 'rec_vers', 'history'])));
$before = $state();
foreach (['viewer' => $write, 'locked' => array_merge($read, $write), 'nobody' => array_merge($read, $write)] as $who => $routes) {
	$bad = [];
	foreach ($routes as $q) {
		[$verb, $path, $params] = $q + [2 => []];
		[$st, $body] = $w->call($verb, $path, $params, "browser-$who", $who);
		if (!in_array($st, [403, 404], true) || preg_match('/THE-(NAME|RECORD|SECRET|NOTE)/', json_encode($body)) || $state() !== $before) {
			$bad[] = "$verb $path: $st";
		}
	}
	check("$who: refused on " . count($routes) . ' routes, and nothing is changed', $bad === [], implode(' | ', $bad));
}

// the key was changed since this page read it
$k = random_bytes(32);
$k2 = random_bytes(32);
$w->req('browser-bbbbbbbb', [], 'alice');
rekey($w, fn ($v) => seal($k, $v), keySettings($k));
$old = (string)$w->call('GET', 'settings')[1]['enc_key_id'];
$w->call('PUT', "records/$r", ['data' => ['name' => 'THE-RECORD', 'pw' => seal($k, 'NEXT'), 'note' => ''], '_key' => $old], PAGE);
rekey($w->req('browser-cccccccc'), fn ($v) => seal($k2, (string)unseal($k, $v)), array_diff_key(keySettings($k2), ['enc_enabled' => 1]));
$before = $state();
$secret = ['name' => 'A', 'pw' => seal($k, 'x')];
$bad = [];
foreach ([['POST', "collections/$c/records", ['data' => $secret]], ['PUT', "records/$r", ['data' => $secret]], ['POST', "collections/$c/records/bulk", ['updates' => [['id' => $r, 'data' => $secret]]]], ['POST', "records/$r/versions/restore", ['number' => $ver]]] as [$verb, $path, $params]) {
	[$st, $body] = $w->call($verb, $path, $params + ['_key' => $old], PAGE);
	if ($st !== 409 || ($body['code'] ?? '') !== 'key_changed' || $state() !== $before) {
		$bad[] = "$verb $path: $st " . json_encode($body);
	}
}
check('under the old key: asked to reload, and nothing is changed', $bad === [], implode(' | ', $bad));
finish();
