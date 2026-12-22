<?php
/**
 * Undo on a real database: all of a step or none of it, nobody else's later change taken away,
 * the other collection's undo kept, and a history that is read in parts and tells nothing about
 * a closed collection.
 */
require __DIR__ . '/dbworld.php';
use OCA\RegiBase\Service\AiTools;

$w = dbWorld();
$fields = [['key' => 't', 'label' => 'Name', 'is_title' => true], ['key' => 'n', 'label' => 'Note'], ['key' => 'm', 'label' => 'Memo']];
$coll = fn (string $name, string $uid = 'alice') => (int)$w->call('POST', 'collections', ['name' => $name, 'fields' => $fields], null, $uid)[1]['id'];
$add = fn (int $cid, array $d) => (int)$w->call('POST', "collections/$cid/records", ['data' => $d], null, 'alice')[1]['id'];
$titles = function (int $cid) use ($w): array {
	$t = array_map(fn ($r) => json_decode($r['data'], true)['t'], $w->q('select data from oc_regibase_records where collection_id = ? order by id', [$cid]));
	sort($t);
	return $t;
};
$data = fn (int $rid) => json_decode($w->q('select data from oc_regibase_records where id = ?', [$rid])[0]['data'] ?? '[]', true);

echo "== 3: a database error in the middle of an undo\n";
$cid = $coll('Five');
$ids = array_map(fn ($i) => $add($cid, ['t' => 'r' . $i]), range(1, 5));
$w->call('POST', 'records/delete', ['ids' => $ids]);
if ($titles($cid) !== []) {
	$w->req()->svc()->deleteRecords('alice', $ids);
}
$w->failAfter(4, 'regibase_records');
[$st, $r] = $w->call('POST', 'history/undo', ['collection' => $cid]);
$w->failAfter(0);
check('is reported as an error, not as done', $st >= 500, $st . ' ' . json_encode($r));
check('none of the records is back', $titles($cid) === [], implode(',', $titles($cid)));
[$st, $r] = $w->call('POST', 'history/undo', ['collection' => $cid]);
check('pressed again, all five are', $st === 200 && $titles($cid) === ['r1', 'r2', 'r3', 'r4', 'r5'], $st . ' ' . implode(',', $titles($cid)));
$cid = $coll('Steps');
array_map(fn ($i) => $add($cid, ['t' => 's' . $i]), range(1, 4));
$before = $titles($cid);
$list = $w->call('GET', "history?collection=$cid")[1]['entries'];
$w->failAfter(3, 'regibase_records');
[$st] = $w->call('POST', 'history/undo', ['collection' => $cid, 'downTo' => min(array_column($list, 'id'))]);
$w->failAfter(0);
check('the same when several steps are undone at once', $st >= 500 && $titles($cid) === $before, $st . ' ' . implode(',', $titles($cid)));

echo "== what somebody else wrote later\n";
$cid = $coll('Shared');
$rid = $add($cid, ['t' => 'Shop', 'n' => 'old', 'm' => 'first']);
$w->call('POST', "collections/$cid/shares", ['recipient' => 'bob', 'recipient_type' => 'user', 'perm' => 'edit']);
$w->call('PUT', "records/$rid", ['data' => ['t' => 'Shop', 'n' => 'by alice', 'm' => 'first']], null, 'alice');
$w->call('PUT', "records/$rid", ['data' => ['t' => 'Shop', 'n' => 'by alice', 'm' => 'by bob']], null, 'bob');
[$st, $r] = $w->call('POST', 'history/undo', ['collection' => $cid], null, 'alice');
check("the owner's undo takes back the owner's change, and leaves the other's", $data($rid) == ['t' => 'Shop', 'n' => 'old', 'm' => 'by bob'], json_encode($data($rid)));
$w->call('PUT', "records/$rid", ['data' => ['t' => 'Shop', 'n' => 'alice 2', 'm' => 'by bob']], null, 'alice');
$w->call('PUT', "records/$rid", ['data' => ['t' => 'Shop', 'n' => 'bob 2', 'm' => 'by bob']], null, 'bob');
[$st, $r] = $w->call('POST', 'history/undo', ['collection' => $cid], null, 'alice');
check('the same field changed by both: the later one stays, and the answer says so', $data($rid)['n'] === 'bob 2' && ($r['kept'] ?? 0) === 1, json_encode([$data($rid), $r]));
$new = $add($cid, ['t' => 'Added', 'n' => 'x']);
$w->call('PUT', "records/$new", ['data' => ['t' => 'Added', 'n' => 'bob wrote here']], null, 'bob');
[$st, $r] = $w->call('POST', 'history/undo', ['collection' => $cid], null, 'alice');
check('undoing an addition does not delete a record the other has worked on', ($data($new)['n'] ?? null) === 'bob wrote here' && ($r['kept'] ?? 0) === 1, json_encode([$data($new), $r]));

echo "== what somebody else changed in a collection that is then deleted\n";
$cid = $coll('Gone and back');
$rid = $add($cid, ['t' => 'Shop', 'n' => 'one']);
$w->call('POST', "collections/$cid/shares", ['recipient' => 'bob', 'recipient_type' => 'user', 'perm' => 'edit']);
$w->call('PUT', "records/$rid", ['data' => ['t' => 'Shop', 'n' => 'bob was here']], null, 'bob');
$bobs = fn () => $w->q("select collection_id c, undo_data from oc_regibase_history where user_id = 'bob' and op = 'record.update' order by id desc limit 1")[0] ?? null;
$w->call('DELETE', "collections/$cid", [], null, 'alice');
$w->call('POST', 'history/undo', [], null, 'alice');
$back = (int)$w->q('select max(id) i from oc_regibase_collections')[0]['i'];
$rid = (int)$w->q('select id from oc_regibase_records where collection_id = ?', [$back])[0]['id'];
check('belongs to it again when it is brought back', $back !== $cid && (int)$bobs()['c'] === $back && str_contains($bobs()['undo_data'], '"id":' . $rid), json_encode([$back, $bobs()]));
$w->call('DELETE', "collections/$back", [], null, 'alice');
$w->call('DELETE', 'history', [], null, 'alice');
check('and goes once nothing can bring it back', (int)$w->q('select count(*) n from oc_regibase_history where collection_id = ?', [$back])[0]['n'] === 0);
$w->call('POST', 'collections', ['name' => 'Rest', 'fields' => $fields]);
$w->req()->get(OCA\RegiBase\Listener\AccountDeletedListener::class)->forUser('alice');
$left = array_filter(array_map(fn ($t) => (int)$w->q('select count(*) n from oc_' . $t)[0]['n'], ['c' => 'regibase_collections', 'r' => 'regibase_records', 'f' => 'regibase_fields', 'v' => 'regibase_versions', 'i' => 'regibase_version_items', 's' => 'regibase_shares']));
check("an account that is deleted leaves nothing of its collections, nor of its keys", $left === [] && ($w->q("show tables like 'oc_regibase_keys'") === [] || $w->q("select * from oc_regibase_keys where user_id = 'alice'") === []), json_encode($left));

echo "== 11: a change over two collections, one of them put back\n";
$a = $coll('A');
$b = $coll('B');
$ra = $add($a, ['t' => 'a', 'n' => '1']);
$rb = $add($b, ['t' => 'b', 'n' => '1']);
$w->req('browser-cccccccc', [], 'alice')->get(AiTools::class);
$svc = $w->req('browser-cccccccc')->svc();
$svc->updateRecord('alice', $ra, ['t' => 'a', 'n' => '2'], 'ai-x');
$svc->updateRecord('alice', $rb, ['t' => 'b', 'n' => '2'], 'ai-x');
$vid = (int)$w->q('select max(id) i from oc_regibase_versions where collection_id = ?', [$a])[0]['i'];
[$st] = $w->call('POST', "collections/$a/sessions/$vid/restore");
check('A is back', $st === 200 && $data($ra)['n'] === '1', $st . ' ' . json_encode($data($ra)));
$w->call('POST', 'history/undo', ['collection' => $b]);
check('the change in B can still be undone', $data($rb)['n'] === '1', json_encode($data($rb)));

echo "== 13: a closed secret collection\n";
$s = (int)$w->call('POST', 'collections', ['name' => 'Hidden things', 'fields' => $fields, 'secret' => true, 'secret_pin' => '123456'])[1]['id'];
$add($s, ['t' => 'Hidden title']);
$open = json_encode($w->call('GET', 'history?detail=1')[1]);
$w->sess = [];
$closed = json_encode($w->call('GET', 'history?detail=1', [], 'browser-dddddddd')[1]);
check('its name and records are in the list while it is open', str_contains($open, 'Hidden title') && str_contains($open, 'Hidden things'));
check('and not once it is closed', !str_contains($closed, 'Hidden title') && !str_contains($closed, 'Hidden things'));

echo "== 14: a long history\n";
$big = $coll('Big');
$rid = $add($big, ['t' => 'x', 'n' => '0']);
$payload = OCA\RegiBase\Service\HistoryService::pack(['kind' => 'set_data', 'id' => $rid, 'data' => ['t' => 'x', 'n' => bin2hex(random_bytes(6000))]]);
for ($i = 0; $i < 3000; $i++) {
	$w->conn->executeStatement("insert into oc_regibase_history (user_id, collection_id, op, summary, undo_data, undone, created_at) values ('alice', ?, 'record.update', 'Changed: x', ?, 0, '2026-12-01T00:00:00Z')", [$big, $payload]);
}
$w->conn->reads = [];
gc_collect_cycles();
memory_reset_peak_usage();
$m0 = memory_get_usage();
[$st, $r] = $w->call('GET', "history?collection=$big");
$used = (memory_get_peak_usage() - $m0) / 1048576;
check('the whole list is still there', count($r['entries']) === 3002, (string)count($r['entries']));
check('and is read without the undo data', $used < 20 && array_filter($w->conn->reads, fn ($q) => preg_match('/select\s+(\*|.*undo_data).*regibase_history/is', $q)) === [], round($used, 1) . ' MB');
$part = $w->call('GET', "history?collection=$big&limit=50")[1]['entries'];
$next = $w->call('GET', "history?collection=$big&limit=50&before=" . $part[49]['id'])[1]['entries'];
check('it can be read in parts', count($part) === 50 && count($next) === 50 && $next[0]['id'] < $part[49]['id'] && $next[0]['id'] === $r['entries'][50]['id'], count($part) . ' ' . count($next));

finish();
