<?php
/**
 * Regression tests for the undo history.
 *
 *   - a master key change reaches history entries that are stored compressed ("gz:");
 *   - saving the settings stores the history setting and deletes no history.
 *
 * Run: php tests/history_kept_test.php
 */
declare(strict_types=1);
require __DIR__ . '/boot.php';
require __DIR__ . '/memdb.php';

use OCA\RegiBase\Service\HistoryService;
use OCA\RegiBase\Service\SecretSweep;
use OCP\DB\QueryBuilder\IExpressionBuilder;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\DB\IResult;
use OCP\IDBConnection;

/** A database that answers each query by the table it selects from. */
function sweepDb(array $tables): object {
	return stub(IDBConnection::class, ['getQueryBuilder' => static function () use ($tables) {
		$from = null;
		$qb = null;
		$self = static function () use (&$qb) { return $qb; };
		$qb = stub(IQueryBuilder::class, [
			'select' => $self, 'leftJoin' => $self, 'innerJoin' => $self, 'where' => $self, 'andWhere' => $self,
			'from' => static function ($t) use (&$from, &$qb) { $from = $t; return $qb; },
			'expr' => static fn () => stub(IExpressionBuilder::class, ['eq' => static fn () => '', 'in' => static fn () => '']),
			'createNamedParameter' => static fn ($v) => ':p',
			'executeQuery' => static function () use (&$from, $tables) {
				return stub(IResult::class, ['fetchAll' => static fn () => $tables[$from] ?? []]);
			},
		]);
		return $qb;
	}]);
}

attempt('a key change reaches compressed history entries', function (): void {
	$old = 'rbenc1:aaaa:' . str_repeat('A', 40);
	$records = [];
	for ($i = 0; $i < 200; $i++) {
		$records[] = ['collectionId' => 1, 'data' => ['pw' => $old, 'note' => str_repeat('x', 80)], 'sort' => $i];
	}
	$payload = ['kind' => 'reinsert_many', 'records' => $records];
	$stored = 'gz:' . base64_encode((string)gzcompress((string)json_encode($payload)));
	$sweep = new SecretSweep(sweepDb([
		'regibase_collections' => [['id' => 1, 'field_key' => 'pw', 'secret' => 1], ['id' => 1, 'field_key' => 'note', 'secret' => 0]],
		'regibase_history' => [['id' => 7, 'user_id' => 'alice', 'collection_id' => 1, 'undo_data' => $stored]],
	]));
	$got = $sweep->collect('alice')['hist'];
	check('every record in it is listed', count($got) === 200, (string)count($got));
	if (!$got) {
		return;
	}
	$new = 'rbenc1:bbbb:' . str_repeat('B', 40);
	$plan = $sweep->plan('alice', [], array_map(fn ($h) => ['ref' => $h['ref'], 'data' => ['pw' => $new]], $got), []);
	$written = (string)($plan[0][3] ?? '');
	check('written back compressed', str_starts_with($written, 'gz:'), substr($written, 0, 20));
	$p = HistoryService::unpack($written);
	check('with the new values', ($p['records'][199]['data']['pw'] ?? '') === $new && ($p['records'][0]['data']['pw'] ?? '') === $new);
	check('and the rest as it was', ($p['records'][5]['data']['note'] ?? '') === str_repeat('x', 80) && ($p['records'][5]['sort'] ?? null) === 5);
});

class CountingHistory extends MemHistory {
	public int $pruned = 0;
	public function pruneToLimit(string $userId, int $keep): void { $this->pruned++; }
}

attempt('saving the history setting deletes no history', function (): void {
	$w = world();
	$m = (new ReflectionClass(CountingHistory::class))->newInstanceWithoutConstructor();
	$m->t = $w->hist;
	$h = build(HistoryService::class, ['mapper' => $m, 'config' => $w->config]);
	check('the setting is stored', $h->setLimit('alice', 100) === 100 && $h->getLimit('alice') === 100);
	check('and nothing is pruned', $m->pruned === 0, (string)$m->pruned);
});

finish();
