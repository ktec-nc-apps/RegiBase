<?php

declare(strict_types=1);

namespace OCA\RegiBase\Db;

use OCP\AppFramework\Db\QBMapper;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\IDBConnection;

/**
 * @extends QBMapper<HistoryEntity>
 */
class HistoryMapper extends QBMapper {
	public function __construct(IDBConnection $db) {
		parent::__construct($db, 'regibase_history', HistoryEntity::class);
	}

	/** @return HistoryEntity[] newest first (optionally scoped to one collection) */
	public function listForUser(string $userId, int $limit = 200, ?int $collectionId = null): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from($this->getTableName())
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)))
			->orderBy('id', 'DESC')
			->setMaxResults($limit);
		if ($collectionId !== null) {
			$qb->andWhere($qb->expr()->eq('collection_id', $qb->createNamedParameter($collectionId, IQueryBuilder::PARAM_INT)));
		}
		return $this->findEntities($qb);
	}

	/** Everything but the undo data (it can hold a whole collection). @return HistoryEntity[] newest first */
	public function listLight(string $userId, ?int $collectionId, ?int $limit, ?int $before): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('id', 'user_id', 'op', 'collection_id', 'summary', 'grp', 'undone', 'created_at')->from($this->getTableName())
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)))
			->orderBy('id', 'DESC')
			->setMaxResults($limit !== null && $limit > 0 ? min($limit, 100000) : 100000);
		if ($collectionId !== null) {
			$qb->andWhere($qb->expr()->eq('collection_id', $qb->createNamedParameter($collectionId, IQueryBuilder::PARAM_INT)));
		}
		if ($before !== null) {
			$qb->andWhere($qb->expr()->lt('id', $qb->createNamedParameter($before, IQueryBuilder::PARAM_INT)));
		}
		return $this->findEntities($qb);
	}

	/** @param list<int> $ids @return HistoryEntity[] newest first */
	public function byIds(string $userId, array $ids): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from($this->getTableName())
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)))
			->andWhere($qb->expr()->in('id', $qb->createNamedParameter($ids, IQueryBuilder::PARAM_INT_ARRAY)))
			->orderBy('id', 'DESC');
		return $this->findEntities($qb);
	}

	/** @return list<int> newest first */
	public function idsOf(string $userId, ?string $op, bool $activeOnly, ?int $collectionId = null): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('id')->from($this->getTableName())
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)))
			->orderBy('id', 'DESC');
		if ($op !== null) {
			$qb->andWhere($qb->expr()->eq('op', $qb->createNamedParameter($op)));
		}
		if ($activeOnly) {
			$qb->andWhere($this->active($qb));
		}
		if ($collectionId !== null) {
			$qb->andWhere($qb->expr()->eq('collection_id', $qb->createNamedParameter($collectionId, IQueryBuilder::PARAM_INT)));
		}
		$r = $qb->executeQuery();
		$ids = array_map('intval', array_column($r->fetchAll(), 'id'));
		$r->closeCursor();
		return $ids;
	}

	/** Everybody's entries of a collection. @return list<int> */
	public function idsIn(int $collectionId): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('id')->from($this->getTableName())
			->where($qb->expr()->eq('collection_id', $qb->createNamedParameter($collectionId, IQueryBuilder::PARAM_INT)));
		$r = $qb->executeQuery();
		$ids = array_map('intval', array_column($r->fetchAll(), 'id'));
		$r->closeCursor();
		return $ids;
	}

	public function one(int $id): ?HistoryEntity {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from($this->getTableName())->where($qb->expr()->eq('id', $qb->createNamedParameter($id, IQueryBuilder::PARAM_INT)));
		return $this->findEntities($qb)[0] ?? null;
	}

	private function active(IQueryBuilder $qb) {
		return $qb->expr()->orX(
			$qb->expr()->isNull('undone'),
			$qb->expr()->eq('undone', $qb->createNamedParameter(false, IQueryBuilder::PARAM_BOOL))
		);
	}

	/** Changes others made in a collection after an entry, not undone, oldest first. @return HistoryEntity[] */
	public function laterByOthers(int $collectionId, int $entryId, string $userId): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from($this->getTableName())
			->where($qb->expr()->eq('collection_id', $qb->createNamedParameter($collectionId, IQueryBuilder::PARAM_INT)))
			->andWhere($qb->expr()->gt('id', $qb->createNamedParameter($entryId, IQueryBuilder::PARAM_INT)))
			->andWhere($qb->expr()->neq('user_id', $qb->createNamedParameter($userId)))
			->andWhere($this->active($qb))
			->orderBy('id', 'ASC');
		return $this->findEntities($qb);
	}

	public function emptyForCollection(int $collectionId, string $payload): void {
		$qb = $this->db->getQueryBuilder();
		$qb->update($this->getTableName())->set('undo_data', $qb->createNamedParameter($payload))
			->where($qb->expr()->eq('collection_id', $qb->createNamedParameter($collectionId, IQueryBuilder::PARAM_INT)))
			->executeStatement();
	}

	/**
	 * The newest not-yet-undone entry (optionally within one collection), or null.
	 * @param list<int> $without collections to pass over  @param ?int $before only entries older than this one
	 */
	public function latestActive(string $userId, ?int $collectionId = null, array $without = [], ?int $before = null): ?HistoryEntity {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from($this->getTableName())
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)))
			->andWhere($qb->expr()->orX(
				$qb->expr()->isNull('undone'),
				$qb->expr()->eq('undone', $qb->createNamedParameter(false, IQueryBuilder::PARAM_BOOL))
			))
			->orderBy('id', 'DESC')
			->setMaxResults(1);
		if ($without !== []) {
			$qb->andWhere($qb->expr()->orX($qb->expr()->isNull('collection_id'),
				$qb->expr()->notIn('collection_id', $qb->createNamedParameter($without, IQueryBuilder::PARAM_INT_ARRAY))));
		}
		if ($before !== null) {
			$qb->andWhere($qb->expr()->lt('id', $qb->createNamedParameter($before, IQueryBuilder::PARAM_INT)));
		}
		if ($collectionId !== null) {
			$qb->andWhere($qb->expr()->eq('collection_id', $qb->createNamedParameter($collectionId, IQueryBuilder::PARAM_INT)));
		}
		$rows = $this->findEntities($qb);
		return $rows[0] ?? null;
	}

	/** All not-yet-undone entries of one group, newest first. */
	public function activeGroup(string $userId, string $grp): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from($this->getTableName())
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)))
			->andWhere($qb->expr()->eq('grp', $qb->createNamedParameter($grp)))
			->andWhere($qb->expr()->orX(
				$qb->expr()->isNull('undone'),
				$qb->expr()->eq('undone', $qb->createNamedParameter(false, IQueryBuilder::PARAM_BOOL))
			))
			->orderBy('id', 'DESC');
		return $this->findEntities($qb);
	}

	public function countActive(string $userId): int {
		$qb = $this->db->getQueryBuilder();
		$qb->select($qb->func()->count('*'))->from($this->getTableName())
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)))
			->andWhere($qb->expr()->orX(
				$qb->expr()->isNull('undone'),
				$qb->expr()->eq('undone', $qb->createNamedParameter(false, IQueryBuilder::PARAM_BOOL))
			));
		$r = $qb->executeQuery();
		$v = (int)$r->fetchOne();
		$r->closeCursor();
		return $v;
	}

	/** Delete the oldest rows so at most $keep remain for the user. */
	public function pruneToLimit(string $userId, int $keep): void {
		$qb = $this->db->getQueryBuilder();
		$qb->select('id')->from($this->getTableName())
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)))
			->orderBy('id', 'DESC')
			->setFirstResult(max(0, $keep))
			->setMaxResults(100000);
		$r = $qb->executeQuery();
		$ids = array_map('intval', array_column($r->fetchAll(), 'id'));
		$r->closeCursor();
		if (!$ids) {
			return;
		}
		$del = $this->db->getQueryBuilder();
		$del->delete($this->getTableName())
			->where($del->expr()->in('id', $del->createNamedParameter($ids, IQueryBuilder::PARAM_INT_ARRAY)));
		$del->executeStatement();
	}

	public function deleteAllForUser(string $userId, ?int $collectionId = null): void {
		$qb = $this->db->getQueryBuilder();
		$qb->delete($this->getTableName())
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)));
		if ($collectionId !== null) {
			$qb->andWhere($qb->expr()->eq('collection_id', $qb->createNamedParameter($collectionId, IQueryBuilder::PARAM_INT)));
		}
		$qb->executeStatement();
	}

	/** Every snapshot of a collection, whoever made it, and the ones grouped with them elsewhere. */
	public function deleteForCollection(int $collectionId): void {
		// A move is kept in both collections as one group, and only one of the two
		// carries the undo. Left in the other collection, it would undo a move the
		// version already put back, and bring the records back a second time. Only moves:
		// other groups are named by the page, and the same name can come up again in another
		// collection, whose history is no business of this one.
		$g = $this->db->getQueryBuilder();
		$g->selectDistinct('grp')->from($this->getTableName())
			->where($g->expr()->eq('collection_id', $g->createNamedParameter($collectionId, IQueryBuilder::PARAM_INT)))
			->andWhere($g->expr()->like('grp', $g->createNamedParameter('xfer-%')));
		$r = $g->executeQuery();
		$grps = array_values(array_filter(array_column($r->fetchAll(), 'grp'), fn ($x) => (string)$x !== ''));
		$r->closeCursor();
		if ($grps) {
			$d = $this->db->getQueryBuilder();
			$d->delete($this->getTableName())
				->where($d->expr()->in('grp', $d->createNamedParameter($grps, IQueryBuilder::PARAM_STR_ARRAY)));
			$d->executeStatement();
		}
		$qb = $this->db->getQueryBuilder();
		$qb->delete($this->getTableName())
			->where($qb->expr()->eq('collection_id', $qb->createNamedParameter($collectionId, IQueryBuilder::PARAM_INT)));
		$qb->executeStatement();
	}
}
