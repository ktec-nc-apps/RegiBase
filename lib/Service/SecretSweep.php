<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\IDBConnection;

/**
 * Secret values kept outside the records themselves: in the numbered versions beside each
 * record, in the versions by session (what a record was before a session first touched it)
 * and in the undo history. A master key change (set, change, remove) has to reach them too,
 * or the history keeps plain text after encryption is switched on, and an undo or a version
 * restore after a key change writes back values nobody can open (review P9, K12). The
 * versions by session were left out, and putting one back brought the old values back
 * (review).
 *
 * The page does the cryptography; this lists what it has to transform and writes the result
 * back. A value is included when its field is secret, or when it is encrypted whatever the
 * field is now (a field whose secret mark was taken off still holds ciphertext).
 */
class SecretSweep {
	private const ENC = 'rbenc1:';
	/** A version-by-session item is listed among `vers` under this prefix ("i<item id>"); a numbered version by its plain id. */
	private const ITEM = 'i';

	/** @var array<int, list<array>> collection id => its fields */
	private array $fieldCache = [];

	public function __construct(private IDBConnection $db) {
	}

	/**
	 * Everything the page has to transform for a key change, records and all, with a stamp of
	 * it. write() is only done when the stamp still fits: a value saved in between would stay
	 * under the old key, and nobody would notice until it had to be opened.
	 *
	 * @param ?int $only one collection of the user's (its own key, or encrypting what is in it)
	 * @param bool $fresh nothing at all unless a record holds a secret value that is not encrypted:
	 *        asked for whenever a collection is opened, so the history is not read for nothing
	 * @return array{items: list<array>, vers: list<array>, hist: list<array>, wraps: array<string,string>}
	 */
	public function owned(string $uid, ?int $only = null, bool $fresh = false): array {
		$map = $this->ownedKeys($uid);
		if ($only !== null) {
			$map = array_intersect_key($map, [$only => 1]);
		}
		$items = [];
		$plain = false;
		foreach ($map as $cid => $keys) {
			foreach ($this->recordRows($cid) as $row) {
				$data = json_decode((string)($row['data'] ?: '{}'), true);
				$picked = is_array($data) ? self::pick($data, $keys) : [];
				if ($picked) {
					$items[] = ['id' => (int)$row['id'], 'rec' => (int)$row['id'], 'collection' => $cid, 'data' => $picked];
					foreach ($picked as $v) {
						$plain = $plain || !str_starts_with($v, self::ENC);
					}
				}
			}
		}
		if ($fresh && !$plain) {
			return ['items' => [], 'vers' => [], 'hist' => [], 'wraps' => []];
		}
		$out = ['items' => $items] + $this->collect($uid, $only);
		foreach ($this->wraps($uid) as $cid => $w) {
			if ($only === null || $only === $cid) {
				$out['wraps'][(string)$cid] = $w;
			}
		}
		return $out;
	}

	public static function stamp(array $owned, string $keyId): string {
		return hash('sha256', $keyId . "\0" . json_encode([$owned['items'], $owned['vers'], $owned['hist'], $owned['wraps']]));
	}

	/** @return array<int,string> collection id => its own key, wrapped */
	private function wraps(string $uid): array {
		$q = $this->db->getQueryBuilder();
		$q->select('id', 'key_wrap')->from('regibase_collections')
			->where($q->expr()->eq('user_id', $q->createNamedParameter($uid)))
			->andWhere($q->expr()->isNotNull('key_wrap'));
		$out = [];
		foreach ($q->executeQuery()->fetchAll() as $row) {
			if ((string)$row['key_wrap'] !== '') {
				$out[(int)$row['id']] = (string)$row['key_wrap'];
			}
		}
		return $out;
	}

	private function recordRows(int $cid): array {
		$q = $this->db->getQueryBuilder();
		$q->select('id', 'data', 'reading')->from('regibase_records')
			->where($q->expr()->eq('collection_id', $q->createNamedParameter($cid, IQueryBuilder::PARAM_INT)))->orderBy('id');
		return $q->executeQuery()->fetchAll();
	}

	/** @return list<array{key: string, secret: bool, is_title: bool}> */
	private function fieldsOf(int $cid): array {
		if (!isset($this->fieldCache[$cid])) {
			$q = $this->db->getQueryBuilder();
			$q->select('field_key', 'secret', 'is_title')->from('regibase_fields')
				->where($q->expr()->eq('collection_id', $q->createNamedParameter($cid, IQueryBuilder::PARAM_INT)))
				->orderBy('sort')->addOrderBy('id');
			$this->fieldCache[$cid] = array_map(static fn ($f) => ['key' => (string)$f['field_key'], 'secret' => (bool)$f['secret'], 'is_title' => (bool)$f['is_title']], $q->executeQuery()->fetchAll());
		}
		return $this->fieldCache[$cid];
	}

	/** The record rows of a key change, like plan(). @param list<array{id: int, data: array}> $items */
	public function planItems(string $uid, array $items): array {
		$map = $this->ownedKeys($uid);
		$out = [];
		foreach ($items as $it) {
			$id = (int)($it['id'] ?? 0);
			$q = $this->db->getQueryBuilder();
			$q->select('id', 'collection_id', 'data')->from('regibase_records')->where($q->expr()->eq('id', $q->createNamedParameter($id, IQueryBuilder::PARAM_INT)));
			$row = $q->executeQuery()->fetch();
			if (!$row || !isset($map[(int)$row['collection_id']]) || !is_array($it['data'] ?? null)) {
				throw new \InvalidArgumentException('Bad record: ' . $id);
			}
			$cur = json_decode((string)($row['data'] ?: '{}'), true);
			$new = $this->merge(is_array($cur) ? $cur : [], $it['data'], $map[(int)$row['collection_id']]);
			$out[] = ['regibase_records', 'data', $id, json_encode($new ?: new \stdClass(), JSON_UNESCAPED_UNICODE)];
		}
		return $out;
	}

	/**
	 * Make the stored readings of these collections again: of the records, and of what their
	 * versions keep. Only collections with a secret field are looked at, and only a reading
	 * that is not what it should be is written.
	 * @param ?list<int> $cids null: every collection of the user
	 */
	public function readings(string $uid, ?array $cids = null): int {
		$this->fieldCache = [];
		$map = array_filter($this->ownedKeys($uid));
		if ($cids !== null) {
			$map = array_intersect_key($map, array_flip($cids));
		}
		$plan = [];
		foreach (array_keys($map) as $cid) {
			$fields = $this->fieldsOf($cid);
			$fix = static function (?string $has, array $data) use ($fields): ?string {
				$want = Reading::of($fields, $data);
				// nothing to name it by: the "(untitled)" it was given stays, a value does not
				return $has === null || $has === $want || ($want === '' && self::nameless($has)) ? null : $want;
			};
			foreach ($this->recordRows($cid) as $row) {
				$r = $fix($row['reading'], json_decode((string)($row['data'] ?: '{}'), true) ?: []);
				if ($r !== null) {
					$plan[] = ['regibase_records', 'reading', (int)$row['id'], $r];
				}
			}
			foreach ($this->versionRows([$cid]) as $row) {
				$snap = json_decode((string)$row['data'], true);
				$r = is_array($snap) && isset($snap['reading']) ? $fix((string)$snap['reading'], is_array($snap['data'] ?? null) ? $snap['data'] : []) : null;
				if ($r !== null) {
					$plan[] = ['regibase_rec_vers', 'data', (int)$row['id'], json_encode(['reading' => $r] + $snap, JSON_UNESCAPED_UNICODE)];
				}
			}
			foreach ($this->itemRows([$cid]) as $row) {
				$pre = json_decode((string)$row['data'], true);
				$r = is_array($pre) && isset($pre['reading']) ? $fix((string)$pre['reading'], self::itemData((string)$row['data'])) : null;
				if ($r !== null) {
					$plan[] = ['regibase_version_items', 'data', (int)$row['id'], json_encode(['reading' => $r] + $pre, JSON_UNESCAPED_UNICODE)];
				}
			}
		}
		$this->write($plan);
		return count($plan);
	}

	/** "(untitled)" in whatever language it was made: in brackets, as every translation has it. */
	private static function nameless(string $reading): bool {
		return $reading === '' || preg_match('/^[(（\[【].*[)）\]】]$/u', $reading) === 1;
	}

	/**
	 * Fields of a collection have just become secret. What they held is still written out in the
	 * snapshot list (the small view of each change, and the title in its summary): it is taken
	 * out there. The values themselves, which undo needs, stay for the page to encrypt.
	 * @param list<string> $keys
	 * @param callable(string): ?string $summary the summary for an operation without a title, null to leave it
	 */
	public function madeSecret(int $cid, array $keys, bool $inTitle, callable $summary): void {
		if ($keys === []) {
			return;
		}
		$q = $this->db->getQueryBuilder();
		$q->select('id')->from('regibase_history')->where($q->expr()->eq('collection_id', $q->createNamedParameter($cid, IQueryBuilder::PARAM_INT)));
		foreach (array_chunk(array_map('intval', $q->executeQuery()->fetchAll(\PDO::FETCH_COLUMN)), 200) as $ids) {
			foreach ($this->historyByIds($ids, ['op', 'summary']) as $row) {
				$p = HistoryService::unpack((string)$row['undo_data']);
				$v = is_array($p['view'] ?? null) ? $p['view'] : null;
				$changed = false;
				if ($v !== null) {
					$mine = static fn ($k) => in_array((string)$k, $keys, true);
					$titles = static fn (array $t): array => array_values(array_filter($t, static fn ($x) => !is_array($x) || !$mine($x[0] ?? '')));
					$was = $v;
					if (is_array($v['f'] ?? null)) {
						$v['f'] = array_values(array_filter($v['f'], static fn ($x) => !is_array($x) || !$mine($x['k'] ?? '')));
					}
					if (is_array($v['c'] ?? null)) {
						$v['c'] = array_map(static fn ($x) => is_array($x) && $mine($x['k'] ?? '') ? array_intersect_key($x, ['k' => 1, 'l' => 1]) + ['s' => 1] : $x, $v['c']);
					}
					if (is_array($v['t'] ?? null)) {
						$v['t'] = $titles($v['t']);
					}
					if (is_array($v['ts'] ?? null)) {
						$v['ts'] = array_map(static fn ($t) => is_array($t) ? $titles($t) : [], $v['ts']);
					}
					$changed = $v !== $was;
					$p['view'] = $v;
				}
				$s = $inTitle ? $summary((string)$row['op']) : null;
				if ($changed || $s !== null) {
					$u = $this->db->getQueryBuilder();
					$u->update('regibase_history')->set('undo_data', $u->createNamedParameter($changed ? HistoryService::pack($p) : (string)$row['undo_data']));
					if ($s !== null) {
						$u->set('summary', $u->createNamedParameter(mb_substr($s, 0, 255)));
					}
					$u->where($u->expr()->eq('id', $u->createNamedParameter((int)$row['id'], IQueryBuilder::PARAM_INT)))->executeStatement();
				}
			}
		}
	}

	/** Whether any record of the collection still holds ciphertext under $key. */
	public function hasCiphertext(int $cid, string $key): bool {
		foreach ($this->recordRows($cid) as $row) {
			$d = json_decode((string)($row['data'] ?: '{}'), true);
			if (is_string($d[$key] ?? null) && str_starts_with($d[$key], self::ENC)) {
				return true;
			}
		}
		return false;
	}

	/** @return array<int, list<string>> every collection the user owns -> its secret field keys (maybe none) */
	public function ownedKeys(string $uid): array {
		$q = $this->db->getQueryBuilder();
		$q->select('c.id', 'f.field_key', 'f.secret')->from('regibase_collections', 'c')
			->leftJoin('c', 'regibase_fields', 'f', $q->expr()->eq('f.collection_id', 'c.id'))
			->where($q->expr()->eq('c.user_id', $q->createNamedParameter($uid)));
		$map = [];
		foreach ($q->executeQuery()->fetchAll() as $row) {
			$cid = (int)$row['id'];
			$map[$cid] ??= [];
			if (!empty($row['secret']) && $row['field_key'] !== null) {
				$map[$cid][] = (string)$row['field_key'];
			}
		}
		return $map;
	}

	/**
	 * The values of $data a key change must see, as text. A number field keeps numbers: left out
	 * here, a PIN in a field made secret stayed readable with a master key set, and nobody was told.
	 */
	public static function pick(array $data, array $keys): array {
		$out = [];
		foreach ($data as $k => $v) {
			if (is_int($v) || is_float($v)) {
				$v = (string)json_encode($v);   // every digit, whatever "precision" is set to
			}
			if (is_string($v) && $v !== '' && (in_array((string)$k, $keys, true) || str_starts_with($v, self::ENC))) {
				$out[(string)$k] = $v;
			}
		}
		return $out;
	}

	/** Whether $key of $current may be written by a key change. */
	public static function mayWrite(array $current, string $key, array $keys): bool {
		return in_array($key, $keys, true) || (is_string($current[$key] ?? null) && str_starts_with($current[$key], self::ENC));
	}

	/**
	 * @return array{vers: list<array>, hist: list<array>, wraps: array<string, string>}
	 *   vers: {ref: version id, or "i<item id>" for a version-by-session item, collection, data};
	 *   hist: {ref: "row:spot", collection, data};
	 *   wraps: the own key of a deleted collection kept in the history, under "h<row>".
	 */
	public function collect(string $uid, ?int $only = null): array {
		$map = $this->ownedKeys($uid);
		if ($only !== null) {
			$map = array_intersect_key($map, [$only => 1]);
		}
		$vers = [];
		foreach ($this->versionRows(array_keys($map)) as $row) {
			$snap = json_decode((string)$row['data'], true);
			$data = is_array($snap['data'] ?? null) ? $snap['data'] : [];
			$picked = self::pick($data, $map[(int)$row['collection_id']] ?? []);
			if ($picked) {
				$vers[] = ['ref' => (int)$row['id'], 'rec' => (int)$row['record_id'], 'collection' => (int)$row['collection_id'], 'data' => $picked];
			}
		}
		// the versions by session: the record as it was before the session touched it
		foreach ($this->itemRows(array_keys($map)) as $row) {
			$picked = self::pick(self::itemData((string)$row['data']), $map[(int)$row['collection_id']] ?? []);
			if ($picked) {
				$vers[] = ['ref' => self::ITEM . $row['id'], 'rec' => (int)$row['record_id'], 'collection' => (int)$row['collection_id'], 'data' => $picked];
			}
		}
		$hist = [];
		$wraps = [];
		$gone = $only === null ? $this->goneCollections($uid, $map) : [];
		foreach ($this->historyRows($uid, array_keys($map), array_keys($gone), $only !== null) as $row) {
			$p = HistoryService::unpack((string)$row['undo_data']);
			if (!$p) {
				continue;
			}
			foreach ($this->spots($row, $p, $uid, $map, $gone) as $i => [$path, $coll, $keys, $rec]) {
				$data = $this->at($p, $path);
				$picked = is_array($data) ? self::pick($data, $keys) : [];
				if ($picked) {
					$hist[] = ['ref' => $row['id'] . ':' . $i, 'rec' => $rec, 'collection' => $coll, 'data' => $picked];
				}
			}
			$w = $p['dump']['settings']['key_wrap'] ?? '';
			if ($only === null && ($p['kind'] ?? '') === 'recreate_collection' && $row['user_id'] === $uid && is_string($w) && $w !== '') {
				$wraps['h' . $row['id']] = $w;
			}
		}
		return ['vers' => $vers, 'hist' => $hist, 'wraps' => $wraps];
	}

	/**
	 * Check the page's answer and build the rows to write, without writing anything yet.
	 * @return list<array{0: string, 1: string, 2: int, 3: string}> [table, column, id, new stored value]
	 */
	public function plan(string $uid, array $vers, array $hist, array $histWraps): array {
		$map = $this->ownedKeys($uid);
		$out = [];
		$byId = [];
		foreach ($this->versionRows(array_keys($map)) as $row) {
			$byId[(int)$row['id']] = $row;
		}
		$itemById = [];
		foreach ($this->itemRows(array_keys($map)) as $row) {
			$itemById[(int)$row['id']] = $row;
		}
		foreach ($vers as $it) {
			$ref = $it['ref'] ?? 0;
			if (is_string($ref) && str_starts_with($ref, self::ITEM)) {
				// a version-by-session item: the record data is a JSON string inside its JSON
				$id = (int)substr($ref, strlen(self::ITEM));
				if (!isset($itemById[$id]) || !is_array($it['data'] ?? null)) {
					throw new \InvalidArgumentException('Bad version: ' . $ref);
				}
				$pre = json_decode((string)$itemById[$id]['data'], true) ?: [];
				$data = self::itemData((string)$itemById[$id]['data']);
				$pre['data'] = json_encode($this->merge($data, $it['data'], $map[(int)$itemById[$id]['collection_id']] ?? []), JSON_UNESCAPED_UNICODE);
				$out[] = ['regibase_version_items', 'data', $id, json_encode($pre, JSON_UNESCAPED_UNICODE)];
				continue;
			}
			$id = (int)$ref;
			if (!isset($byId[$id]) || !is_array($it['data'] ?? null)) {
				throw new \InvalidArgumentException('Bad version: ' . $id);
			}
			$snap = json_decode((string)$byId[$id]['data'], true) ?: [];
			$data = is_array($snap['data'] ?? null) ? $snap['data'] : [];
			$snap['data'] = $this->merge($data, $it['data'], $map[(int)$byId[$id]['collection_id']] ?? []);
			$out[] = ['regibase_rec_vers', 'data', $id, json_encode($snap, JSON_UNESCAPED_UNICODE)];
		}
		$gone = $this->goneCollections($uid, $map);
		$want = [];
		foreach ($hist as $it) {
			$want[(int)explode(':', (string)($it['ref'] ?? '0'))[0]] = true;
		}
		foreach (array_keys($histWraps) as $ref) {
			$want[(int)substr((string)$ref, 1)] = true;
		}
		$rows = [];
		foreach ($want === [] ? [] : $this->historyRows($uid, array_keys($map), array_keys($gone)) as $row) {
			if (isset($want[(int)$row['id']])) {
				$rows[(int)$row['id']] = $row;
			}
		}
		$work = [];
		foreach ($hist as $it) {
			[$rid, $spot] = array_map('intval', explode(':', (string)($it['ref'] ?? '0:0')) + [1 => -1]);
			if (!isset($rows[$rid]) || !is_array($it['data'] ?? null)) {
				throw new \InvalidArgumentException('Bad history entry: ' . ($it['ref'] ?? ''));
			}
			$work[$rid][$spot] = $it['data'];
		}
		foreach ($histWraps as $ref => $wrap) {
			$rid = (int)substr((string)$ref, 1);
			// only a deleted collection's own key, kept in its recreate_collection entry, and only
			// a string or nothing (review, second look)
			$kind = isset($rows[$rid]) ? (HistoryService::unpack((string)$rows[$rid]['undo_data'])['kind'] ?? '') : '';
			if (!isset($rows[$rid]) || $rows[$rid]['user_id'] !== $uid || $kind !== 'recreate_collection'
				|| !($wrap === null || is_string($wrap))) {
				throw new \InvalidArgumentException('Bad history key: ' . $ref);
			}
			$work[$rid] ??= [];
		}
		foreach ($work as $rid => $spots) {
			$p = HistoryService::unpack((string)$rows[$rid]['undo_data']);
			$all = $this->spots($rows[$rid], $p, $uid, $map, $gone);
			foreach ($spots as $i => $data) {
				if (!isset($all[$i])) {
					throw new \InvalidArgumentException('Bad history entry: ' . $rid . ':' . $i);
				}
				[$path, , $keys] = $all[$i];
				$cur = $this->at($p, $path);
				$this->put($p, $path, $this->merge(is_array($cur) ? $cur : [], $data, $keys));
			}
			if (array_key_exists('h' . $rid, $histWraps)) {
				$w = $histWraps['h' . $rid];
				$p['dump']['settings']['key_wrap'] = ($w === null || $w === '') ? null : (string)$w;
				if (($w === null || $w === '') && is_array($p['dump']['shares'] ?? null)) {
					// no key of its own any more: the shares' copies of it go too, as in a collection in use
					$p['dump']['shares'] = array_map(static fn ($s) => is_array($s) ? ['enc_key' => null, 'enc_salt' => null] + $s : $s, $p['dump']['shares']);
				}
			}
			$out[] = ['regibase_history', 'undo_data', $rid, HistoryService::pack($p)];
		}
		return $out;
	}

	/** Write what plan() built. The caller holds the transaction. */
	public function write(array $plan): void {
		foreach ($plan as [$table, $col, $id, $json]) {
			$q = $this->db->getQueryBuilder();
			$q->update($table)->set($col, $q->createNamedParameter($json))
				->where($q->expr()->eq('id', $q->createNamedParameter($id, IQueryBuilder::PARAM_INT)))
				->executeStatement();
		}
	}

	private function merge(array $cur, array $new, array $keys): array {
		foreach ($new as $k => $v) {
			$k = (string)$k;
			if (!is_string($v) || !self::mayWrite($cur, $k, $keys)) {
				throw new \InvalidArgumentException('Bad field: ' . $k);
			}
			if ($v === '') {
				unset($cur[$k]);
			} else {
				$cur[$k] = $v;
			}
		}
		return $cur;
	}

	/**
	 * Where record data sits in one history row, and whose key it is under.
	 * Only data of the user's own collections is listed; a deleted collection's data counts
	 * while the user can still bring the collection back ($gone).
	 * @return list<array{0: list<string|int>, 1: int|string, 2: list<string>, 3: int|string}>
	 *   path, collection (or "h<row>" for a deleted one), secret keys, record id ("" if it is not known)
	 */
	private function spots(array $row, array $p, string $uid, array $map, array $gone): array {
		$out = [];
		$add = function (array $path, $cid, $rec) use (&$out, $map, $gone) {
			$cid = (int)$cid;
			if (isset($map[$cid])) {
				$out[] = [$path, $cid, $map[$cid], $rec];
			} elseif (isset($gone[$cid])) {
				$out[] = [$path, $gone[$cid][0], $gone[$cid][1], $rec];
			}
		};
		switch ($p['kind'] ?? '') {
			case 'set_data':
				$add(['data'], (int)$row['collection_id'], (int)($p['id'] ?? 0));
				$add(['after'], (int)$row['collection_id'], (int)($p['id'] ?? 0));
				break;
			case 'reinsert':
				$add(['record', 'data'], (int)($p['record']['collectionId'] ?? 0), (int)($p['record']['id'] ?? 0) ?: '');
				break;
			case 'reinsert_many':
				foreach (($p['records'] ?? []) as $i => $r) {
					$add(['records', $i, 'data'], (int)($r['collectionId'] ?? 0), (int)($r['id'] ?? 0) ?: '');
				}
				break;
			case 'undo_transfer':
				foreach (($p['restore'] ?? []) as $i => $r) {
					$add(['restore', $i, 'data'], (int)($r['collectionId'] ?? 0), (int)($r['id'] ?? 0) ?: '');
				}
				break;
			case 'recreate_collection':
				if ($row['user_id'] !== $uid) {
					break;
				}
				$keys = self::dumpKeys($p);
				foreach (($p['dump']['records'] ?? []) as $i => $r) {
					$out[] = [['dump', 'records', $i, 'data'], 'h' . $row['id'], $keys, (int)($r['id'] ?? 0)];
				}
				break;
		}
		return $out;
	}

	/** @return list<string> the secret fields of a deleted collection */
	private static function dumpKeys(array $p): array {
		$keys = [];
		foreach (($p['dump']['fields'] ?? []) as $f) {
			if (!empty($f['secret']) && isset($f['key'])) {
				$keys[] = (string)$f['key'];
			}
		}
		return $keys;
	}

	/**
	 * Collections the user deleted, by their old id: changes made in them before are still in
	 * the history, and undoing the deletion makes them count again.
	 * @return array<int, array{0: string, 1: list<string>}> old id => ["h<history row>", secret keys]
	 */
	private function goneCollections(string $uid, array $map): array {
		$out = [];
		$q = $this->db->getQueryBuilder();
		$q->select('id')->from('regibase_history')->where($q->expr()->eq('user_id', $q->createNamedParameter($uid)))
			->andWhere($q->expr()->eq('op', $q->createNamedParameter('collection.delete')));
		foreach (array_chunk(array_map('intval', $q->executeQuery()->fetchAll(\PDO::FETCH_COLUMN)), 20) as $ids) {
			foreach ($this->historyByIds($ids) as $row) {
				$p = HistoryService::unpack((string)$row['undo_data']);
				$old = (int)($p['dump']['settings']['id'] ?? 0);
				if ($old > 0 && !isset($map[$old])) {
					$out[$old] = ['h' . $row['id'], self::dumpKeys($p)];
				}
			}
		}
		return $out;
	}

	private function at(array $p, array $path) {
		foreach ($path as $k) {
			if (!is_array($p) || !array_key_exists($k, $p)) {
				return null;
			}
			$p = $p[$k];
		}
		return $p;
	}

	private function put(array &$p, array $path, array $value): void {
		$ref = &$p;
		foreach ($path as $k) {
			$ref = &$ref[$k];
		}
		$ref = $value;
	}

	private function versionRows(array $cids): array {
		$rows = [];
		foreach (array_chunk($cids, 500) as $chunk) {
			$q = $this->db->getQueryBuilder();
			$q->select('v.id', 'v.record_id', 'v.data', 'r.collection_id')->from('regibase_rec_vers', 'v')
				->innerJoin('v', 'regibase_records', 'r', $q->expr()->eq('r.id', 'v.record_id'))
				->where($q->expr()->in('r.collection_id', $q->createNamedParameter($chunk, IQueryBuilder::PARAM_INT_ARRAY)));
			array_push($rows, ...$q->executeQuery()->fetchAll());
		}
		return $rows;
	}

	/** The items of the versions by session that keep a record as it was ("pre"), for these collections. */
	private function itemRows(array $cids): array {
		$rows = [];
		foreach (array_chunk($cids, 500) as $chunk) {
			$q = $this->db->getQueryBuilder();
			$q->select('i.id', 'i.record_id', 'i.data', 'v.collection_id')->from('regibase_version_items', 'i')
				->innerJoin('i', 'regibase_versions', 'v', $q->expr()->eq('v.id', 'i.version_id'))
				->where($q->expr()->in('v.collection_id', $q->createNamedParameter($chunk, IQueryBuilder::PARAM_INT_ARRAY)))
				->andWhere($q->expr()->eq('i.kind', $q->createNamedParameter('pre')));
			array_push($rows, ...$q->executeQuery()->fetchAll());
		}
		return $rows;
	}

	/** The record data a version-by-session item keeps: VersionJournal writes it as a JSON string inside the item's JSON. */
	public static function itemData(string $json): array {
		$pre = json_decode($json, true);
		$data = is_array($pre) ? json_decode((string)($pre['data'] ?? '{}'), true) : null;
		return is_array($data) ? $data : [];
	}

	/**
	 * The user's own history, and anybody's history about the user's collections, a few rows
	 * at a time (an entry can hold a whole collection).
	 * @param list<int> $cids the user's collections  @param list<int> $gone deleted ones
	 * @param bool $only these collections and nothing else of the user's own but moves out of them
	 */
	private function historyRows(string $uid, array $cids, array $gone = [], bool $only = false): \Generator {
		$ids = [];
		$q = $this->db->getQueryBuilder();
		$q->select('id')->from('regibase_history')->where($q->expr()->eq('user_id', $q->createNamedParameter($uid)));
		if ($only) {
			$q->andWhere($q->expr()->eq('op', $q->createNamedParameter('record.transfer')));
		}
		foreach ($q->executeQuery()->fetchAll(\PDO::FETCH_COLUMN) as $id) {
			$ids[(int)$id] = true;
		}
		foreach (array_chunk(array_merge($cids, $gone), 500) as $chunk) {
			$q = $this->db->getQueryBuilder();
			$q->select('id')->from('regibase_history')
				->where($q->expr()->in('collection_id', $q->createNamedParameter($chunk, IQueryBuilder::PARAM_INT_ARRAY)));
			foreach ($q->executeQuery()->fetchAll(\PDO::FETCH_COLUMN) as $id) {
				$ids[(int)$id] = true;
			}
		}
		ksort($ids);
		foreach (array_chunk(array_keys($ids), 200) as $chunk) {
			yield from $this->historyByIds($chunk);
		}
	}

	private function historyByIds(array $ids, array $more = []): array {
		$q = $this->db->getQueryBuilder();
		$q->select('id', 'user_id', 'collection_id', 'undo_data', ...$more)->from('regibase_history')
			->where($q->expr()->in('id', $q->createNamedParameter($ids, IQueryBuilder::PARAM_INT_ARRAY)))->orderBy('id');
		return $q->executeQuery()->fetchAll();
	}

	/**
	 * Count what should not be there: secret values stored as plain text while a master key is
	 * set, values the key does not open, and rows whose record or collection is gone. Nothing
	 * is changed, and no value leaves this function.
	 * @param ?callable(string, int|string): bool $opens whether a value opens with the key of a
	 *        collection (or of a deleted one, "h<row>"); null when no password was given
	 * @return array<string, array{plain: int, unopened: int, reading: int}|int>
	 */
	public function inspect(string $uid, bool $encrypted, ?callable $opens): array {
		$owned = $this->owned($uid);
		$out = [];
		$count = static function (string $name, array $list) use (&$out, $encrypted, $opens): void {
			$out[$name] ??= ['plain' => 0, 'unopened' => 0, 'reading' => 0];
			foreach ($list as $it) {
				foreach ($it['data'] as $v) {
					if (!str_starts_with($v, self::ENC)) {
						$out[$name]['plain'] += $encrypted ? 1 : 0;
					} elseif ($opens !== null && !$opens($v, $it['collection'])) {
						$out[$name]['unopened']++;
					}
				}
			}
		};
		$count('records', $owned['items']);
		$count('record versions', array_filter($owned['vers'], static fn ($v) => is_int($v['ref'])));
		$count('session versions', array_filter($owned['vers'], static fn ($v) => !is_int($v['ref'])));
		$count('undo history', $owned['hist']);
		foreach (array_keys(array_filter($this->ownedKeys($uid))) as $cid) {
			$fields = $this->fieldsOf($cid);
			$bad = static function (string $has, array $data) use ($fields): int {
				return $has !== '' && !self::nameless($has) && !str_starts_with($has, self::ENC) && $has !== Reading::of($fields, $data) ? 1 : 0;
			};
			foreach ($this->recordRows($cid) as $r) {
				$out['records']['reading'] += $bad((string)$r['reading'], json_decode((string)($r['data'] ?: '{}'), true) ?: []);
			}
			foreach ($this->versionRows([$cid]) as $r) {
				$snap = json_decode((string)$r['data'], true) ?: [];
				$out['record versions']['reading'] += $bad((string)($snap['reading'] ?? ''), is_array($snap['data'] ?? null) ? $snap['data'] : []);
			}
			foreach ($this->itemRows([$cid]) as $r) {
				$pre = json_decode((string)$r['data'], true) ?: [];
				$out['session versions']['reading'] += $bad((string)($pre['reading'] ?? ''), self::itemData((string)$r['data']));
			}
		}
		return $out;
	}

	/** Rows left without the record or collection they belong to, of every user (they have no owner to ask for). @return array<string,int> */
	public function orphans(): array {
		$out = [];
		foreach (['records' => ['regibase_records', 'collection_id', 'regibase_collections'],
			'record versions' => ['regibase_rec_vers', 'record_id', 'regibase_records'],
			'session versions' => ['regibase_versions', 'collection_id', 'regibase_collections'],
			'session version items' => ['regibase_version_items', 'version_id', 'regibase_versions'],
			'undo history' => ['regibase_history', 'collection_id', 'regibase_collections']] as $name => [$t, $col, $of]) {
			$q = $this->db->getQueryBuilder();
			$q->select($q->func()->count('t.id'))->from($t, 't')->leftJoin('t', $of, 'o', $q->expr()->eq('o.id', 't.' . $col))
				->where($q->expr()->isNull('o.id'))->andWhere($q->expr()->isNotNull('t.' . $col));
			$out[$name] = (int)$q->executeQuery()->fetchOne();
		}
		return $out;
	}
}
