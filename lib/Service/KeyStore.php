<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

use OCA\RegiBase\AppInfo\Application;
use OCA\RegiBase\Db\CollectionEntity;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\IConfig;
use OCP\IDBConnection;

/**
 * Which key the secret values are under, and one writer at a time.
 *
 * The server never has a key; it only knows a name for each: the master key's comes from its
 * salt and verifier, a collection's own key has one made up when the key is set. A page sends
 * the name of the key it encrypted with (_key), and a secret value under another key than the
 * one in use now is refused: it could never be opened again.
 *
 * run() is the other half: everything that writes to a user's collections, and every change of
 * a key, takes the same database row first. Without it a value checked against the old key
 * could still be written just after the new one was put in place.
 */
class KeyStore {
	private const TABLE = 'regibase_keys';
	public const NONE = 'none';

	/** A transaction of run() is open (not one somebody else opened). */
	private bool $active = false;
	/** @var array<string,true> users whose row this transaction holds */
	private array $held = [];
	/** @var list<callable> */
	private array $after = [];
	/** @var list<callable> */
	private array $failed = [];
	/** @var array<string,string> user => master key name */
	private array $master = [];

	private ?string $sent = null;
	private bool $page = false;

	public function __construct(
		private IDBConnection $db,
		private IConfig $config,
		private VersionJournal $journal,
	) {
	}

	/**
	 * Run $fn in one transaction, holding the rows of these users: all of it is written, or
	 * nothing. Inside another run() it joins that one.
	 * @template T
	 * @param list<string> $uids
	 * @param callable(): T $fn
	 * @return T
	 */
	public function run(array $uids, callable $fn) {
		$uids = array_values(array_unique(array_filter(array_map('strval', $uids), static fn ($u) => $u !== '')));
		sort($uids);   // always in the same order, so that two of these cannot wait for each other
		if ($this->db->inTransaction()) {
			array_map([$this, 'lock'], $uids);
			return $fn();
		}
		$this->active = true;
		$this->held = $this->after = $this->failed = [];
		try {
			$this->db->beginTransaction();
			array_map([$this, 'lock'], $uids);
			$out = $fn();
			$this->db->commit();
		} catch (\Throwable $e) {
			try {
				if ($this->db->inTransaction()) {
					$this->db->rollBack();
				}
			} catch (\Throwable $e2) {
				// the first error is the one to report
			}
			$todo = $this->failed;
			$this->done();
			$this->journal->forget();
			self::all($todo);
			throw $e;
		}
		$todo = $this->after;
		$this->done();
		self::all($todo);
		return $out;
	}

	private function done(): void {
		$this->active = false;
		$this->held = $this->after = $this->failed = $this->master = [];
	}

	private static function all(array $todo): void {
		foreach ($todo as $f) {
			try {
				$f();
			} catch (\Throwable $e) {
				// files are best-effort, as they were: the data itself is safe
			}
		}
	}

	/** Do this once the data is written for good (files, which a rollback cannot take back). */
	public function later(callable $f): void {
		if ($this->active) {
			$this->after[] = $f;
		} else {
			$f();
		}
	}

	/** Do this if the data is not written after all (a copy of a file made for it). */
	public function onFailure(callable $f): void {
		if ($this->active) {
			$this->failed[] = $f;
		}
	}

	/**
	 * Something that may fail without costing the rest, inside the transaction: what it wrote
	 * is taken back alone. When the database gave up the whole transaction (a deadlock), the
	 * error goes on: carrying on would write one half without the other.
	 */
	public function part(callable $fn): bool {
		if (!$this->active) {
			try {
				$fn();
				return true;
			} catch (\Throwable $e) {
				return false;
			}
		}
		$this->db->executeStatement('SAVEPOINT regibase_part');
		try {
			$fn();
			$this->db->executeStatement('RELEASE SAVEPOINT regibase_part');
			return true;
		} catch (\Throwable $e) {
			try {
				$this->db->executeStatement('ROLLBACK TO SAVEPOINT regibase_part');
			} catch (\Throwable $e2) {
				throw $e;
			}
			return false;
		}
	}

	/** Hold the user's row until the transaction ends. */
	public function lock(string $uid): void {
		if ($uid === '' || isset($this->held[$uid])) {
			return;
		}
		if ($this->touch($uid) === 0) {
			$this->db->insertIgnoreConflict(self::TABLE, ['user_id' => $uid, 'collection_id' => 0, 'key_id' => null, 'gen' => 0]);
			$this->touch($uid);
		}
		if ($this->active) {
			$this->held[$uid] = true;
		}
		unset($this->master[$uid]);
	}

	/** An update takes the row on every database; "for update" does not exist on all of them. */
	private function touch(string $uid, int $add = 0): int {
		$q = $this->db->getQueryBuilder();
		return $q->update(self::TABLE)->set('gen', $q->createFunction($q->getColumnName('gen') . ' + ' . $add))
			->where($q->expr()->eq('user_id', $q->createNamedParameter($uid)))
			->andWhere($q->expr()->eq('collection_id', $q->createNamedParameter(0, IQueryBuilder::PARAM_INT)))
			->executeStatement();
	}

	/** The master key was set, changed or removed (inside run(), after the settings were written). */
	public function masterChanged(string $uid): void {
		$this->touch($uid, 1);
		unset($this->master[$uid]);
	}

	/** How often the master key was changed since the app keeps count. */
	public function changes(string $uid): int {
		return (int)($this->row($uid, 0)['gen'] ?? 0);
	}

	private function row(string $uid, int $cid): ?array {
		$q = $this->db->getQueryBuilder();
		$q->select('key_id', 'gen')->from(self::TABLE)
			->where($q->expr()->eq('user_id', $q->createNamedParameter($uid)))
			->andWhere($q->expr()->eq('collection_id', $q->createNamedParameter($cid, IQueryBuilder::PARAM_INT)));
		$r = $q->executeQuery();
		$row = $r->fetch();
		$r->closeCursor();
		return $row ?: null;
	}

	/**
	 * The key settings as they are in the database now. IConfig keeps what it read at the start
	 * of the request, which another request may have changed while this one waited for its turn.
	 * @return array<string,string>
	 */
	public function settings(string $uid): array {
		$q = $this->db->getQueryBuilder();
		$q->select('configkey', 'configvalue')->from('preferences')
			->where($q->expr()->eq('userid', $q->createNamedParameter($uid)))
			->andWhere($q->expr()->eq('appid', $q->createNamedParameter(Application::APP_ID)))
			->andWhere($q->expr()->in('configkey', $q->createNamedParameter(['enc_enabled', 'enc_salt', 'enc_verifier', 'enc_kdf_iter'], IQueryBuilder::PARAM_STR_ARRAY)));
		$r = $q->executeQuery();
		$out = ['enc_enabled' => '0', 'enc_salt' => '', 'enc_verifier' => '', 'enc_kdf_iter' => ''];
		foreach ($r->fetchAll() as $row) {
			$out[(string)$row['configkey']] = (string)$row['configvalue'];
		}
		$r->closeCursor();
		return $out;
	}

	public static function nameOf(array $s): string {
		return ($s['enc_enabled'] ?? '') === '1' && ($s['enc_salt'] ?? '') !== '' && ($s['enc_verifier'] ?? '') !== ''
			? 'm' . substr(hash('sha256', $s['enc_salt'] . '|' . $s['enc_verifier']), 0, 24) : self::NONE;
	}

	/** The name of the user's master key ("none" without one). */
	public function masterId(string $uid): string {
		return $this->master[$uid] ??= self::nameOf($this->settings($uid));
	}

	/** The name of the key a collection's secret values are under. */
	public function collectionKeyId(CollectionEntity $c): string {
		if (($c->getKeyWrap() ?? '') === '') {
			return $this->masterId((string)$c->getUserId());
		}
		$id = (string)($this->row((string)$c->getUserId(), (int)$c->getId())['key_id'] ?? '');
		return $id !== '' ? $id : 'c' . $c->getId();   // set before keys had names
	}

	/** A collection got a key of its own ($id null: a new one, or the name of the key it is a copy of). */
	public function named(string $uid, int $cid, ?string $id = null): void {
		$id ??= 'k' . bin2hex(random_bytes(12));
		$q = $this->db->getQueryBuilder();
		$n = $q->update(self::TABLE)->set('key_id', $q->createNamedParameter($id))
			->where($q->expr()->eq('user_id', $q->createNamedParameter($uid)))
			->andWhere($q->expr()->eq('collection_id', $q->createNamedParameter($cid, IQueryBuilder::PARAM_INT)))
			->executeStatement();
		if ($n === 0) {
			$this->db->insertIgnoreConflict(self::TABLE, ['user_id' => $uid, 'collection_id' => $cid, 'key_id' => $id, 'gen' => 0]);
		}
	}

	/** A collection has no key of its own any more, or is gone. */
	public function drop(int $cid): void {
		if ($cid <= 0) {
			return;
		}
		$q = $this->db->getQueryBuilder();
		$q->delete(self::TABLE)->where($q->expr()->eq('collection_id', $q->createNamedParameter($cid, IQueryBuilder::PARAM_INT)))->executeStatement();
	}

	// ---- what the page says it encrypted with ----

	/** @param ?string $key the _key of the request; $page: it comes from a RegiBase page */
	public function sent(?string $key, bool $page): void {
		$this->sent = $key !== null && $key !== '' ? $key : null;
		$this->page = $page;
	}

	/**
	 * Refuse secret values made with another key than the collection's.
	 *
	 * Only a write that changes a secret value is looked at. A page without _key is one left
	 * open since before keys had names: what it writes is right until the key is changed for
	 * the first time, and refused from then on (it says to reload). A script or another app
	 * without _key is taken at its word, as before; it reads the key settings for every run.
	 * @throws KeyChangedException
	 */
	public function check(CollectionEntity $c, array $fieldsJson, array $new, array $old = []): void {
		if ($this->sent === null && !$this->page) {
			return;
		}
		$secret = [];
		foreach ($fieldsJson as $f) {
			if (!empty($f['secret'])) {
				$secret[(string)$f['key']] = true;
			}
		}
		foreach ($new as $k => $v) {
			if (is_string($v) && $v !== '' && $v !== ($old[$k] ?? null) && (isset($secret[(string)$k]) || str_starts_with($v, 'rbenc1:'))) {
				$this->checkKey($c);
				return;
			}
		}
	}

	/** The same for something that is under the collection's key as a whole (a share's copy of it). */
	public function checkKey(CollectionEntity $c): void {
		if ($this->sent !== null ? $this->sent !== $this->collectionKeyId($c) : ($this->page && $this->changes((string)$c->getUserId()) > 0)) {
			throw new KeyChangedException('key changed');
		}
	}
}
