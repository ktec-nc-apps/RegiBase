<?php
/**
 * Undo against any order of actions. One user: undoing step by step gives, after every step,
 * exactly what was there before it (values, fields, settings, order and dates; a deleted
 * collection may come back under a new id). Three users on one collection: an undo takes back
 * only the user's own changes, never a value, a record or a deletion of somebody else.
 *
 * Run: RB_TEST_DB_SOCKET=/path/s.sock php tests/undo_random_test.php [first seed] [how many]
 */
declare(strict_types=1);
require __DIR__ . '/dbworld.php';

const FIELDS = [['key' => 't', 'label' => 'Name', 'type' => 'text', 'is_title' => true], ['key' => 'p', 'label' => 'Password', 'type' => 'password', 'secret' => true],
	['key' => 'n', 'label' => 'N', 'type' => 'number'], ['key' => 'm', 'label' => 'Memo', 'type' => 'textarea']];
$first = (int)($argv[1] ?? 1);
$count = (int)($argv[2] ?? 6);
$pick = static fn (array $a) => array_values($a)[mt_rand(0, count($a) - 1)];

/** Everything stored, without the ids. */
function everything(DbWorld $w): array {
	$out = $of = [];
	foreach ($w->q('select * from oc_regibase_fields order by collection_id, sort, id') as $f) {
		$cid = $f['collection_id'];
		unset($f['id'], $f['sort'], $f['collection_id']);
		$of[$cid]['fields'][] = $f;
	}
	foreach ($w->q('select * from oc_regibase_records order by collection_id, sort, id') as $r) {
		$d = json_decode($r['data'], true);
		ksort($d);
		$of[$r['collection_id']]['records'][] = [$d, $r['reading'], $r['created_at']];
	}
	foreach ($w->q('select * from oc_regibase_collections order by sort, id') as $c) {
		$rows = $of[$c['id']] ?? [];
		unset($of[$c['id']], $c['id'], $c['updated_at']);
		$out[] = ['description' => (string)$c['description']] + $c + $rows;
	}
	return [$out, 'rows of no collection' => $of];
}

attempt('a deleted collection comes back with its order and dates', function (): void {
	$w = dbWorld();
	$c = (int)$w->call('POST', 'collections', ['name' => 'A', 'fields' => FIELDS], 'browser-aaaaaaaa')[1]['id'];
	$ids = [];
	foreach (['A', 'B', 'C', 'D'] as $t) {
		$ids[] = (int)$w->call('POST', "collections/$c/records", ['data' => ['t' => $t]])[1]['id'];
	}
	$w->conn->executeStatement("update oc_regibase_records set created_at = '2020-01-02T03:04:05Z' where id = " . $ids[2]);
	$before = everything($w);
	$w->call('POST', 'records/delete', ['ids' => [$ids[0], $ids[1]]]);
	$less = everything($w);
	$w->call('DELETE', "collections/$c");
	$w->call('POST', 'history/undo');
	check('the collection as it was, the day each record was made too', everything($w) === $less, json_encode(everything($w)[0][0]['records'] ?? null));
	$w->call('POST', 'history/undo');
	check('and undoing goes on to the records deleted before', everything($w) === $before, json_encode(everything($w)[0][0]['records'] ?? null));
});

attempt('one user', function () use ($first, $count, $pick): void {
	for ($seed = $first; $seed < $first + $count; $seed++) {
		mt_srand($seed);
		$w = dbWorld();
		$w->call('PUT', 'settings', ['version_when' => 'auto', 'undo_limit' => 1000], 'browser-aaaaaaaa');
		foreach (['A', 'B'] as $name) {
			$c = $w->call('POST', 'collections', ['name' => $name, 'fields' => FIELDS])[1]['id'];
			for ($i = 0; $i < 3; $i++) {
				$w->call('POST', "collections/$c/records", ['data' => ['t' => "$name$i", 'p' => "s$i", 'n' => $i, 'm' => "x\ny"]]);
			}
		}
		$w->conn->executeStatement('delete from oc_regibase_history');
		$last = static fn (): int => (int)$w->q('select coalesce(max(id), 0) m from oc_regibase_history')[0]['m'];
		$states = [everything($w)];
		$did = [];
		for ($i = 0; $i < 9; $i++) {
			$cs = array_map('intval', array_column($w->q('select id from oc_regibase_collections order by id'), 'id'));
			$c = $pick($cs);
			$rs = array_map('intval', array_column($w->q('select id from oc_regibase_records where collection_id = ? order by id', [$c]), 'id'));
			$fields = $w->call('GET', "collections/$c")[1]['fields'];
			$data = static function () use ($fields): array {
				$d = ['t' => 'T' . mt_rand(1, 99)];
				foreach ($fields as $f) {
					$d += mt_rand(0, 3) ? [$f['key'] => $f['type'] === 'number' ? mt_rand(1, 99) : 'v' . mt_rand(1, 999)] : [];
				}
				return $d;
			};
			$k = $pick($rs === [] ? ['add', 'fields', 'settings', 'import'] : ['add', 'edit', 'edit', 'version', 'delete', 'delete two', 'bulk', 'order', 'fields', 'settings', 'duplicate', 'drop', 'move', 'copy', 'import']);
			if ($k === 'drop' && count($cs) < 2) {
				continue;
			}
			$b = $pick(['browser-aaaaaaaa', 'browser-bbbbbbbb']);
			$r = $rs === [] ? 0 : $pick($rs);
			if ($k === 'fields') {
				mt_rand(0, 1) && count($fields) > 2 ? array_splice($fields, mt_rand(1, count($fields) - 1), 1) : $fields[] = ['key' => "x$i", 'label' => "X$i", 'type' => 'text'];
			}
			$csv = "Name,Q\na,1\nb,2\n";
			$n = $last();
			[$st] = match ($k) {
				'add' => $w->call('POST', "collections/$c/records", ['data' => $data()], $b),
				'edit' => $w->call('PUT', "records/$r", ['data' => $data()], $b),
				'version' => $w->call('POST', "records/$r/versions/restore", ['number' => 1], $b),
				'delete' => $w->call('DELETE', "records/$r", [], $b),
				'delete two' => $w->call('POST', 'records/delete', ['ids' => array_slice($rs, 0, 2)], $b),
				'bulk' => $w->call('POST', "collections/$c/records/bulk", ['updates' => array_map(static fn ($id) => ['id' => $id, 'data' => $data()], $rs), '_undoGroup' => "g$i"], $b),
				'order' => $w->call('PUT', "collections/$c/record-order", ['ids' => array_reverse($rs)], $b),
				'fields' => $w->call('PUT', "collections/$c/fields", ['fields' => $fields], $b),
				'settings' => $w->call('PATCH', "collections/$c", ['name' => "N$i", 'color' => '#111111', 'key_head' => true], $b),
				'duplicate' => $w->call('POST', "collections/$c/duplicate", ['with_records' => true], $b),
				'drop' => $w->call('DELETE', "collections/$c", [], $b),
				'move', 'copy' => count($cs) < 2 ? [0] : $w->call('POST', 'transfer', ['sourceCollectionId' => $c, 'targetCollectionId' => $pick(array_diff($cs, [$c])), 'mode' => $k, 'recordIds' => array_slice($rs, 0, 2),
					'mapping' => ['t' => 't', 'p' => 'p', 'n' => 'n', 'm' => 'm'], 'dropSecrets' => true], $b),
				'import' => $w->call('POST', 'import/commit', ['csv' => $csv, 'mode' => 'new', 'collection' => ['name' => "I$i"], 'columns' => $w->call('POST', 'import/analyze', ['csv' => $csv])[1]['columns']], $b),
			};
			if ($st >= 500) {
				check("seed $seed: $k", false, (string)$st);
			}
			if ($last() > $n) {
				$did[] = "$k $c/$r";
				$states[] = everything($w);
			} elseif (everything($w) !== end($states)) {
				check("seed $seed: $k changed something that cannot be undone", false);
			}
		}
		$bad = '';
		for ($i = count($did) - 1; $i >= 0 && $bad === ''; $i--) {
			$res = $w->call('POST', 'history/undo', [], 'browser-cccccccc')[1];
			$bad = everything($w) === $states[$i] ? '' : "undoing \"{$did[$i]}\" of [" . implode(', ', $did) . '] ' . json_encode($res);
		}
		check("seed $seed: " . count($did) . ' actions undone one by one', $bad === '', $bad);
	}
});

attempt('three users', function () use ($first, $count, $pick): void {
	for ($seed = $first; $seed < $first + $count; $seed++) {
		mt_srand($seed);
		$w = dbWorld();
		$w->call('PUT', 'settings', ['version_when' => 'auto', 'undo_limit' => 1000], 'browser-aaaaaaaa', 'alice');
		$c = $w->call('POST', 'collections', ['name' => 'A', 'fields' => FIELDS])[1]['id'];
		for ($i = 0; $i < 3; $i++) {
			$w->call('POST', "collections/$c/records", ['data' => ['t' => "A$i", 'p' => "SECRET$i", 'n' => $i, 'm' => 'x']]);
		}
		foreach (['bob', 'carl'] as $u) {
			$w->call('POST', "collections/$c/shares", ['recipient' => $u, 'perm' => 'delete'], 'browser-aaaaaaaa', 'alice');
		}
		$now = static fn (): array => array_map(static fn ($d) => json_decode($d, true), array_column($w->q('select id, data from oc_regibase_records order by id'), 'data', 'id'));
		$wrote = $deleted = $log = $bad = [];   // $wrote[record][field]: [[who, value], ...] newest last
		foreach ($now() as $id => $d) {
			foreach (FIELDS as $f) {
				$wrote[$id][$f['key']] = [['alice', $d[$f['key']] ?? null]];
			}
		}
		for ($i = 0; $i < 30 && $bad === []; $i++) {
			$u = $pick(['alice', 'bob', 'carl']);
			$b = "browser-$u$u";
			$before = $now();
			$ids = array_keys($before);
			$edit = static function (int $id) use ($w, $u, $b, $i): array {
				$d = $w->call('GET', "records/$id", [], $b, $u)[1]['data'];
				foreach ($u === 'alice' ? ['t', 'n', 'm', 'p'] : ['t', 'n', 'm'] as $k) {
					$d = (mt_rand(0, 2) ? [] : [$k => "$u$i"]) + $d;
				}
				return $d;
			};
			$k = $pick($ids === [] ? ['add', 'undo'] : ['add', 'edit', 'edit', 'edit', 'bulk', 'delete', 'delete two', 'version', 'undo', 'undo', 'undo', 'order']);
			$r = $ids === [] ? 0 : $pick($ids);
			[$st, $res] = match ($k) {
				'add' => $w->call('POST', "collections/$c/records", ['data' => ['t' => "$u$i", 'm' => "$u$i"]], $b, $u),
				'edit' => $w->call('PUT', "records/$r", ['data' => $edit($r)], $b, $u),
				'bulk' => $w->call('POST', "collections/$c/records/bulk", ['updates' => array_map(static fn ($id) => ['id' => $id, 'data' => $edit($id)], array_slice($ids, 0, 3)), '_undoGroup' => "g$i"], $b, $u),
				'delete' => $w->call('DELETE', "records/$r", [], $b, $u),
				'delete two' => $w->call('POST', 'records/delete', ['ids' => array_slice($ids, -2)], $b, $u),
				'version' => $w->call('POST', "records/$r/versions/restore", ['number' => 1], $b, $u),
				'order' => $w->call('PUT', "collections/$c/record-order", ['ids' => array_reverse($ids)], $b, $u),
				'undo' => $w->call('POST', 'history/undo', mt_rand(0, 1) ? ['collection' => $c] : [], $b, $u),
			};
			$log[] = "$u $k $r";
			if ($st >= 500 || ($u !== 'alice' && str_contains((string)json_encode($res), 'SECRET'))) {
				$bad[] = "$st " . json_encode($res);
			}
			$after = $now();
			foreach (array_unique(array_merge($ids, array_keys($after))) as $id) {
				$was = $before[$id] ?? null;
				$is = $after[$id] ?? null;
				if ($is === null) {
					foreach ($k === 'undo' ? $wrote[$id] : [] as $f => $by) {
						if (end($by)[0] !== $u) {
							$bad[] = "the undo of $u took record $id away with what " . end($by)[0] . " wrote in $f";
						}
					}
					$deleted[$id] = [$u, $was];
					continue;
				}
				if ($was === null && $k === 'undo') {
					if (($deleted[$id] ?? null) != [$u, $is]) {
						$bad[] = "the undo of $u brought record $id back: " . json_encode([$deleted[$id] ?? null, $is]);
					}
					continue;
				}
				foreach (array_column(FIELDS, 'key') as $f) {
					$v = $is[$f] ?? null;
					if (($was[$f] ?? null) === $v && $was !== null) {
						continue;
					}
					if ($k !== 'undo') {
						$wrote[$id][$f][] = [$u, $v];
						continue;
					}
					if (end($wrote[$id][$f])[0] !== $u) {
						$bad[] = "the undo of $u changed what " . end($wrote[$id][$f])[0] . " wrote in $id.$f to " . json_encode($v);
					}
					while ($wrote[$id][$f] && end($wrote[$id][$f])[1] !== $v) {
						array_pop($wrote[$id][$f]);
					}
					$wrote[$id][$f] = $wrote[$id][$f] ?: [[$u, $v]];
				}
			}
		}
		check("seed $seed: every undo took back the user's own changes only", $bad === [], implode(' | ', $bad) . ' after ' . implode(', ', array_slice($log, -10)));
	}
});
finish();
