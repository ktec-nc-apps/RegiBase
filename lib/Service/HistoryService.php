<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

use OCA\RegiBase\AppInfo\Application;
use OCA\RegiBase\Db\HistoryEntity;
use OCA\RegiBase\Db\HistoryMapper;
use OCP\IConfig;

/**
 * Records an inverse ("undo") payload for every data-mutating operation and
 * serves the change-history / undo API. Retention is bounded per user by the
 * configurable `undo_limit` (default 100). Payloads are stored as JSON, gzipped
 * when large. The actual reversal is performed by RegiBaseService::undo(), which
 * owns the mappers needed to re-apply state.
 */
class HistoryService {
	public const DEFAULT_LIMIT = 100;
	private const MAX_LIMIT = 1000;
	private const GZIP_OVER = 8192; // bytes of JSON above which we gzip+base64

	public function __construct(
		private HistoryMapper $mapper,
		private IConfig $config,
	) {
	}

	public function getLimit(string $userId): int {
		$v = (int)$this->config->getUserValue($userId, Application::APP_ID, 'undo_limit', (string)self::DEFAULT_LIMIT);
		if ($v < 0) {
			$v = 0;
		}
		if ($v > self::MAX_LIMIT) {
			$v = self::MAX_LIMIT;
		}
		return $v;
	}

	public function setLimit(string $userId, int $n): int {
		$n = max(0, min(self::MAX_LIMIT, $n));
		// Only the setting is stored: all history is kept (owner, 2026-09-29), so saving
		// the settings must not delete any of it.
		$this->config->setUserValue($userId, Application::APP_ID, 'undo_limit', (string)$n);
		return $n;
	}

	/** Append one inverse entry. */
	public function record(string $userId, string $op, ?int $collectionId, string $summary, array $undo, ?string $grp = null): void {
		// Every change and deletion in a collection is kept (owner, 2026-09-29): a
		// count limit shared by all collections let one saved form of 29 records
		// push a move out of another collection before anyone could undo it. They
		// go when the collection is put back to an earlier version.
		$e = new HistoryEntity();
		$e->setUserId($userId);
		$e->setOp($op);
		$e->setCollectionId($collectionId);
		$e->setSummary(mb_substr($summary, 0, 255));
		$e->setGrp($grp);
		$e->setUndoData(self::pack($undo));
		$e->setUndone(false);
		$e->setCreatedAt(gmdate('Y-m-d\TH:i:s\Z'));
		$this->mapper->insert($e);
	}

	/** @return array<int,array> history rows (json) newest first, optionally scoped to one collection */
	public function listForUser(string $userId, ?int $collectionId = null): array {
		return array_map(fn (HistoryEntity $h) => $h->jsonSerialize(), $this->mapper->listForUser($userId, 100000, $collectionId));
	}

	/** The rows without their undo data, newest first; $before: only those older than this one. @return HistoryEntity[] */
	public function listLight(string $userId, ?int $collectionId = null, ?int $limit = null, ?int $before = null): array {
		return $this->mapper->listLight($userId, $collectionId, $limit, $before);
	}

	/** @return HistoryEntity[] these entries of the user's, undo data and all */
	public function byIds(string $userId, array $ids): array {
		return $ids === [] ? [] : $this->mapper->byIds($userId, $ids);
	}

	/** Whole entries, newest first (all of them at once: see listLight()). @return HistoryEntity[] */
	public function listEntitiesForUser(string $userId, ?int $collectionId = null): array {
		return $this->mapper->listForUser($userId, 100000, $collectionId);
	}

	/** Deletions of collections not undone yet, newest first, one at a time. @return iterable<HistoryEntity> */
	public function pendingDeletions(string $userId): iterable {
		foreach ($this->mapper->idsOf($userId, 'collection.delete', true) as $id) {
			yield from $this->mapper->byIds($userId, [$id]);
		}
	}

	/** The collection of the next change to undo, without reading the change. */
	public function nextCollection(string $userId, array $without = []): ?int {
		$h = $this->mapper->latestActive($userId, null, $without);
		return $h !== null && $h->getCollectionId() !== null ? (int)$h->getCollectionId() : null;
	}

	/**
	 * Changes of a record (null: anything in the collection) made after $entryId by somebody
	 * else and not undone since, oldest first.
	 * @return list<array{data: ?array, keys: ?list<string>}> data: what the record was before that
	 *         change; null with keys when only a mark of it is left
	 */
	public function changedByOthers(int $collectionId, int $entryId, string $userId, ?int $recordId): array {
		$out = [];
		foreach ($this->mapper->laterByOthers($collectionId, $entryId, $userId) as $h) {
			$p = $this->decode($h);
			$kind = $p['kind'] ?? '';
			if ($recordId === null) {
				$out[] = ['data' => null, 'keys' => null];
				break;
			}
			if ((int)($p['id'] ?? 0) === $recordId && ($kind === 'set_data' || $kind === 'mark')) {
				$out[] = ['data' => $kind === 'set_data' && is_array($p['data'] ?? null) ? $p['data'] : null,
					'keys' => is_array($p['keys'] ?? null) ? $p['keys'] : null];
			}
		}
		return $out;
	}

	/**
	 * Those of $ids (as keys) that a change in the collection still waiting to be undone, whoever
	 * made it, has as a value somewhere: an attachment it can bring back.
	 */
	public function stillNamed(int $collectionId, array $ids): array {
		$out = [];
		foreach ($ids === [] ? [] : $this->mapper->idsIn($collectionId) as $id) {
			$h = $this->mapper->one($id);
			if ($h === null || $h->getUndone()) {
				continue;
			}
			$p = $this->decode($h);
			array_walk_recursive($p, static function ($v) use ($ids, &$out): void {
				if ((is_string($v) || is_int($v)) && isset($ids[$v])) {
					$out[$v] = true;
				}
			});
		}
		return $out;
	}

	/**
	 * Before the user's history is cleared: of their changes in other people's collections a
	 * mark stays (which record, which fields; no value), under nobody's name. Undo by the
	 * others needs it, or it would write over those changes without a word.
	 */
	public function leaveMarks(string $userId, ?int $collectionId, array $ownIds): void {
		if ($collectionId !== null && in_array($collectionId, $ownIds, true)) {
			return;
		}
		$own = array_flip($ownIds);
		foreach ($this->mapper->idsOf($userId, null, true, $collectionId) as $id) {
			foreach ($this->mapper->byIds($userId, [$id]) as $h) {
				$p = $this->decode($h);
				if ($h->getCollectionId() === null || isset($own[(int)$h->getCollectionId()])
					|| !in_array($p['kind'] ?? '', ['set_data', 'del_record', 'del_many'], true)) {
					continue;
				}
				$h->setUserId('');
				$h->setSummary('');
				$h->setGrp(null);
				$h->setUndoData(self::pack(['kind' => 'mark', 'id' => (int)($p['id'] ?? 0)]
					+ (is_array($p['after'] ?? null) ? ['keys' => array_map('strval', array_keys($p['after']))] : [])));
				$this->mapper->update($h);
			}
		}
	}

	/** A collection is gone for good: its changes keep no values any more. */
	public function emptyCollection(int $collectionId): void {
		$this->mapper->emptyForCollection($collectionId, self::pack(['kind' => 'none']));
	}

	public function clearCollection(int $collectionId): void {
		$this->mapper->deleteForCollection($collectionId);
	}

	public function clearForUser(string $userId, ?int $collectionId = null): void {
		// A collection the user deleted can come back only by the entry that goes now: what
		// others changed in it goes too, or its values would stay under a key nobody knows of.
		foreach ($this->mapper->idsOf($userId, 'collection.delete', false, $collectionId) as $id) {
			$h = $this->mapper->one($id);
			$old = $h !== null && !$h->getUndone() ? (int)($this->decode($h)['dump']['settings']['id'] ?? 0) : 0;
			if ($old > 0) {
				$this->mapper->deleteForCollection($old);
			}
		}
		$this->mapper->deleteAllForUser($userId, $collectionId);
	}

	public function activeCount(string $userId): int {
		return $this->mapper->countActive($userId);
	}

	/**
	 * The next batch to undo: the newest not-undone entry, and — if it belongs to
	 * a group — every not-undone sibling of that group, newest first (so callers
	 * apply the inverses in reverse chronological order).
	 * @return HistoryEntity[]
	 */
	public function nextUndoBatch(string $userId, ?int $collectionId = null, array $without = [], ?int $before = null): array {
		$latest = $this->mapper->latestActive($userId, $collectionId, $without, $before);
		if ($latest === null) {
			return [];
		}
		$grp = $latest->getGrp();
		if ($grp !== null && $grp !== '') {
			return $this->mapper->activeGroup($userId, $grp);
		}
		return [$latest];
	}

	/**
	 * A deleted collection brought back by undo has a new id, and so have its records:
	 * point the changes still waiting to be undone at the new ids, and everybody's changes in
	 * the collection with them (left at the old id, nobody could tell whose key they are under).
	 * @param array<int,int> $recMap old record id => new record id
	 */
	public function remapPending(string $userId, int $oldCid, int $newCid, array $recMap): void {
		$rid = static fn ($id) => $recMap[(int)$id] ?? $id;
		$walk = static function ($v) use (&$walk, $oldCid, $newCid) {
			if (!is_array($v)) {
				return $v;
			}
			foreach ($v as $k => $x) {
				if ($k === 'collectionId' && (int)$x === $oldCid) {
					$v[$k] = $newCid;
				} elseif (is_array($x)) {
					$v[$k] = $walk($x);
				}
			}
			return $v;
		};
		foreach (array_unique(array_merge($this->mapper->idsOf($userId, null, true), $this->mapper->idsIn($oldCid))) as $id) {
			$e = $this->mapper->one($id);
			if ($e === null) {
				continue;
			}
			$p = $walk($this->decode($e));
			switch ($p['kind'] ?? '') {
				case 'del_collection':
				case 'restore_collection':
					if ((int)($p['id'] ?? 0) === $oldCid) {
						$p['id'] = $newCid;
					}
					break;
				case 'del_record':
				case 'set_data':
				case 'mark':
					if (isset($p['id'])) {
						$p['id'] = $rid($p['id']);
					}
					break;
				case 'del_many':
					$p['ids'] = array_map($rid, is_array($p['ids'] ?? null) ? $p['ids'] : []);
					break;
				case 'reorder':
					$p['orders'] = array_map(static fn ($o) => is_array($o) && isset($o[0]) ? [$rid($o[0])] + $o : $o, is_array($p['orders'] ?? null) ? $p['orders'] : []);
					break;
				case 'undo_transfer':
					$p['createdIds'] = array_map($rid, is_array($p['createdIds'] ?? null) ? $p['createdIds'] : []);
					break;
			}
			$e->setUndoData(self::pack($p));
			if ((int)$e->getCollectionId() === $oldCid) {
				$e->setCollectionId($newCid);
			}
			$this->mapper->update($e);
		}
	}

	/** The entry as it is stored now (after remapPending() changed it). */
	public function reload(string $userId, HistoryEntity $e): HistoryEntity {
		return $this->mapper->byIds($userId, [(int)$e->getId()])[0] ?? $e;
	}

	public function markUndone(HistoryEntity $e): void {
		$e->setUndone(true);
		$this->mapper->update($e);
	}

	public function decode(HistoryEntity $e): array {
		return self::unpack((string)$e->getUndoData());
	}

	/** The payload of a stored undo_data value (plain JSON, or "gz:" + base64 of compressed JSON). */
	public static function unpack(string $raw): array {
		if ($raw === '') {
			return [];
		}
		if (str_starts_with($raw, 'gz:')) {
			$bin = base64_decode(substr($raw, 3), true);
			$json = $bin !== false ? @gzuncompress($bin) : false;
			$raw = $json !== false ? $json : '';
		}
		$d = json_decode($raw, true);
		return is_array($d) ? $d : [];
	}

	/** A payload as it is stored: compressed when large. */
	public static function pack(array $undo): string {
		$json = json_encode($undo, JSON_UNESCAPED_UNICODE);
		if ($json === false) {
			$json = '{}';
		}
		if (strlen($json) > self::GZIP_OVER) {
			$gz = gzcompress($json, 6);
			if ($gz !== false) {
				return 'gz:' . base64_encode($gz);
			}
		}
		return $json;
	}
}
