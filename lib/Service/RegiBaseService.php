<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

use OCA\RegiBase\AppInfo\Application;
use OCA\RegiBase\Db\CollectionEntity;
use OCA\RegiBase\Db\CollectionMapper;
use OCA\RegiBase\Db\FieldEntity;
use OCA\RegiBase\Db\FieldMapper;
use OCA\RegiBase\Db\HistoryEntity;
use OCA\RegiBase\Db\RecordEntity;
use OCA\RegiBase\Db\RecordMapper;
use OCA\RegiBase\Db\ShareEntity;
use OCA\RegiBase\Db\ShareMapper;
use OCP\AppFramework\Db\DoesNotExistException;
use OCP\IConfig;
use OCP\IGroupManager;
use OCP\IL10N;
use OCP\ISession;
use OCP\IUserManager;
use OCP\Share\IManager as IShareManager;

class RegiBaseService {
	private const ALLOWED_VIEWS = ['card', 'list', 'table', 'note'];
	private const ALLOWED_SORTS = ['created_asc', 'created_desc', 'title_asc', 'title_desc'];
	private const KEY_SEPS = ['none', 'space', 'fullspace', 'custom'];
	/** Field concat separators: KEY_SEPS plus 'paren' (wrap the target in （ ）). */
	public const CONCAT_SEPS = ['none', 'space', 'fullspace', 'custom', 'paren', 'parenfull'];
	private const ATTACH_TYPES = ['image', 'image_crop', 'file'];

	/**
	 * $v when it is one of $allowed, else $default. The old inline form read the key again
	 * after the "?? default": a missing key stored '' (with a PHP warning), not the default.
	 */
	private static function oneOf($v, array $allowed, string $default): string {
		return is_string($v) && in_array($v, $allowed, true) ? $v : $default;
	}
	// Per-collection map service override; '' means "inherit the global setting".
	private const MAP_PROVIDERS = ['', 'google', 'yahoo', 'osm', 'apple', 'bing'];
	// recipient permission ranks; owner is implicitly above all of these
	public const PERM_VIEW = 'view';
	public const PERM_EDIT = 'edit';
	public const PERM_DELETE = 'delete';
	private const PERM_RANK = ['view' => 1, 'edit' => 2, 'delete' => 3];

	public function __construct(
		private CollectionMapper $collections,
		private FieldMapper $fields,
		private RecordMapper $records,
		private ShareMapper $shares,
		private ImageService $images,
		private IL10N $l,
		private ISession $session,
		private HistoryService $history,
		private RecordVersionService $versions,
		private IUserManager $userManager,
		private IGroupManager $groupManager,
		private IShareManager $shareManager,
		private VersionJournal $journal,
		private IConfig $config,
		private KeyStore $keys,
		private SecretSweep $sweep,
	) {
	}

	/**
	 * Every change goes through here: one at a time for each owner, in one transaction, so
	 * what is written is under the key in use at that moment, and an error half way leaves
	 * everything as it was. $cid / $rid say whose data it is when it is not the user's own.
	 * @template T
	 * @param callable(): T $fn
	 * @return T
	 */
	private function change(string $userId, callable $fn, ?int $cid = null, ?int $rid = null) {
		$uids = [$userId];
		try {
			$cid = $rid !== null ? (int)$this->records->find($rid)->getCollectionId() : $cid;
			if ($cid !== null && $cid > 0) {
				$uids[] = (string)$this->collections->findById($cid)->getUserId();
			}
		} catch (DoesNotExistException $e) {
			// $fn says so itself
		}
		return $this->keys->run($uids, $fn);
	}

	/** @return list<array> the fields of a collection as the page gets them */
	private function fieldsJson(int $cid): array {
		return array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($cid));
	}

	/** The stored reading of a record: never made from a secret field (see Reading). */
	private function readingOf(array $fieldsJson, array $data): string {
		$r = Reading::of($fieldsJson, $data);
		return $r !== '' ? $r : Reading::norm($this->l->t('(untitled)'));
	}

	/** Group ids the user belongs to (empty if the user is unknown). @return string[] */
	private function userGroupIds(string $userId): array {
		$u = $this->userManager->get($userId);
		return $u ? $this->groupManager->getUserGroupIds($u) : [];
	}

	/**
	 * The single most-privileged share granting $userId access to a collection,
	 * considering both a direct user-share and any group-shares. Null if none.
	 * On an equal permission level a direct user-share wins over a group-share.
	 */
	private function bestShare(int $collectionId, string $userId): ?ShareEntity {
		$candidates = $this->shares->findForUserAccess($collectionId, $userId, $this->userGroupIds($userId));
		$best = null;
		$bestRank = -1;
		foreach ($candidates as $s) {
			// The owner's own collection reached through a group the owner is in is not a share
			// to them: it let a hidden collection open without its 6-digit key (review).
			if ((string)$s->getOwnerUid() === $userId) {
				continue;
			}
			// A share past its end date gives nothing, and its key is erased.
			if ($this->purgeIfExpired($s) || !$this->shareAllowedNow($s)) {
				continue;
			}
			$rank = self::PERM_RANK[$s->getPerm()] ?? 0;
			$isUser = $s->getRecipientType() === 'user';
			if ($best === null || $rank > $bestRank || ($rank === $bestRank && $isUser)) {
				$best = $s;
				$bestRank = $rank;
			}
		}
		return $best;
	}

	/**
	 * A share past its end date: its wrapped key is erased (owner, 2026-09-24:
	 * 「鍵は抹消する」). The row stays, so the owner still sees it and can renew it.
	 * @return bool whether the share has expired
	 */
	private function purgeIfExpired(ShareEntity $s): bool {
		if (!ShareEntity::isPast($s->getExpiresAt(), ShareEntity::ownerZone((string)$s->getOwnerUid()))) {
			return false;
		}
		if (($s->getEncKey() ?? '') !== '' || ($s->getEncSalt() ?? '') !== '') {
			$s->setEncKey(null);
			$s->setEncSalt(null);
			$this->shares->update($s);
		}
		return true;
	}

	/**
	 * Whether the administrator's sharing settings still allow this share. A share made before
	 * the settings were tightened gives nothing while they forbid it; the row and its key stay,
	 * so it works again if the settings are relaxed (owner, 2026-09-25: 案2).
	 */
	private function shareAllowedNow(ShareEntity $s): bool {
		try {
			$this->checkSharePolicy((string)$s->getOwnerUid(), (string)$s->getRecipientType(), (string)$s->getRecipientUid());
			return true;
		} catch (\RuntimeException $e) {
			return false;
		}
	}

	/** YYYY-MM-DD or null. */
	private function cleanDate($v): ?string {
		$v = trim((string)($v ?? ''));
		if ($v === '') {
			return null;
		}
		if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $v) || strtotime($v) === false) {
			throw new \RuntimeException('Invalid date');
		}
		return $v;
	}

	/**
	 * $undo with a small view of the change beside it (HistoryView), for the snapshot list.
	 * A view that cannot be made is left out: it never costs the change itself.
	 */
	private static function withView(array $undo, callable $view): array {
		try {
			$v = $view();
			if (is_array($v) && $v !== []) {
				$undo['view'] = $v;
			}
		} catch (\Throwable $e) {
		}
		return $undo;
	}

	/** Best-effort append to the undo/change-history journal (never blocks the op). */
	private function rec(string $userId, string $op, ?int $collectionId, string $summary, array $undo, ?string $grp = null): void {
		// history is a safety net; a failure to record must not fail the action
		$this->keys->part(fn () => $this->history->record($userId, $op, $collectionId, $summary, $undo, $grp));
	}

	/** The session key under which a hidden collection is marked open (TemplateService checks it too). */
	public static function secretOpenKey(int $collectionId): string {
		return 'regibase_secret_ok_' . $collectionId;
	}
	/** A hidden collection whose 6-digit key was given in this session. */
	private function secretOpen(int $collectionId): bool {
		return $this->session->get(self::secretOpenKey($collectionId)) === true;
	}
	private function markSecretOpen(int $collectionId): void {
		$this->session->set(self::secretOpenKey($collectionId), true);
	}

	/**
	 * The user's own collection, for every owner-only path (settings, fields, shares, duplicate,
	 * versions, transfer). A hidden (secret) collection is answered as "not found" until its
	 * 6-digit key was given in this session, as resolve() answers: the owner paths used to take
	 * findForUser() alone, so the key could be replaced, hiding switched off, or the collection
	 * duplicated and shared without ever giving it (review).
	 * @throws DoesNotExistException
	 */
	private function findOwned(string $userId, int $id): CollectionEntity {
		$c = $this->collections->findForUser($id, $userId);
		if ($c->getSecret() && !$this->secretOpen($id)) {
			// answered as "not found": its very existence is what is kept hidden
			throw new DoesNotExistException('no access to collection');
		}
		return $c;
	}

	/** $s cut to the length of its database column, as mb_substr() is used for key_sep_char. */
	private static function cut($s, int $max): string {
		return mb_substr((string)($s ?? ''), 0, $max);
	}
	// column lengths (lib/Migration): a longer value used to fail the insert with a 500 (review)
	private const NAME_MAX = 255;
	private const ICON_MAX = 64;
	private const COLOR_MAX = 32;
	private const FIELD_KEY_MAX = 191;
	private const LABEL_MAX = 255;
	private const TYPE_MAX = 24;
	private const PLACEHOLDER_MAX = 255;

	/**
	 * Secret fields are the owner's. Somebody the collection is shared with gets a value only
	 * when the share carries the collection key (enc_key) and the value is ciphertext they can
	 * open with it. Plain text in a secret field (no master key set, an import not yet
	 * encrypted) and every secret where no key was shared are left out of what they are sent:
	 * the page's mask was only a mask, the API gave the value as it was (review). Every read
	 * path (list, one record, a version, export; the search looks at the result) goes through here.
	 */
	private function hideSecrets(array $data, array $fieldsJson, bool $isOwner, ?ShareEntity $share): array {
		if ($isOwner) {
			return $data;
		}
		$hasKey = $share !== null && ($share->getEncKey() ?? '') !== '';
		foreach ($fieldsJson as $f) {
			$k = (string)$f['key'];
			if (empty($f['secret']) || !array_key_exists($k, $data)) {
				continue;
			}
			$v = $data[$k];
			if (!$hasKey || !is_string($v) || !str_starts_with($v, 'rbenc1:')) {
				unset($data[$k]);
			}
		}
		return $data;
	}

	/**
	 * What a recipient was not shown they cannot take away. A secret value hideSecrets() kept
	 * from them stays as it is when their save leaves the field empty (their form never had it),
	 * and without the collection key they cannot write a secret field at all (the page shows it
	 * read-only). Applied to every write by somebody who is not the owner.
	 */
	private function keepHiddenSecrets(string $userId, CollectionEntity $c, ?ShareEntity $share, array $fieldsJson, array $new, array $old): array {
		if ((string)$c->getUserId() === $userId) {
			return $new;
		}
		$hasKey = $share !== null && ($share->getEncKey() ?? '') !== '';
		$shown = $this->hideSecrets($old, $fieldsJson, false, $share);
		foreach ($fieldsJson as $f) {
			$k = (string)$f['key'];
			if (empty($f['secret'])) {
				continue;
			}
			$hadOld = isset($old[$k]) && $old[$k] !== '';
			$newEmpty = !isset($new[$k]) || $new[$k] === '';
			if (!$hasKey || ($hadOld && !array_key_exists($k, $shown) && $newEmpty)) {
				if ($hadOld) {
					$new[$k] = $old[$k];
				} else {
					unset($new[$k]);
				}
			}
		}
		return $new;
	}

	/**
	 * The title for a history summary. The summary is stored and listed in plain, so a title
	 * field marked secret is left out of it (its value, plain or ciphertext, went in; review).
	 */
	private function summaryTitle(array $fields, array $data): string {
		foreach ($fields as $f) {
			if (!empty($f['secret'])) {
				unset($data[$f['key']]);
			}
		}
		return $this->titleFor($fields, $data);
	}

	private function unlockKey(int $collectionId): string {
		return 'regibase_unlocked_' . $collectionId;
	}

	/**
	 * What an unlock is tied to: the share itself and its password. It was tied to the
	 * collection alone, so a recipient stayed unlocked after the owner changed the share
	 * password, or removed the share and made it again (review P21).
	 */
	private static function unlockMark(ShareEntity $share): string {
		return substr(hash('sha256', $share->getId() . ':' . (string)$share->getPwHash()), 0, 32);
	}

	private function isShareUnlocked(ShareEntity $share): bool {
		$v = $this->session->get($this->unlockKey((int)$share->getCollectionId()));
		return is_string($v) && hash_equals(self::unlockMark($share), $v);
	}

	private function markShareUnlocked(ShareEntity $share): void {
		$this->session->set($this->unlockKey((int)$share->getCollectionId()), self::unlockMark($share));
	}

	// ---- access control (owner or share recipient) ----

	/**
	 * Resolve a collection for a user, honoring shares.
	 * @return array{0: CollectionEntity, 1: string, 2: bool, 3: ?ShareEntity}
	 *   [entity, perm ('owner'|'view'|'edit'|'delete'), isOwner, share|null]
	 * @throws DoesNotExistException if the user can neither own nor access it
	 */
	private function resolve(string $userId, int $id): array {
		try {
			// A hidden (secret) collection opens only after its 6-digit key was given in
			// this session: it used to be left out of the list and nothing more, and
			// asking for its id read it all (review P4). findOwned() answers "not found".
			return [$this->findOwned($userId, $id), 'owner', true, null];
		} catch (DoesNotExistException $e) {
			// fall through: maybe it is shared to this user
		}
		$share = $this->bestShare($id, $userId);
		if ($share === null) {
			throw new DoesNotExistException('no access to collection');
		}
		// a password-protected share must be unlocked in this session first
		if ($share->getPwHash() !== null && $share->getPwHash() !== '' && !$this->isShareUnlocked($share)) {
			throw new LockedException('share is locked');
		}
		return [$this->collections->findById($id), $share->getPerm(), false, $share];
	}

	/**
	 * Like resolve(), but require at least $min permission (owner always passes).
	 * @throws DoesNotExistException|ForbiddenException
	 */
	private function require(string $userId, int $id, string $min): array {
		$res = $this->resolve($userId, $id);
		[, $perm, $isOwner] = $res;
		if (!$isOwner) {
			$have = self::PERM_RANK[$perm] ?? 0;
			$need = self::PERM_RANK[$min] ?? 99;
			if ($have < $need) {
				throw new ForbiddenException('permission denied');
			}
		}
		return $res;
	}

	/** Throw if the collection is edit-locked (view only). */
	private function assertEditable(CollectionEntity $c): void {
		if ($c->getLocked()) {
			throw new ForbiddenException('collection is edit-locked (view only)');
		}
	}

	/** Like require(), but also rejects the call when the collection is edit-locked. */
	private function requireEditable(string $userId, int $id, string $min): array {
		$res = $this->require($userId, $id, $min);
		$this->assertEditable($res[0]);
		return $res;
	}

	/** Attachment-type fields of a collection (as jsonSerialized arrays). */
	private function attachmentFields(int $collectionId): array {
		$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($collectionId));
		return array_values(array_filter($fieldsJson, fn ($f) => in_array($f['type'], self::ATTACH_TYPES, true)));
	}

	/** Move the attachments referenced in $data that sit in the collection's folder to the trash. */
	private function trashDataAttachments(string $userId, array $attachFields, array $data, string $folder): void {
		foreach ($attachFields as $f) {
			$v = $data[$f['key']] ?? '';
			if ($v !== '' && $v !== null) {
				$this->keys->later(fn () => $this->images->holdIfOwned($userId, (string)$v, $folder));
			}
		}
	}

	/**
	 * A record put back (a snapshot, a version): the attachments it names that were held
	 * when it was deleted or edited go back beside the others (owner, 2026-09-29).
	 */
	private function unholdAttachments(int $collectionId, array $data): void {
		$this->keys->later(fn () => $this->unholdNow($collectionId, $data));
	}

	private function unholdNow(int $collectionId, array $data): void {
		try {
			$c = $this->collections->findById($collectionId);
		} catch (\Throwable $e) {
			return;
		}
		$folder = (string)$c->getFilesFolder();
		foreach ($this->attachmentFields($collectionId) as $f) {
			$v = $data[$f['key']] ?? '';
			if (is_scalar($v) && preg_match('/^\d+$/', (string)$v)) {
				$this->images->unholdIfHeld((string)$c->getUserId(), (string)$v, $folder);
			}
		}
	}

	/** The files in the attachment fields of a collection's records, those of $except left out. @return array<string,true> */
	private function attachmentIdsIn(int $collectionId, array $except = []): array {
		$keys = array_map(fn ($f) => $f['key'], $this->attachmentFields($collectionId));
		$used = [];
		foreach ($this->records->findForCollection($collectionId) as $r) {
			if (in_array((int)$r->getId(), $except, true)) {
				continue;
			}
			$data = json_decode($r->getData() ?: '{}', true) ?: [];
			foreach ($keys as $k) {
				if (isset($data[$k]) && is_scalar($data[$k])) {
					$used[(string)$data[$k]] = true;
				}
			}
		}
		return $used;
	}

	/** A moved record is put back: the files that went with it to $movedInto come back too. */
	private function bringAttachmentsBack(int $collectionId, array $data, string $movedInto): void {
		if ($movedInto !== '') {
			$this->keys->later(fn () => $this->bringBackNow($collectionId, $data, $movedInto));
		}
	}

	private function bringBackNow(int $collectionId, array $data, string $movedInto): void {
		try {
			$c = $this->collections->findById($collectionId);
		} catch (DoesNotExistException $e) {
			return;
		}
		$folder = (string)$c->getFilesFolder();
		if ($folder === '' || $folder === $movedInto) {
			return;
		}
		foreach ($this->attachmentFields($collectionId) as $f) {
			$id = (string)($data[$f['key']] ?? '');
			if (preg_match('/^\d+$/', $id) && $this->images->isInFolder((string)$c->getUserId(), $id, $movedInto)) {
				$this->images->moveInto((string)$c->getUserId(), $id, $folder);
			}
		}
	}

	/** The copies a transfer made are set aside when it is undone, unless a record there has taken one since. */
	private function holdCopies(string $userId, array $ids, string $folder): void {
		if ($ids !== [] && $folder !== '') {
			$this->keys->later(fn () => $this->holdCopiesNow($userId, $ids, $folder));
		}
	}

	private function holdCopiesNow(string $userId, array $ids, string $folder): void {
		$used = [];
		foreach ($this->collections->findAllForUser($userId) as $c) {
			if ((string)$c->getFilesFolder() === $folder) {
				$used += $this->attachmentIdsIn((int)$c->getId());
			}
		}
		foreach ($ids as $id) {
			if (!isset($used[(string)$id])) {
				$this->images->holdIfOwned($userId, (string)$id, $folder);
			}
		}
	}

	/**
	 * The held attachments nothing can bring back any more -- no record names them, and
	 * no version or change still to be undone keeps a record that does -- go to the trash.
	 * Called when a collection's snapshots are cleared. Two collections can have one save
	 * folder: what the other one still has a use for stays.
	 */
	private function purgeHeld(int $collectionId): void {
		$this->keys->later(fn () => $this->purgeHeldNow($collectionId));
	}

	private function purgeHeldNow(int $collectionId): void {
		try {
			$c = $this->collections->findById($collectionId);
		} catch (\Throwable $e) {
			return;
		}
		$owner = (string)$c->getUserId();
		$folder = (string)$c->getFilesFolder();
		$left = array_fill_keys($this->images->heldIds($owner, $folder), true);
		foreach ($left === [] ? [] : $this->collections->findAllForUser($owner) as $o) {
			if ($this->images->normalizePath((string)$o->getFilesFolder()) !== $this->images->normalizePath($folder)) {
				continue;
			}
			$oid = (int)$o->getId();
			$left = array_diff_key($left, $this->attachmentIdsIn($oid));
			$keys = array_map(fn ($f) => $f['key'], $this->attachmentFields($oid));
			foreach ($this->journal->heldData($oid) as $d) {
				foreach ($keys as $k) {
					if (isset($d[$k]) && is_scalar($d[$k])) {
						unset($left[(string)$d[$k]]);
					}
				}
			}
			$left = array_diff_key($left, $this->history->stillNamed($oid, $left));
		}
		foreach (array_keys($left) as $id) {
			$this->images->trashIfOwned($owner, (string)$id, $folder);
		}
	}

	/**
	 * Whose Files an attachment of collection $collectionId is read from, for $userId: the
	 * owner's, when $userId was given the collection and one of its records holds file $fileId
	 * in an attachment field; otherwise $userId's own. So the people a collection is shared
	 * with see the owner's pictures and documents (and nothing else of the owner's Files).
	 */
	public function attachmentReader(string $userId, int $collectionId, string $fileId): string {
		if ($collectionId <= 0 || !preg_match('/^\d+$/', $fileId)) {
			return $userId;
		}
		try {
			[$c, , $isOwner] = $this->require($userId, $collectionId, self::PERM_VIEW);
		} catch (\Throwable $e) {
			return $userId;
		}
		if ($isOwner) {
			return $userId;
		}
		$attach = $this->attachmentFields($collectionId);
		foreach ($this->records->findForCollection($collectionId) as $r) {
			$data = json_decode($r->getData() ?: '{}', true) ?: [];
			foreach ($attach as $f) {
				if ((string)($data[$f['key']] ?? '') === $fileId) {
					return (string)$c->getUserId();
				}
			}
		}
		return $userId;
	}

	/**
	 * Attachments of a shared collection are the owner's files: the people it is shared with
	 * may look at them and download them, but not add, replace or remove one, whatever their
	 * permission (owner's order, 2026-09-24).
	 */
	private function assertAttachmentsKept(string $userId, CollectionEntity $c, array $fieldsJson, array $new, array $old): void {
		if ((string)$c->getUserId() === $userId) {
			return;
		}
		foreach ($fieldsJson as $f) {
			if (in_array($f['type'], self::ATTACH_TYPES, true) && (string)($new[$f['key']] ?? '') !== (string)($old[$f['key']] ?? '')) {
				throw new \RuntimeException('Only the owner of the collection can change its attachments.');
			}
		}
	}

	/**
	 * A file newly put into an attachment field must be one the writer can open in their own
	 * Files: an id is only a number, and one taken from somebody else's files let an editor
	 * reach attachments of the owner's other collections (review P8). Values left as they
	 * were are not checked, so a record with somebody else's attachment can still be edited.
	 */
	private function checkAttachments(string $userId, array $fieldsJson, array $new, array $old): void {
		foreach ($fieldsJson as $f) {
			if (!in_array($f['type'], self::ATTACH_TYPES, true)) {
				continue;
			}
			$v = (string)($new[$f['key']] ?? '');
			if ($v === '' || $v === (string)($old[$f['key']] ?? '') || !preg_match('/^\d+$/', $v)) {
				continue;
			}
			if (!$this->images->canRead($userId, $v)) {
				throw new \RuntimeException('The attached file was not found in your files.');
			}
		}
	}

	private function now(): string {
		return gmdate('Y-m-d\TH:i:s\Z');
	}

	/**
	 * A record's updated_at, to the millisecond: it is what a save is checked against, and at
	 * one-second steps a save made in the same second as the one it follows went unnoticed
	 * (review J18).
	 */
	private function recordNow(): string {
		return (new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
	}

	/**
	 * What somebody who is not the owner writes is kept to the collection's current fields:
	 * any other key keeps the value it had. An editor could store a file id under a key that
	 * later became an attachment field (the owner adding a "Photo" image field), and every
	 * recipient could then read that file of the owner (review P8).
	 */
	private function keepForeignKeys(string $userId, CollectionEntity $c, array $fieldsJson, array $new, array $old): array {
		if ((string)$c->getUserId() === $userId) {
			return $new;
		}
		$known = array_flip(array_map(static fn ($f) => (string)$f['key'], $fieldsJson));
		$out = [];
		foreach ($new as $k => $v) {
			if (isset($known[(string)$k])) {
				$out[$k] = $v;
			}
		}
		foreach ($old as $k => $v) {
			if (!isset($known[(string)$k])) {
				$out[$k] = $v;
			}
		}
		return $out;
	}

	/**
	 * Values in attachment fields that the writer cannot open in their own Files are dropped:
	 * used where data reaches an attachment field without passing checkAttachments — a field
	 * changed to an attachment type, a field change undone, records moved onto an attachment
	 * field (review P8).
	 */
	private function dropForeignAttachments(string $userId, array $fieldsJson, array $data, array $onlyKeys = []): array {
		foreach ($fieldsJson as $f) {
			$k = (string)$f['key'];
			if (!in_array($f['type'], self::ATTACH_TYPES, true) || ($onlyKeys !== [] && !isset($onlyKeys[$k])) || !array_key_exists($k, $data)) {
				continue;
			}
			$v = (string)$data[$k];
			if ($v === '') {
				continue;
			}
			if (!preg_match('/^\d+$/', $v) || !$this->images->canRead($userId, $v)) {
				unset($data[$k]);
			}
		}
		return $data;
	}

	// ---- collections ----

	/** Add sharing metadata (badge + permission flags) to a collection's json. */
	private function decorateShare(array $j, bool $isOwner, ?ShareEntity $share): array {
		$cid = (int)$j['id'];
		if ($isOwner) {
			$sharedByMe = $this->shares->collectionIsShared($cid);
			$j['is_owner'] = true;
			$j['perm'] = 'owner';
			$j['shared'] = $sharedByMe;
			$j['shared_by_me'] = $sharedByMe;
			$j['shared_with_me'] = false;
			$j['has_password'] = false;
			$j['can_see_secrets'] = true; // owner decrypts with their own master key
		} else {
			$j['is_owner'] = false;
			$j['perm'] = $share->getPerm();
			$j['shared'] = true;
			$j['shared_by_me'] = false;
			$j['shared_with_me'] = true;
			$j['owner_uid'] = $share->getOwnerUid();
			$j['has_password'] = $share->getPwHash() !== null && $share->getPwHash() !== '';
			$j['can_see_secrets'] = $share->getEncKey() !== null && $share->getEncKey() !== '';
			// What the recipient's page needs to check the share password without
			// sending it: the salt of the value derived from it.
			$j['auth_salt'] = $share->getAuthSalt();
			$j['expires_at'] = $share->getExpiresAt();
			// The owner's wrapped key is the owner's business only, and so is where in the
			// owner's Files the attachments are kept (review).
			unset($j['key_wrap'], $j['files_folder']);
		}
		return $j;
	}

	public function listCollections(string $userId): array {
		$out = [];
		foreach ($this->collections->findAllForUser($userId) as $c) {
			// secret collections are hidden until the session is unlocked with the
			// matching 6-digit key (see revealSecretCollections()).
			if ($c->getSecret()) {
				continue;
			}
			$j = $c->jsonSerialize();
			$j['record_count'] = $this->records->countForCollection((int)$c->getId());
			$j['key_id'] = $this->keys->collectionKeyId($c);
			$out[] = $this->decorateShare($j, true, null);
		}
		// collections other users have shared with me — directly or via a group.
		// A collection reachable through several shares appears once, at the
		// highest permission level.
		$bestByColl = [];
		foreach ($this->shares->findAllForUserAccess($userId, $this->userGroupIds($userId)) as $share) {
			// the owner's own collection shared to a group the owner is in is listed once, as
			// the owner's, and a hidden one not at all (review)
			if ((string)$share->getOwnerUid() === $userId) {
				continue;
			}
			// a share past its last day is not listed (and its key is erased)
			if ($this->purgeIfExpired($share) || !$this->shareAllowedNow($share)) {
				continue;
			}
			$cid = (int)$share->getCollectionId();
			$rank = self::PERM_RANK[$share->getPerm()] ?? 0;
			$curRank = isset($bestByColl[$cid]) ? (self::PERM_RANK[$bestByColl[$cid]->getPerm()] ?? 0) : -1;
			$isUser = $share->getRecipientType() === 'user';
			if (!isset($bestByColl[$cid]) || $rank > $curRank
				|| ($rank === $curRank && $isUser)) {
				$bestByColl[$cid] = $share;
			}
		}
		foreach ($bestByColl as $cid => $share) {
			try {
				$c = $this->collections->findById($cid);
			} catch (DoesNotExistException $e) {
				continue; // stale share whose collection was deleted
			}
			$j = $c->jsonSerialize();
			$j['record_count'] = $this->records->countForCollection((int)$c->getId());
			$j['key_id'] = $this->keys->collectionKeyId($c);
			$out[] = $this->decorateShare($j, false, $share);
		}
		return $out;
	}

	/** Ids of the user's own secret (hidden) collections, open or not. @return list<int> */
	public function ownSecretCollectionIds(string $userId): array {
		$ids = [];
		foreach ($this->collections->findAllForUser($userId) as $c) {
			if ($c->getSecret()) {
				$ids[] = (int)$c->getId();
			}
		}
		return $ids;
	}

	/** "Hide secret collections": the ones opened in this session close again on the server too. */
	public function closeSecretCollections(string $userId): void {
		foreach ($this->ownSecretCollectionIds($userId) as $id) {
			$this->session->remove(self::secretOpenKey($id));
		}
	}

	/** Ids of every collection in the user's list: their own (hidden ones included) and those shared with them. @return array<int,true> */
	public function listedCollectionIds(string $userId): array {
		$ids = [];
		foreach ($this->collections->findAllForUser($userId) as $c) {
			$ids[(int)$c->getId()] = true;
		}
		foreach ($this->listCollections($userId) as $j) {
			$ids[(int)$j['id']] = true;
		}
		return $ids;
	}

	/** A secret collection key is exactly six digits. */
	private static function isValidSecretPin(string $pin): bool {
		return (bool)preg_match('/^\d{6}$/', $pin);
	}

	/**
	 * Return the caller's own secret collections whose 6-digit key matches $pin.
	 * Used by the "secret toggle" to reveal hidden collections for the session
	 * (nothing is persisted server-side — the client keeps them until it reloads
	 * or hides them again). Returns [] for a malformed pin or no match, so a wrong
	 * key is indistinguishable from "no secret collections".
	 */
	public function revealSecretCollections(string $userId, string $pin): array {
		$pin = trim($pin);
		if (!self::isValidSecretPin($pin)) {
			return [];
		}
		$out = [];
		foreach ($this->collections->findAllForUser($userId) as $c) {
			if (!$c->getSecret()) {
				continue;
			}
			$hash = (string)$c->getSecretHash();
			if ($hash !== '' && password_verify($pin, $hash)) {
				$this->markSecretOpen((int)$c->getId());
				$j = $c->jsonSerialize();
				$j['record_count'] = $this->records->countForCollection((int)$c->getId());
			$j['key_id'] = $this->keys->collectionKeyId($c);
				$out[] = $this->decorateShare($j, true, null);
			}
		}
		return $out;
	}

	/**
	 * Reassign the sidebar order (`sort` position) of the user's own collections
	 * to match the given id order (position 1..N). Ids that aren't owned by the
	 * user are ignored; collections omitted from $orderedIds keep their current
	 * relative order and are appended after the listed ones.
	 * @return int number of collections whose position actually changed
	 */
	public function reorderCollections(string $userId, array $orderedIds): int {
		$own = $this->collections->findAllForUser($userId);
		$byId = [];
		foreach ($own as $c) {
			$byId[(int)$c->getId()] = $c;
		}

		$seen = [];
		$sequence = [];
		foreach ($orderedIds as $id) {
			$id = (int)$id;
			if (isset($byId[$id]) && !isset($seen[$id])) {
				$sequence[] = $byId[$id];
				$seen[$id] = true;
			}
		}
		foreach ($own as $c) {
			$id = (int)$c->getId();
			if (!isset($seen[$id])) {
				$sequence[] = $c;
				$seen[$id] = true;
			}
		}

		$pos = 0;
		$changed = 0;
		foreach ($sequence as $c) {
			$pos++;
			if ((int)$c->getSort() !== $pos) {
				$c->setSort($pos);
				$this->collections->update($c);
				$changed++;
			}
		}
		return $changed;
	}

	public function getCollection(string $userId, int $id): array {
		[$c, , $isOwner, $share] = $this->resolve($userId, $id);
		$j = $c->jsonSerialize();
		$j['fields'] = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($id));
		$out = $this->decorateShare($j, $isOwner, $share);
		$out['key_id'] = $this->keys->collectionKeyId($c);   // the page sends it back with what it encrypts
		if ($isOwner) {
			// Flag when another collection shares this save folder, so the delete
			// dialog can refuse to remove the folder (it would take the other
			// collection's attachments with it).
			$out['folder_shared'] = $this->folderSharedByOthers($userId, (int)$id, (string)$c->getFilesFolder());
		}
		return $out;
	}

	/**
	 * Save folders (Files-relative) currently used by this user's collections,
	 * excluding collection $exceptId (0 = none). Keyed by folder path as it is in Files:
	 * "RegiBase/Memo." is stored that way, and is the folder "RegiBase/Memo".
	 * @return array<string,string> folder => collection name
	 */
	private function foldersInUse(string $userId, int $exceptId): array {
		$used = [];
		foreach ($this->collections->findAllForUser($userId) as $c) {
			if ((int)$c->getId() === $exceptId) {
				continue;
			}
			$f = $this->images->normalizePath((string)$c->getFilesFolder());
			if ($f !== '') {
				$used[$f] = $c->getName();
			}
		}
		return $used;
	}

	/** The folder a new collection would use for this input: the one given, else "<base>/<name>". */
	private function intendedFolderFor(string $userId, array $input, IL10N $l): string {
		$given = $this->givenFolder($input);
		if ($given !== '') {
			return $given;
		}
		$tpl = isset($input['template_key']) ? Templates::byKey($l, (string)$input['template_key']) : null;
		$name = (string)($input['name'] ?? ($tpl['name'] ?? $l->t('New collection')));
		return $this->images->getBaseFolder($userId) . '/' . self::cut($name, self::NAME_MAX);
	}

	/**
	 * A save folder named in the input of a new collection (a restore brings the collection's
	 * own folder along), with the same checks as the one set in the collection's settings;
	 * '' when none is named.
	 */
	private function givenFolder(array $input): string {
		return is_string($input['files_folder'] ?? null) ? mb_substr($this->images->normalizePath($input['files_folder']), 0, 512) : '';
	}

	/**
	 * If a new collection created from $input would reuse the save folder of an
	 * existing collection, return that folder path; otherwise null.
	 */
	public function collectionFolderConflict(string $userId, array $input, ?IL10N $l = null): ?string {
		$l = $l ?? $this->l;
		$folder = $this->intendedFolderFor($userId, $input, $l);
		return isset($this->foldersInUse($userId, 0)[$this->images->normalizePath($folder)]) ? $folder : null;
	}

	/**
	 * Does some other collection (not $exceptId) keep its files in $folder, or in a folder
	 * inside it? A collection named "Clients/2026" is in the folder of one named "Clients".
	 */
	public function folderSharedByOthers(string $userId, int $exceptId, string $folder): bool {
		$folder = $this->images->normalizePath($folder);
		foreach ($folder === '' ? [] : array_keys($this->foldersInUse($userId, $exceptId)) as $f) {
			if (str_starts_with($f . '/', $folder . '/')) {
				return true;
			}
		}
		return false;
	}

	/**
	 * The save folder of a collection is $new now: its files go there. The folder itself is
	 * moved, unless another collection keeps files in it too: then only this one's go.
	 */
	private function moveSaveFolder(string $userId, int $id, string $old, string $new): void {
		if (!$this->folderSharedByOthers($userId, $id, $old)) {
			if ($old === '' || !$this->images->renameFolder($userId, $old, $new)) {
				$this->images->ensureFolderExists($userId, $new);
			}
			return;
		}
		$this->images->ensureFolderExists($userId, $new);
		$theirs = [];
		foreach ($this->collections->findAllForUser($userId) as $o) {
			if ((int)$o->getId() !== $id && str_starts_with($this->images->normalizePath((string)$o->getFilesFolder()) . '/', $this->images->normalizePath($old) . '/')) {
				$theirs += $this->attachmentIdsIn((int)$o->getId());
			}
		}
		foreach (array_keys(array_diff_key($this->attachmentIdsIn($id), $theirs)) as $f) {
			if ($this->images->isInFolder($userId, (string)$f, $old)) {
				$this->images->moveInto($userId, (string)$f, $new);
			}
		}
	}

	/**
	 * First save folder not used by any collection and not present on disk:
	 * "<base>/<name>", then "<base>/<name> (2)", "(3)", …
	 */
	private function uniqueFolder(string $userId, string $base, string $name): string {
		$used = $this->foldersInUse($userId, 0);
		$candidate = $base . '/' . $name;
		$i = 1;
		while (isset($used[$this->images->normalizePath($candidate)]) || $this->images->folderExists($userId, $candidate)) {
			$i++;
			$candidate = $base . '/' . $name . ' (' . $i . ')';
		}
		return $candidate;
	}

	public function createCollection(string $userId, array $input, ?IL10N $tplL10n = null): array {
		return $this->change($userId, fn () => $this->createCollectionNow($userId, $input, $tplL10n));
	}

	private function createCollectionNow(string $userId, array $input, ?IL10N $tplL10n = null): array {
		$l = $tplL10n ?? $this->l;
		$tpl = isset($input['template_key']) ? Templates::byKey($l, (string)$input['template_key']) : null;
		$c = new CollectionEntity();
		$c->setUserId($userId);
		$c->setName(self::cut($input['name'] ?? ($tpl['name'] ?? $l->t('New collection')), self::NAME_MAX));
		$c->setIcon(self::cut($input['icon'] ?? ($tpl['icon'] ?? '📁'), self::ICON_MAX));
		$c->setColor(self::cut($input['color'] ?? ($tpl['color'] ?? '#3b82f6'), self::COLOR_MAX));
		$c->setDescription((string)($input['description'] ?? ($tpl['description'] ?? '')));
		// New collections default to the spreadsheet (table) view; callers that
		// clone an existing collection (transfer/import) pass their own view.
		$view = $input['view'] ?? 'table';
		$c->setView(in_array($view, self::ALLOWED_VIEWS, true) ? $view : 'table');
		$c->setRecordSort('created_desc');
		$c->setLocked(!empty($input['locked']));
		$c->setKeyHead(!empty($input['key_head']));
		$c->setKeySep(self::oneOf($input['key_sep'] ?? null, self::KEY_SEPS, 'space'));
		$c->setKeySepChar(mb_substr((string)($input['key_sep_char'] ?? ''), 0, 4));
		// Default attachment folder for this collection: "<base>/<name>". When the
		// caller chose "add a number" for a name that clashes with another
		// collection's folder, pick the first free "<name> (n)" instead.
		$base = $this->images->getBaseFolder($userId);
		// A folder named in the input (a restore: the collection's own folder) is taken as it
		// is; the default "<base>/<name>" used to be made first and left behind empty (review).
		$given = $this->givenFolder($input);
		$c->setFilesFolder($given !== '' ? $given : (((string)($input['folder_choice'] ?? '') === 'suffix')
			? $this->uniqueFolder($userId, $base, $c->getName())
			: $base . '/' . $c->getName()));
		$c->setMapProvider('');
		// Optional: create the collection already secret (hidden behind a 6-digit key).
		if (!empty($input['secret']) && isset($input['secret_pin'])
			&& self::isValidSecretPin(trim((string)$input['secret_pin']))) {
			$c->setSecret(true);
			$c->setSecretHash(password_hash(trim((string)$input['secret_pin']), PASSWORD_DEFAULT));
		}
		$c->setSort($this->collections->maxSort($userId) + 1);
		$c->setCreatedAt($this->now());
		$c->setUpdatedAt($this->now());
		$fields = $input['fields'] ?? ($tpl['fields'] ?? []);
		// The collection and its fields are one write: a field that failed to insert used to
		// leave a collection without fields behind (review).
		$c = $this->collections->insert($c);
		$this->insertFields((int)$c->getId(), is_array($fields) ? $fields : []);
		if ($c->getSecret()) {
			$this->markSecretOpen((int)$c->getId());   // created with its key: open for its creator
		}
		// Create the attachment folder on disk now, so it exists in Files even
		// before the first attachment is added (best-effort).
		$this->keys->later(fn () => $this->images->ensureFolderExists($userId, (string)$c->getFilesFolder()));
		$this->rec($userId, 'collection.create', (int)$c->getId(), $this->l->t('Create the collection “%s”', [$c->getName()]), ['kind' => 'del_collection', 'id' => (int)$c->getId()]);
		return $this->getCollection($userId, (int)$c->getId());
	}

	/**
	 * Duplicate a collection (owner only). Copies fields + settings; when
	 * $withRecords is true also copies every record, duplicating any attachment
	 * files so the copy is fully independent of the original.
	 */
	public function duplicateCollection(string $userId, int $id, bool $withRecords, ?string $name = null): array {
		// The files are copied first: that can take long, and everybody else would wait for it.
		$copies = [];
		$this->findOwned($userId, $id);
		$attach = $withRecords ? $this->attachmentFields($id) : [];
		if ($attach !== []) {
			foreach ($this->records->findForCollection($id) as $r) {
				$data = json_decode($r->getData() ?: '{}', true) ?: [];
				$new = $this->copyDataAttachments($userId, $attach, $data);
				$copies[(int)$r->getId()] = [$data, $new];
			}
		}
		try {
			return $this->change($userId, fn () => $this->duplicateCollectionNow($userId, $id, $withRecords, $name, $copies));
		} catch (\Throwable $e) {
			foreach ($copies as [$old, $new]) {
				foreach (array_diff_assoc(array_filter($new, 'is_scalar'), array_filter($old, 'is_scalar')) as $file) {
					$this->images->trashIfOwned($userId, (string)$file, $this->images->getBaseFolder($userId) . '/_restored');
				}
			}
			throw $e;
		}
	}

	private function duplicateCollectionNow(string $userId, int $id, bool $withRecords, ?string $name, array $copies): array {
		$src = $this->findOwned($userId, $id); // owner only
		$srcFields = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($id));

		$c = new CollectionEntity();
		$c->setUserId($userId);
		$c->setName(self::cut(($name !== null && trim($name) !== '') ? trim($name) : trim($src->getName() . ' ' . $this->l->t('(copy)')), self::NAME_MAX));
		$c->setIcon($src->getIcon());
		$c->setColor($src->getColor());
		$c->setDescription($src->getDescription() ?? '');
		$c->setView($src->getView());
		$c->setRecordSort($src->getRecordSort());
		$c->setKeyHead($src->getKeyHead());
		$c->setKeySep($src->getKeySep());
		$c->setKeySepChar($src->getKeySepChar());
		// The collection's own key goes with the copy: the secret values copied below are under
		// it, and without it the copy's secrets could not be opened (review). The shares are not
		// copied, so nobody else is given anything by this.
		$c->setKeyWrap(($src->getKeyWrap() ?? '') !== '' ? (string)$src->getKeyWrap() : null);
		// a hidden collection's copy is hidden behind the same 6-digit key; it was listed openly
		if ($src->getSecret()) {
			$c->setSecret(true);
			$c->setSecretHash($src->getSecretHash());
		}
		$c->setMapProvider((string)($src->getMapProvider() ?? ''));
		// a folder of its own beside the original's: with none set, no file could be added to it
		$parent = (string)$src->getFilesFolder();
		$slash = mb_strrpos($parent, '/');
		$c->setFilesFolder(mb_substr($this->uniqueFolder($userId, $slash ? mb_substr($parent, 0, $slash) : $this->images->getBaseFolder($userId), $c->getName()), 0, 512));
		$c->setSort($this->collections->maxSort($userId) + 1);
		$c->setCreatedAt($this->now());
		$c->setUpdatedAt($this->now());
		$c = $this->collections->insert($c);
		$newId = (int)$c->getId();
		if (($c->getKeyWrap() ?? '') !== '') {
			$this->keys->named($userId, $newId, $this->keys->collectionKeyId($src));   // the same key
		}
		if ($c->getSecret()) {
			$this->markSecretOpen($newId);   // the original was opened with it to get here
		}
		$this->keys->later(fn () => $this->images->ensureFolderExists($userId, (string)$c->getFilesFolder()));
		// The copy of a collection in a secret category goes into it too: filed nowhere, what
		// it holds would be listed without the category's key.
		$where = CategoryStore::of($this->config, $userId, $id);
		if (CategoryStore::isSecret($where)) {
			CategoryStore::file($this->config, $userId, $newId, $where['name'], $where['meta']);
		}
		$this->insertFields($newId, $srcFields);

		if ($withRecords) {
			$attach = $this->attachmentFields($id);
			$dataArray = [];
			foreach ($this->records->findForCollection($id) as $r) {
				$data = json_decode($r->getData() ?: '{}', true);
				$data = is_array($data) ? $data : [];
				[$was, $copied] = $copies[(int)$r->getId()] ?? [[], []];
				foreach ($attach as $f) {
					$k = $f['key'];
					// a file attached since the copies were made is only referred to
					if (isset($data[$k], $was[$k], $copied[$k]) && $data[$k] === $was[$k] && $copied[$k] !== $was[$k]) {
						$data[$k] = $copied[$k];
						$file = (string)$copied[$k];
						$this->keys->later(fn () => $this->images->moveInto($userId, $file, (string)$c->getFilesFolder()));
					}
				}
				$dataArray[] = $data;
			}
			if (count($dataArray) > 0) {
				$this->bulkInsertRecords($newId, $dataArray);
			}
		}
		$this->rec($userId, 'collection.create', $newId, $this->l->t('Duplicate the collection “%s”', [$src->getName()]), ['kind' => 'del_collection', 'id' => $newId]);
		return $this->getCollection($userId, $newId);
	}

	/** Duplicate any RegiBase-owned attachment files referenced in $data; returns updated $data. */
	private function copyDataAttachments(string $userId, array $attachFields, array $data): array {
		foreach ($attachFields as $f) {
			$v = $data[$f['key']] ?? '';
			if ($v === '' || $v === null) {
				continue;
			}
			try {
				$file = $this->images->fileContentById($userId, (string)$v);
				if ($file === null) {
					continue; // not RegiBase-owned or missing: keep original reference
				}
				$data[$f['key']] = (string)$this->images->saveRaw($userId, $file['name'] ?? 'file', $file['content']);
			} catch (\Throwable $e) {
				// on failure, leave the original reference in place
			}
		}
		return $data;
	}

	public function updateCollection(string $userId, int $id, array $patch): array {
		// Collection settings (name/icon/color/description/lock/key/view/sort) are
		// owner-only. Share recipients — at any level, including 'delete' — cannot
		// change them; their record-level rights are enforced elsewhere.
		$c = $this->findOwned($userId, $id); // owner only
		$oldName = $c->getName();
		// Refused before anything is written: the history had an entry, and Files a moved
		// folder, for a change that was not made.
		$pin = trim((string)($patch['secret_pin'] ?? ''));
		if ($pin !== '' && !self::isValidSecretPin($pin)) {
			throw new \InvalidArgumentException($this->l->t('The secret key must be exactly 6 digits.'));
		}
		if (!empty($patch['secret']) && $pin === '' && !$c->getSecretHash()) {
			throw new \InvalidArgumentException($this->l->t('Set a 6-digit secret key to make this collection secret.'));
		}
		// Don't clutter the undo history with pure display-preference switches
		// (view / sort). Only real settings changes are worth an undo entry.
		if (array_diff(array_keys($patch), ['view', 'record_sort'])) {
			$this->rec($userId, 'collection.update', $id, $this->l->t('Change settings of “%s”', [$c->getName()]), self::withView(['kind' => 'restore_collection', 'id' => $id, 'settings' => $c->jsonSerialize()], fn () => HistoryView::settingsView($c->jsonSerialize(), $patch)));
		}
		if (isset($patch['name'])) {
			$c->setName(self::cut($patch['name'], self::NAME_MAX));
		}
		if (isset($patch['icon'])) {
			$c->setIcon(self::cut($patch['icon'], self::ICON_MAX));
		}
		if (isset($patch['color'])) {
			$c->setColor(self::cut($patch['color'], self::COLOR_MAX));
		}
		if (isset($patch['description'])) {
			$c->setDescription((string)$patch['description']);
		}
		if (isset($patch['view']) && in_array($patch['view'], self::ALLOWED_VIEWS, true)) {
			$c->setView((string)$patch['view']);
		}
		if (isset($patch['record_sort']) && in_array($patch['record_sort'], self::ALLOWED_SORTS, true)) {
			$c->setRecordSort((string)$patch['record_sort']);
		}
		if (array_key_exists('locked', $patch)) {
			$c->setLocked((bool)$patch['locked']);
		}
		if (array_key_exists('key_head', $patch)) {
			$c->setKeyHead((bool)$patch['key_head']);
		}
		if (isset($patch['key_sep']) && in_array($patch['key_sep'], self::KEY_SEPS, true)) {
			$c->setKeySep((string)$patch['key_sep']);
		}
		if (array_key_exists('key_sep_char', $patch)) {
			$c->setKeySepChar(mb_substr((string)$patch['key_sep_char'], 0, 4));
		}
		if (array_key_exists('files_folder', $patch)) {
			$oldFolder = (string)$c->getFilesFolder();
			$newFolder = mb_substr($this->images->normalizePath((string)$patch['files_folder']), 0, 512);
			$c->setFilesFolder($newFolder);
			// A direct edit of the folder path must also update Files itself, not
			// just the database pointer: move (rename) the existing folder to the
			// new location. If there is nothing to move — no old folder, or the
			// destination already exists — just make sure the new folder exists so
			// it shows up in Files. The title-triggered rename below is left to
			// handle the rename-on-rename_folder case.
			if ($newFolder !== '' && $newFolder !== $oldFolder && empty($patch['rename_folder'])) {
				$this->moveSaveFolder($userId, $id, $oldFolder, $newFolder);
			}
		}
		if (isset($patch['map_provider']) && in_array((string)$patch['map_provider'], self::MAP_PROVIDERS, true)) {
			$c->setMapProvider((string)$patch['map_provider']);
		}
		// Secret collection. A new 6-digit key (secret_pin) sets/replaces the hash;
		// the `secret` flag turns hiding on/off. Turning it off clears the hash.
		if ($pin !== '') {
			$c->setSecretHash(password_hash($pin, PASSWORD_DEFAULT));
			$c->setSecret(true);
			$this->markSecretOpen((int)$c->getId());   // the owner just gave the key
		}
		if (array_key_exists('secret', $patch)) {
			if ($patch['secret']) {
				$c->setSecret(true);
				$this->markSecretOpen((int)$c->getId());
			} else {
				$c->setSecret(false);
				$c->setSecretHash(null);
			}
		}
		// When the title is renamed AND the user confirmed it in the settings
		// dialog (rename_folder), keep the attachment folder's name in step — but
		// only while it is still the auto-derived one (its last path segment equals
		// the old title). If the user set a custom folder, leave it alone.
		if (isset($patch['name']) && !empty($patch['rename_folder'])) {
			$newName = $c->getName();
			$folder = $c->getFilesFolder();
			if ($newName !== '' && $newName !== $oldName && $folder !== '') {
				$slash = mb_strrpos($folder, '/');
				$parent = $slash === false ? '' : mb_substr($folder, 0, $slash);
				$lastSeg = $slash === false ? $folder : mb_substr($folder, $slash + 1);
				if ($lastSeg === $oldName) {
					$newFolder = ($parent !== '' ? $parent . '/' : '') . $newName;
					// Rename the physical Files folder if it exists (non-fatal:
					// it may not have been created yet if no attachment was saved).
					try {
						$this->moveSaveFolder($userId, $id, $folder, $newFolder);
					} catch (\Throwable $e) {
						// ignore — the stored path is updated regardless
					}
					$c->setFilesFolder(mb_substr($newFolder, 0, 512));
				}
			}
		}
		$c->setUpdatedAt($this->now());
		$this->collections->update($c);
		return $this->getCollection($userId, $id);
	}

	public function deleteCollection(string $userId, int $id, bool $deleteFolder = false, bool $trashAttachments = true): void {
		$this->change($userId, fn () => $this->deleteCollectionNow($userId, $id, $deleteFolder, $trashAttachments));
	}

	private function deleteCollectionNow(string $userId, int $id, bool $deleteFolder = false, bool $trashAttachments = true): void {
		$c = $this->findOwned($userId, $id);
		$folder = (string)$c->getFilesFolder();
		// Snapshot the whole collection (settings + fields + record data) so the
		// deletion can be reversed. Attachment files are trashed below; on undo the
		// data references are restored (files may need restoring from the trash bin).
		$dump = [
			'settings' => $c->jsonSerialize() + ['secret_hash' => $c->getSecretHash(), 'sort' => (int)$c->getSort()],
			'shares' => array_map(fn (ShareEntity $s) => self::shareDump($s), $this->shares->findForCollection($id)),
			'categories' => $this->categoriesOf($userId, $id),
			'fields' => array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($id)),
			'records' => array_map(fn (RecordEntity $r) => ['id' => (int)$r->getId(), 'data' => json_decode($r->getData() ?: '{}', true) ?: [], 'sort' => (int)$r->getSort(), 'createdAt' => (string)$r->getCreatedAt()], $this->records->findForCollection($id)),
		];
		$this->rec($userId, 'collection.delete', null, $this->l->t('Delete the collection “%s”', [$c->getName()]), ['kind' => 'recreate_collection', 'dump' => $dump]);
		$attach = $trashAttachments ? $this->attachmentFields($id) : [];
		if (count($attach) > 0) {
			foreach ($this->records->findForCollection($id) as $r) {
				$data = json_decode($r->getData() ?: '{}', true) ?: [];
				$this->trashDataAttachments($userId, $attach, $data, $folder);
			}
		}
		$this->fields->deleteForCollection($id);
		foreach ($this->records->findForCollection($id) as $r) {
			$this->versions->drop((int)$r->getId());
		}
		$this->records->deleteForCollection($id);
		// The versions by session go with the collection. Deleting its records wrote every
		// one of them into the version of this session, and nothing removed those or the
		// older versions: the records, secret fields and all, stayed for good (review).
		$this->journal->dropForCollections([$id]);
		$this->shares->deleteForCollection($id);
		$this->keys->drop($id);
		$this->collections->delete($c);
		// Optionally move this collection's save folder to the trash. Off by
		// default; the caller opts in. Best-effort — never blocks the delete.
		// Safety net: never remove a folder that another collection also uses
		// (that would trash the other collection's attachments).
		// And only a folder inside the RegiBase save folder: one set to "Documents" went to
		// the trash whole (review P18).
		if ($deleteFolder && $folder !== '' && $this->images->isInsideBase($userId, $folder)
			&& !$this->folderSharedByOthers($userId, $id, $folder)) {
			$this->keys->later(fn () => $this->images->trashFolder($userId, $folder));
		}
	}

	/** A share as it is stored (hashes and wrapped keys, never a password), for a backup or an undo. */
	private static function shareDump(ShareEntity $sh): array {
		return [
			'recipient' => (string)$sh->getRecipientUid(), 'type' => (string)$sh->getRecipientType(), 'perm' => (string)$sh->getPerm(),
			'pw_hash' => $sh->getPwHash(), 'auth_salt' => $sh->getAuthSalt(), 'enc_key' => $sh->getEncKey(), 'enc_salt' => $sh->getEncSalt(),
			'expires_at' => $sh->getExpiresAt(), 'created_at' => (string)$sh->getCreatedAt(),
		];
	}

	/**
	 * Where the owner, and everyone the collection is shared with, filed it: each has their
	 * own categories. @return array<string, array{name: string, meta: ?array}> uid => category
	 */
	private function categoriesOf(string $ownerUid, int $collectionId): array {
		$uids = [$ownerUid => true];
		foreach ($this->shares->findForCollection($collectionId) as $s) {
			if ($s->getRecipientType() === 'group') {
				$group = $this->groupManager->get((string)$s->getRecipientUid());
				foreach ($group ? $group->getUsers() : [] as $u) {
					$uids[$u->getUID()] = true;
				}
			} else {
				$uids[(string)$s->getRecipientUid()] = true;
			}
		}
		$out = [];
		foreach (array_keys($uids) as $uid) {
			$where = CategoryStore::of($this->config, (string)$uid, $collectionId);
			if ($where !== null) {
				$out[(string)$uid] = $where;
			}
		}
		return $out;
	}

	// ---- undo / change history ----

	/**
	 * List the user's snapshot history (newest first), optionally scoped to one collection.
	 * What undo needs (whole records, a whole deleted collection) is only read for the entries
	 * whose detail is asked for: the list is read after every save.
	 * @param list<int> $closed more collections not to be named: those of closed secret categories
	 */
	public function history(string $userId, ?int $collectionId = null, bool $withDetail = false, array $closed = [], ?int $limit = null, ?int $before = null): array {
		[$ids, $names] = $this->closedCollections($userId, $closed);
		if ($collectionId !== null && isset($ids[$collectionId])) {
			return [];
		}
		$rows = $this->history->listLight($userId, $collectionId, $limit, $before);
		$gone = $this->closedDeletions($userId, $rows);
		$out = [];
		$want = [];
		foreach ($rows as $h) {
			$cid = $h->getCollectionId() !== null ? (int)$h->getCollectionId() : null;
			if (isset($gone[(int)$h->getId()]) || ($cid !== null && isset($ids[$cid]))) {
				continue;
			}
			$j = $h->jsonSerialize();
			if ($h->getOp() === 'record.transfer') {
				foreach ($names as $n) {
					if ($n !== '' && str_contains((string)$j['summary'], $n)) {
						$j['summary'] = $this->l->t('Move %s records', [preg_match('/\d+/', (string)$j['summary'], $m) ? $m[0] : '']);
						break;
					}
				}
			}
			if ($withDetail && count($want) < self::HISTORY_DETAIL_MAX) {
				$want[(int)$h->getId()] = count($out);
			}
			$out[] = $j;
		}
		$access = [];   // collection id => [fields, isOwner] or null (no access now)
		foreach (array_chunk(array_keys($want), 50) as $chunk) {
			foreach ($this->history->byIds($userId, $chunk) as $h) {
				try {
					$d = $this->historyDetail($userId, (string)$h->getOp(), $h->getCollectionId() !== null ? (int)$h->getCollectionId() : null, $this->history->decode($h), $access);
				} catch (\Throwable $e) {
					$d = null;
				}
				$out[$want[(int)$h->getId()]]['detail'] = self::withoutNames($d, $names);
			}
		}
		return $out;
	}

	/** A transfer's detail names both collections: not one that is closed. */
	private static function withoutNames(?array $detail, array $names): ?array {
		foreach (['from', 'to'] as $k) {
			if (isset($detail[$k]) && is_string($detail[$k]) && in_array($detail[$k], array_map(static fn ($n) => HistoryView::cut($n), $names), true)) {
				$detail[$k] = '';
			}
		}
		return $detail;
	}

	/**
	 * The user's own collections that are hidden and not opened in this session.
	 * @return array{0: array<int,true>, 1: list<string>} ids, names
	 */
	private function closedCollections(string $userId, array $more = []): array {
		$ids = [];
		$names = [];
		$more = array_flip($more);
		foreach ($this->collections->findAllForUser($userId) as $c) {
			$id = (int)$c->getId();
			if (isset($more[$id]) || ($c->getSecret() && !$this->secretOpen($id))) {
				$ids[$id] = true;
				$names[] = (string)$c->getName();
			}
		}
		return [$ids, $names];
	}

	/** Deletions of a hidden collection not opened in this session, among $rows. @return array<int,true> history ids */
	private function closedDeletions(string $userId, array $rows): array {
		$ids = [];
		foreach ($rows as $h) {
			if ($h->getOp() === 'collection.delete') {
				$ids[] = (int)$h->getId();
			}
		}
		$out = [];
		foreach (array_chunk($ids, 20) as $chunk) {
			foreach ($this->history->byIds($userId, $chunk) as $h) {
				$s = $this->history->decode($h)['dump']['settings'] ?? [];
				if (!empty($s['secret']) && !$this->secretOpen((int)($s['id'] ?? 0))) {
					$out[(int)$h->getId()] = true;
				}
			}
		}
		return $out;
	}

	/** How many of the newest snapshots carry what they changed. */
	private const HISTORY_DETAIL_MAX = 300;

	/**
	 * One snapshot's detail as HistoryView makes it, against the collection's fields as they are
	 * now and the viewer's access to it now: an entry of a collection the viewer can no longer
	 * open (a share taken away, a password not given) shows its summary only.
	 */
	private function historyDetail(string $userId, string $op, ?int $cid, array $p, array &$access): ?array {
		if (($p['kind'] ?? '') === 'recreate_collection') {
			return HistoryView::detail($op, $p, [], true);   // the owner's own deletion: counts only
		}
		if ($cid === null) {
			return null;
		}
		if (!array_key_exists($cid, $access)) {
			try {
				[$c, , $isOwner] = $this->resolve($userId, $cid);
				$access[$cid] = [array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection((int)$c->getId())), $isOwner];
			} catch (\Throwable $e) {
				$access[$cid] = null;
			}
		}
		if ($access[$cid] === null) {
			return null;
		}
		[$fields, $isOwner] = $access[$cid];
		$current = null;
		if (!isset($p['view']) && in_array($p['kind'] ?? '', ['set_data', 'del_record'], true)) {
			try {
				$r = $this->records->find((int)($p['id'] ?? 0));
				if ((int)$r->getCollectionId() === $cid) {
					$current = json_decode($r->getData() ?: '{}', true) ?: [];
				}
			} catch (DoesNotExistException $e) {
			}
		}
		return HistoryView::detail($op, $p, $fields, (bool)$isOwner, $current);
	}

	public function undoLimit(string $userId): int {
		return $this->history->getLimit($userId);
	}

	public function setUndoLimit(string $userId, int $n): int {
		return $this->history->setLimit($userId, $n);
	}

	public function clearHistory(string $userId, ?int $collectionId = null): void {
		$this->change($userId, fn () => $this->clearHistoryNow($userId, $collectionId), $collectionId);
	}

	private function clearHistoryNow(string $userId, ?int $collectionId = null): void {
		// What somebody else's undo has to know (that a record was changed after their own change)
		// outlives the entry itself, without its values.
		$this->history->leaveMarks($userId, $collectionId, array_map(fn ($c) => (int)$c->getId(), $this->collections->findAllForUser($userId)));
		$this->history->clearForUser($userId, $collectionId);
		// The held attachments are the owner's, kept for the owner's undo history: only the
		// owner clearing their own history of the collection lets them go. Anybody naming
		// any collection id used to send its owner's held files to the trash (review).
		if ($collectionId !== null) {
			try {
				$this->findOwned($userId, $collectionId);
			} catch (DoesNotExistException $e) {
				return;
			}
			$this->purgeHeld($collectionId);
		}
	}

	/**
	 * Revert the most recent change (or the whole most-recent grouped action).
	 * @return array{undone:int, summary?:string, collection_id?:?int}
	 */
	/** The versions of a collection (owner only), newest first. */
	public function sessionVersions(string $userId, int $collectionId): array {
		$this->findOwned($userId, $collectionId);
		return $this->journal->listFor($collectionId);
	}

	/**
	 * Put a collection back to how it was before a version began: the versions from
	 * the newest down to that one are put back one by one, newest first. Records a
	 * version changed get back what they had, records it deleted come back, records
	 * it added go, and fields it changed are put back. The versions put back are
	 * gone afterwards, and so are the snapshots of the collection (owner, 2026-09-29).
	 */
	public function restoreSessionVersion(string $userId, int $collectionId, int $versionId): array {
		return $this->change($userId, fn () => $this->restoreSessionVersionNow($userId, $collectionId, $versionId));
	}

	private function restoreSessionVersionNow(string $userId, int $collectionId, int $versionId): array {
		$c = $this->findOwned($userId, $collectionId);
		$this->assertEditable($c);
		$vers = $this->journal->fromUp($collectionId, $versionId);
		if (!$vers || (int)$vers[count($vers) - 1]['id'] !== $versionId) {
			throw new DoesNotExistException('version not found');
		}
		$remap = [];
		$put = 0;
		$kept = 0;   // records moved away and worked on since: left where they are
		$this->journal->suspend(true);
		try {
			foreach ($vers as $v) {
				foreach ($v['items'] as $it) {
					$rid = $remap[(int)$it['record_id']] ?? (int)$it['record_id'];
					$cur = null;
					try {
						$cur = $this->records->find($rid);
					} catch (DoesNotExistException $e) {
						$cur = null;
					}
					if ($it['kind'] === 'new') {
						if ($cur !== null && (int)$cur->getCollectionId() === $collectionId) {
							$this->versions->drop((int)$cur->getId());
							$this->records->delete($cur);
							$put++;
						}
						continue;
					}
					$pre = json_decode((string)$it['data'], true) ?: [];
					// moved away in that version: the copy in the other collection goes,
					// or putting the collection back would leave the record in both
					$movedInto = '';   // the folder of the collection it went to
					if (!empty($pre['moved_to'])) {
						try {
							$copy = $this->records->find((int)$pre['moved_to']);
							$there = (int)$copy->getCollectionId() !== $collectionId ? $this->collections->findById((int)$copy->getCollectionId()) : null;
							if ($there !== null && ($there->getLocked() || (string)$copy->getUpdatedAt() !== (string)$copy->getCreatedAt())) {
								$kept++;
							} elseif ($there !== null) {
								$movedInto = (string)$there->getFilesFolder();
								$this->versions->drop((int)$copy->getId());
								$this->records->delete($copy);
							}
						} catch (DoesNotExistException $e) {
						}
					}
					if ($cur !== null && (int)$cur->getCollectionId() === $collectionId) {
						$cur->setData((string)($pre['data'] ?? '{}'));
						$cur->setReading((string)($pre['reading'] ?? ''));
						$cur->setSort((int)($pre['sort'] ?? 0));
						$cur->setUpdatedAt((string)($pre['updated_at'] ?? gmdate('Y-m-d\TH:i:s\Z')));
						$this->records->update($cur);
					} else {
						$e = new RecordEntity();
						$e->setCollectionId($collectionId);
						$e->setData((string)($pre['data'] ?? '{}'));
						$e->setReading((string)($pre['reading'] ?? ''));
						$e->setSort((int)($pre['sort'] ?? 0));
						$e->setCreatedAt((string)($pre['created_at'] ?? gmdate('Y-m-d\TH:i:s\Z')));
						$e->setUpdatedAt((string)($pre['updated_at'] ?? gmdate('Y-m-d\TH:i:s\Z')));
						$e = $this->records->insert($e);
						$remap[(int)$it['record_id']] = (int)$e->getId();
						$this->journal->renumber($collectionId, $rid, (int)$e->getId());
					}
					$this->unholdAttachments($collectionId, json_decode((string)($pre['data'] ?? '{}'), true) ?: []);
					$this->bringAttachmentsBack($collectionId, json_decode((string)($pre['data'] ?? '{}'), true) ?: [], $movedInto);
					$put++;
				}
				if ($v['fields_before'] !== null && $v['fields_before'] !== '') {
					$fields = json_decode((string)$v['fields_before'], true);
					if (is_array($fields)) {
						$fields = $this->keepSecretFields($collectionId, $fields);
						$now = $this->fieldsJson($collectionId);
						$this->fields->deleteForCollection($collectionId);
						$this->restoreFields($collectionId, $fields);
						$this->fieldsMadeSecret($userId, $collectionId, $now);
					}
				}
			}
		} finally {
			$this->journal->suspend(false);
		}
		$this->journal->dropFromUp($collectionId, $versionId);
		$this->history->clearCollection($collectionId);
		$this->purgeHeld($collectionId);
		return ['records' => $put, 'versions' => count($vers), 'kept' => $kept];
	}

	/** Records an undo left as they are, because somebody else has changed them since. */
	private int $undoKept = 0;

	/** @param list<int> $closed collections of closed secret categories: their changes are passed over */
	public function undo(string $userId, ?int $collectionId = null, bool $createNew = false, array $closed = []): array {
		[$ids] = $this->closedCollections($userId, $closed);
		if ($collectionId !== null && isset($ids[$collectionId])) {
			throw new DoesNotExistException('no access to collection');
		}
		$owner = $collectionId ?? $this->history->nextCollection($userId, array_keys($ids));
		return $this->change($userId, fn () => $this->undoNow($userId, $collectionId, $createNew, array_keys($ids)), $owner);
	}

	private function undoNow(string $userId, ?int $collectionId, bool $createNew, array $closed): array {
		$this->undoKept = 0;
		$batch = $this->history->nextUndoBatch($userId, $collectionId, $closed); // newest-first
		while ($batch && $collectionId === null && $this->closedDeletions($userId, $batch) !== []) {
			$batch = $this->history->nextUndoBatch($userId, null, $closed, (int)end($batch)->getId());
		}
		if (!$batch) {
			return ['undone' => 0];
		}
		$summary = $batch[0]->getSummary();
		$collectionId = null;
		$done = 0;
		$refused = 0;
		$reason = null;
		$recovered = [];
		foreach ($batch as $entry) {
			try {
				$cid = $this->undoEntry($userId, $entry, $createNew, $recovered);
				if ($cid === false) {
					continue;
				}
				$collectionId = $cid ?? $collectionId;
			} catch (UndoTargetGoneException $e) {
				// where it would go back to is gone; nothing changed and the change stays in the
				// history, so it can be asked again (owner, 2026-11-06)
				return ['undone' => $done, 'refused' => 1, 'refused_reason' => 'target_gone', 'can_create' => true,
					'summary' => $summary, 'collection_id' => $collectionId];
			} catch (ForbiddenException|LockedException $e) {
				$refused++;   // no longer allowed there (share taken away, lowered, or locked)
				$reason = 'forbidden';
			}
			$this->history->markUndone($entry);
			$done++;
		}
		$out = ['undone' => $done - $refused, 'refused' => $refused, 'summary' => $summary, 'collection_id' => $collectionId];
		if ($reason !== null) {
			$out['refused_reason'] = $reason;
		}
		if ($recovered) {
			$out['recovered'] = $recovered;
		}
		if ($this->undoKept > 0) {
			$out['kept'] = $this->undoKept;
		}
		return $out;
	}

	/**
	 * Undo one entry. An error nobody expected goes on to the caller, and everything done so
	 * far is taken back: it used to be passed over and the entry counted as undone, so what
	 * had not come back could never be brought back.
	 * @return int|null|false the collection changed; false for the half of a move that changes nothing
	 */
	private function undoEntry(string $userId, HistoryEntity $entry, bool $createNew, array &$recovered): int|null|false {
		$p = $this->history->decode($entry);
		if (($p['kind'] ?? '') === 'none') {
			// the other half of a move, kept in the collection it left: it changes nothing,
			// so it is not counted (a refused move was reported as one change undone)
			$this->history->markUndone($entry);
			return false;
		}
		try {
			return $this->applyInverse($userId, $p, (int)$entry->getId());
		} catch (UndoTargetGoneException $e) {
			// Where the records go back to is gone. Its deletion still waiting to be undone
			// brings it back first; without it, a new collection is made only when the
			// person said yes (owner, 2026-11-06). Then the change is undone into it.
			$rec = $this->recoverUndoTarget($userId, $e->collectionId, $createNew, $p);
			if ($rec === null) {
				throw $e;
			}
			$recovered[] = $rec;
			return $this->applyInverse($userId, $this->history->decode($this->history->reload($userId, $entry)), (int)$entry->getId());
		}
	}

	/**
	 * Bring back the collection an undo puts records into. Its deletion, still waiting to be
	 * undone, is undone first (the whole collection comes back as it was); without it and
	 * when $createNew, a new collection is made with a text field for every key the records
	 * have. The older changes waiting to be undone are pointed at it either way.
	 * @return array{how: string, id: int, name: string}|null null: nothing done
	 */
	private function recoverUndoTarget(string $userId, int $goneId, bool $createNew, array $payload): ?array {
		if ($goneId <= 0) {
			return null;
		}
		foreach ($this->history->pendingDeletions($userId) as $h) {
			$q = $this->history->decode($h);
			if (($q['kind'] ?? '') === 'recreate_collection' && (int)($q['dump']['settings']['id'] ?? 0) === $goneId) {
				$nid = (int)$this->recreateCollection($userId, is_array($q['dump'] ?? null) ? $q['dump'] : []);
				$this->history->markUndone($h);
				return ['how' => 'restored', 'id' => $nid, 'name' => (string)($q['dump']['settings']['name'] ?? '')];
			}
		}
		if (!$createNew) {
			return null;
		}
		$recs = [];
		if (is_array($payload['record'] ?? null)) {
			$recs[] = $payload['record'];
		}
		foreach (['records', 'restore'] as $k) {
			foreach ((is_array($payload[$k] ?? null) ? $payload[$k] : []) as $r) {
				if (is_array($r)) {
					$recs[] = $r;
				}
			}
		}
		$keys = [];
		foreach ($recs as $r) {
			if ((int)($r['collectionId'] ?? 0) !== $goneId) {
				continue;
			}
			foreach (array_keys(is_array($r['data'] ?? null) ? $r['data'] : []) as $k) {
				$keys[(string)$k] = true;
			}
		}
		$fields = [];
		$i = 0;
		foreach (array_keys($keys) as $k) {
			$fields[] = ['key' => $k, 'label' => $k, 'type' => 'text', 'sort' => $i, 'is_title' => $i === 0];
			$i++;
		}
		$name = $this->l->t('Restored records');
		$nid = (int)$this->recreateCollection($userId, ['settings' => ['id' => $goneId, 'name' => $name, 'icon' => '♻️'], 'fields' => $fields, 'records' => []]);
		return ['how' => 'created', 'id' => $nid, 'name' => $name];
	}

	/**
	 * Revert a collection back to the state it was in *before* the given snapshot
	 * entry: undo every not-yet-undone change in that collection whose id is >=
	 * $targetId, newest first (group batches applied atomically).
	 * @return array{undone:int, collection_id:int}
	 */
	public function undoDownTo(string $userId, int $collectionId, int $targetId): array {
		if (isset($this->closedCollections($userId)[0][$collectionId])) {
			throw new DoesNotExistException('no access to collection');
		}
		return $this->change($userId, fn () => $this->undoDownToNow($userId, $collectionId, $targetId), $collectionId);
	}

	private function undoDownToNow(string $userId, int $collectionId, int $targetId): array {
		$this->undoKept = 0;
		$done = 0;
		$refused = 0;
		$reason = null;
		$recovered = [];
		for ($i = 0; $i < 100000; $i++) { // hard cap; the id guard is the real terminator
			$batch = $this->history->nextUndoBatch($userId, $collectionId);
			if (!$batch || (int)$batch[0]->getId() < $targetId) {
				break;
			}
			foreach ($batch as $entry) {
				try {
					if ($this->undoEntry($userId, $entry, false, $recovered) === false) {
						continue;
					}
				} catch (UndoTargetGoneException $e) {
					$refused++;
					$reason = 'target_gone';
				} catch (ForbiddenException|LockedException $e) {
					$refused++;
					$reason = $reason ?? 'forbidden';
				}
				$this->history->markUndone($entry);
				$done++;
			}
		}
		$out = ['undone' => $done - $refused, 'refused' => $refused, 'collection_id' => $collectionId];
		if ($reason !== null) {
			$out['refused_reason'] = $reason;
		}
		if ($this->undoKept > 0) {
			$out['kept'] = $this->undoKept;
		}
		return $out;
	}

	/**
	 * Data as an undo would leave it: only what the change being undone had changed goes back,
	 * and of that only what is still as it left it. What somebody else wrote since stays, and
	 * is counted.
	 * @param array $p the entry: data (before it), after (what it changed, and to what; missing
	 *        in entries made before 0.26.2)
	 */
	private function takeBack(array $p, array $now, int $cid, int $entryId, string $userId): array {
		$before = is_array($p['data'] ?? null) ? $p['data'] : [];
		$others = $this->history->changedByOthers($cid, $entryId, $userId, (int)$p['id']);
		$after = is_array($p['after'] ?? null) ? $p['after'] : null;
		if ($after === null) {
			if ($others === []) {
				return $before;
			}
			// how this change left the record is what the next change found; not known when that
			// was somebody who has cleared their history: then every field they touched stays
			$next = $others[0]['data'] ?? null;
			$after = self::changedTo($before, $next ?? $now);
			if ($next === null) {
				$theirs = array_intersect_key($after, array_flip($others[0]['keys'] ?? array_keys($after)));
				$after = array_diff_key($after, $theirs);
			}
		}
		$enc = static fn ($v): bool => is_string($v) && str_starts_with($v, 'rbenc1:');
		$left = !empty($theirs);
		foreach ($after as $k => $v) {
			$k = (string)$k;
			$cur = $now[$k] ?? null;
			$same = $cur === $v
				// encrypted again since (a key change, a value encrypted later): the same value, unless
				// somebody else has been at it
				|| ($enc($cur) && $others === [] && !$this->shares->collectionIsShared($cid));
			if (!$same) {
				$left = $left || $cur !== ($before[$k] ?? null);
				continue;
			}
			if (array_key_exists($k, $before)) {
				$now[$k] = $before[$k];
			} else {
				unset($now[$k]);
			}
		}
		if ($left) {
			$this->undoKept++;
		}
		return $now;
	}

	/** Whether somebody else has changed the record since: then taking it away would take that with it. */
	private function keepForOthers(int $cid, int $entryId, string $userId, int $recordId): bool {
		if ($this->history->changedByOthers($cid, $entryId, $userId, $recordId) === []) {
			return false;
		}
		$this->undoKept++;
		return true;
	}

	/**
	 * Undo is a write like any other: it needs the permission the user has NOW, on a
	 * collection that is not edit-locked. The history is kept per user, so somebody a
	 * collection was shared with could still undo into it after the share was taken
	 * away, or over an edit lock (review P2).
	 */
	private function undoMayWrite(string $userId, int $collectionId): array {
		$res = $this->require($userId, $collectionId, self::PERM_EDIT);
		$this->assertEditable($res[0]);
		return $res;
	}
	/** Collection-level undo (fields, settings, the collection itself, transfers): the owner only. */
	private function undoOwnerOnly(string $userId, int $collectionId): void {
		$this->assertEditable($this->findOwned($userId, $collectionId));
	}
	/**
	 * Records are only put back into a collection that is still there. A collection deleted
	 * and brought back by undo comes back under a new id, so an older entry naming the old
	 * id used to insert its records under an id nothing shows: they were lost for good, and
	 * a move undone that way also deleted the copies in the target first (review). Such an
	 * undo is refused before anything is changed.
	 * @throws UndoTargetGoneException
	 */
	private function assertUndoTargetsExist(array $recs): void {
		foreach ($recs as $rec) {
			$cid = (int)((is_array($rec) ? $rec : [])['collectionId'] ?? 0);
			if ($cid <= 0) {
				continue;
			}
			try {
				$this->collections->findById($cid);
			} catch (DoesNotExistException $e) {
				throw UndoTargetGoneException::for($cid);
			}
		}
	}
	private function recordCollectionId(int $recordId): ?int {
		try {
			return (int)$this->records->find($recordId)->getCollectionId();
		} catch (DoesNotExistException $e) {
			return null;
		}
	}

	/** Apply a single inverse payload. Returns the affected collection id if known. */
	private function applyInverse(string $userId, array $p, int $entryId): ?int {
		switch ($p['kind'] ?? '') {
			case 'del_record':
				try {
					$r = $this->records->find((int)$p['id']);
					$this->undoMayWrite($userId, (int)$r->getCollectionId());
					if ($this->keepForOthers((int)$r->getCollectionId(), $entryId, $userId, (int)$r->getId())) {
						return (int)$r->getCollectionId();
					}
					$this->versions->drop((int)$r->getId());
					$this->records->delete($r);
				} catch (DoesNotExistException $e) {
				}
				return null;
			case 'set_data':
				try {
					$r = $this->records->find((int)$p['id']);
				} catch (DoesNotExistException $e) {
					return null;
				}
				$cid = (int)$r->getCollectionId();
				[$uc, , , $ushare] = $this->undoMayWrite($userId, $cid);
				$data = $this->takeBack($p, json_decode($r->getData() ?: '{}', true) ?: [], $cid, $entryId, $userId);
				$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($cid));
				if ((string)$uc->getUserId() !== $userId) {
					// somebody it is shared with: the attachments stay the owner's as they are now
					$cur = json_decode($r->getData() ?: '{}', true) ?: [];
					foreach ($this->attachmentFields($cid) as $f) {
						if (array_key_exists($f['key'], $cur)) {
							$data[$f['key']] = $cur[$f['key']];
						} else {
							unset($data[$f['key']]);
						}
					}
					// and an undo is held to what their save could write: keys outside the fields and
					// secret fields they were not given stay as they are now (review)
					$data = $this->keepForeignKeys($userId, $uc, $fieldsJson, $data, $cur);
					$data = $this->keepHiddenSecrets($userId, $uc, $ushare, $fieldsJson, $data, $cur);
				}
				$r->setData(json_encode($data ?: new \stdClass(), JSON_UNESCAPED_UNICODE));
				$r->setReading($this->readingOf($fieldsJson, $data));
				$r->setUpdatedAt($this->now());
				$this->records->update($r);
				$this->unholdAttachments($cid, $data);
				return $cid;
			case 'reinsert':
				$rec = is_array($p['record'] ?? null) ? $p['record'] : [];
				$this->assertUndoTargetsExist([$rec]);
				$this->undoMayWrite($userId, (int)($rec['collectionId'] ?? 0));
				return $this->reinsertRecord($rec);
			case 'reinsert_many':
				$cid = null;
				$this->assertUndoTargetsExist(array_map(fn ($r) => is_array($r) ? $r : [], is_array($p['records'] ?? null) ? $p['records'] : []));
				foreach (($p['records'] ?? []) as $rec) {
					$rec = is_array($rec) ? $rec : [];
					$this->undoMayWrite($userId, (int)($rec['collectionId'] ?? 0));
					$cid = $this->reinsertRecord($rec) ?? $cid;
				}
				return $cid;
			case 'reorder':
				$cid = null;
				foreach (($p['orders'] ?? []) as $pair) {
					if (!is_array($pair) || count($pair) < 2) {
						continue;
					}
					try {
						$r = $this->records->find((int)$pair[0]);
						$this->undoMayWrite($userId, (int)$r->getCollectionId());
						if ((int)$r->getSort() !== (int)$pair[1]) {
							$r->setSort((int)$pair[1]);
							$this->records->update($r);
						}
						$cid = (int)$r->getCollectionId();
					} catch (DoesNotExistException $e) {
					}
				}
				return $cid;
			case 'del_many':
				foreach (($p['ids'] ?? []) as $id) {
					try {
						$r = $this->records->find((int)$id);
						$this->undoMayWrite($userId, (int)$r->getCollectionId());
						if ($this->keepForOthers((int)$r->getCollectionId(), $entryId, $userId, (int)$r->getId())) {
							continue;
						}
						$this->versions->drop((int)$r->getId());
						$this->records->delete($r);
					} catch (DoesNotExistException $e) {
					}
				}
				return null;
			case 'restore_fields':
				$cid = (int)($p['collectionId'] ?? 0);
				if ($cid > 0) {
					$this->undoOwnerOnly($userId, $cid);
					$before = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($cid));
					$back = $this->keepSecretFields($cid, is_array($p['fields'] ?? null) ? $p['fields'] : []);
					$this->fields->deleteForCollection($cid);
					$this->restoreFields($cid, $back);
					$this->dropForeignInNewAttachFields($userId, $cid, $before);
					$this->fieldsMadeSecret($userId, $cid, $before);
				}
				return $cid ?: null;
			case 'del_collection':
				$id = (int)($p['id'] ?? 0);
				try {
					$c = $this->findOwned($userId, $id);   // the owner only
					if ($this->history->changedByOthers($id, $entryId, $userId, null) !== []) {
						$this->undoKept++;   // somebody else has worked in it: it stays
						return $id;
					}
					$this->fields->deleteForCollection($id);
					foreach ($this->records->findForCollection($id) as $r) {
						$this->versions->drop((int)$r->getId());
					}
					$this->records->deleteForCollection($id);
					$this->journal->dropForCollections([$id]);   // its versions by session go too (review)
					$this->shares->deleteForCollection($id);
					$this->keys->drop($id);
					$this->collections->delete($c);
					$this->history->emptyCollection($id);
				} catch (DoesNotExistException $e) {
				}
				return null;
			case 'restore_collection':
				$this->undoOwnerOnly($userId, (int)($p['id'] ?? 0));
				return $this->restoreCollectionSettings((int)($p['id'] ?? 0), is_array($p['settings'] ?? null) ? $p['settings'] : []);
			case 'recreate_collection':
				return $this->recreateCollection($userId, is_array($p['dump'] ?? null) ? $p['dump'] : []);
			case 'undo_transfer':
				// a move whose source collection is gone: the copies stay where they are
				$this->assertUndoTargetsExist(is_array($p['restore'] ?? null) ? $p['restore'] : []);
				$restore = is_array($p['restore'] ?? null) ? array_values($p['restore']) : [];
				$made = is_array($p['createdIds'] ?? null) ? array_values($p['createdIds']) : [];
				foreach ($made as $i => $id) {
					try {
						$r = $this->records->find((int)$id);
						$this->undoOwnerOnly($userId, (int)$r->getCollectionId());
						if ($this->keepForOthers((int)$r->getCollectionId(), $entryId, $userId, (int)$r->getId())) {
							if (count($restore) === count($made)) {
								$restore[$i] = null;   // it stays where it was moved to, once
							}
							continue;
						}
						$this->versions->drop((int)$r->getId());
						$this->records->delete($r);
					} catch (DoesNotExistException $e) {
					}
				}
				$to = (string)($p['toFolder'] ?? '');
				$cid = null;
				foreach (array_filter($restore) as $rec) {
					$rec = is_array($rec) ? $rec : [];
					$cid = $this->reinsertRecord($rec) ?? $cid;
					$this->bringAttachmentsBack((int)($rec['collectionId'] ?? 0), is_array($rec['data'] ?? null) ? $rec['data'] : [], $to);
				}
				$this->holdCopies($userId, is_array($p['copiedFiles'] ?? null) ? $p['copiedFiles'] : [], $to);
				return $cid;
		}
		return null;
	}

	/**
	 * Put a deleted or moved record back, under the id it had: the older changes still waiting
	 * to be undone and the versions by session name it by that id. Under a new one they no
	 * longer found it, and undoing them changed nothing while it was reported as done.
	 * (Entries made before the id was kept bring the record back under a new id, as before.)
	 */
	private function reinsertRecord(array $rec): ?int {
		$cid = (int)($rec['collectionId'] ?? 0);
		if ($cid <= 0) {
			return null;
		}
		$data = is_array($rec['data'] ?? null) ? $rec['data'] : [];
		$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($cid));
		$e = new RecordEntity();
		$id = (int)($rec['id'] ?? 0);
		if ($id > 0 && $this->recordCollectionId($id) === null) {
			$e->setId($id);
		}
		$e->setCollectionId($cid);
		$e->setData(json_encode($data ?: new \stdClass(), JSON_UNESCAPED_UNICODE));
		$e->setReading($this->readingOf($fieldsJson, $data));
		$e->setSort((int)($rec['sort'] ?? ($this->records->maxSort($cid) + 1)));
		$e->setCreatedAt((string)($rec['createdAt'] ?? $this->now()));
		$e->setUpdatedAt($this->now());
		$this->records->insert($e);
		$this->unholdAttachments($cid, $data);
		return $cid;
	}

	/** Insert field rows exactly as captured (keys/sort/flags preserved). */
	private function restoreFields(int $cid, array $fields): void {
		foreach ($fields as $f) {
			if (!is_array($f)) {
				continue;
			}
			$e = new FieldEntity();
			$e->setCollectionId($cid);
			$e->setFieldKey(self::cut($f['key'] ?? '', self::FIELD_KEY_MAX));
			$e->setLabel(self::cut($f['label'] ?? '', self::LABEL_MAX));
			$e->setType(self::cut($f['type'] ?? 'text', self::TYPE_MAX));
			$e->setOptions(!empty($f['options']) ? json_encode($f['options']) : null);
			$e->setRequired(!empty($f['required']));
			$e->setSecret(!empty($f['secret']));
			$e->setIsTitle(!empty($f['is_title']));
			$e->setListShow(array_key_exists('list_show', $f) ? (bool)$f['list_show'] : true);
			$e->setTableShow(array_key_exists('table_show', $f) ? (bool)$f['table_show'] : true);
			$e->setCardShow(array_key_exists('card_show', $f) ? (bool)$f['card_show'] : true);
			$e->setPlaceholder(isset($f['placeholder']) ? self::cut($f['placeholder'], self::PLACEHOLDER_MAX) : null);
			$e->setSort((int)($f['sort'] ?? 0));
			$e->setConcat((int)($f['concat'] ?? 0));
			$e->setConcatSep(self::oneOf($f['concat_sep'] ?? null, self::CONCAT_SEPS, 'space'));
			$e->setConcatSepChar(mb_substr((string)($f['concat_sep_char'] ?? ''), 0, 4));
			$this->fields->insert($e);
		}
	}

	private function restoreCollectionSettings(int $id, array $s): ?int {
		try {
			$c = $this->collections->findById($id);
		} catch (DoesNotExistException $e) {
			return null;
		}
		if (isset($s['name'])) {
			$c->setName((string)$s['name']);
		}
		if (isset($s['icon'])) {
			$c->setIcon((string)$s['icon']);
		}
		if (isset($s['color'])) {
			$c->setColor((string)$s['color']);
		}
		if (array_key_exists('description', $s)) {
			$c->setDescription((string)($s['description'] ?? ''));
		}
		if (isset($s['view'])) {
			$c->setView((string)$s['view']);
		}
		if (isset($s['record_sort'])) {
			$c->setRecordSort((string)$s['record_sort']);
		}
		if (array_key_exists('locked', $s)) {
			$c->setLocked((bool)$s['locked']);
		}
		if (array_key_exists('key_head', $s)) {
			$c->setKeyHead((bool)$s['key_head']);
		}
		if (isset($s['key_sep'])) {
			$c->setKeySep((string)$s['key_sep']);
		}
		if (array_key_exists('key_sep_char', $s)) {
			$c->setKeySepChar((string)($s['key_sep_char'] ?? ''));
		}
		$c->setUpdatedAt($this->now());
		$this->collections->update($c);
		return $id;
	}

	private function recreateCollection(string $userId, array $dump): ?int {
		$s = is_array($dump['settings'] ?? null) ? $dump['settings'] : [];
		$c = new CollectionEntity();
		$c->setUserId($userId);
		$c->setName((string)($s['name'] ?? 'RegiBase'));
		$c->setIcon((string)($s['icon'] ?? '📁'));
		$c->setColor((string)($s['color'] ?? '#3b82f6'));
		$c->setDescription((string)($s['description'] ?? ''));
		$c->setView((string)($s['view'] ?? 'table'));
		$c->setRecordSort((string)($s['record_sort'] ?? 'created_desc'));
		$c->setLocked(!empty($s['locked']));
		$c->setKeyHead(!empty($s['key_head']));
		$c->setKeySep((string)($s['key_sep'] ?? 'space'));
		$c->setKeySepChar((string)($s['key_sep_char'] ?? ''));
		// the collection's own key: without it the secret values below cannot be read again
		$c->setKeyWrap(($s['key_wrap'] ?? '') !== '' ? (string)$s['key_wrap'] : null);
		$c->setFilesFolder((string)($s['files_folder'] ?? ''));
		if (!empty($s['secret']) && ($s['secret_hash'] ?? '') !== '') {
			$c->setSecret(true);
			$c->setSecretHash((string)$s['secret_hash']);
		}
		$c->setMapProvider((string)($s['map_provider'] ?? ''));
		// where it stood in the list and when it was made, as before (a deletion recorded
		// before these were kept goes to the end of the list)
		$c->setSort(isset($s['sort']) ? (int)$s['sort'] : $this->collections->maxSort($userId) + 1);
		$c->setCreatedAt(is_string($s['created_at'] ?? null) && $s['created_at'] !== '' ? $s['created_at'] : $this->now());
		$c->setUpdatedAt($this->now());
		$c = $this->collections->insert($c);
		$nid = (int)$c->getId();
		if (($c->getKeyWrap() ?? '') !== '') {
			$this->keys->named($userId, $nid);
		}
		// filed again before anything is put into it: a secret category hides it by its id
		foreach ((is_array($dump['categories'] ?? null) ? $dump['categories'] : []) as $uid => $where) {
			if (is_array($where)) {
				CategoryStore::file($this->config, (string)$uid, $nid, (string)($where['name'] ?? ''), is_array($where['meta'] ?? null) ? $where['meta'] : null);
			}
		}
		// shared again, by the same rules as a share restored from a backup
		foreach ((is_array($dump['shares'] ?? null) ? $dump['shares'] : []) as $sh) {
			$this->restoreShare($userId, $nid, is_array($sh) ? $sh : []);
		}
		$this->restoreFields($nid, is_array($dump['fields'] ?? null) ? $dump['fields'] : []);
		$recs = is_array($dump['records'] ?? null) ? $dump['records'] : [];
		$data = array_map(fn ($r) => is_array($r['data'] ?? null) ? $r['data'] : [], $recs);
		$newIds = $data ? $this->bulkInsertRecordsIds($nid, $data, null, 'created_desc', array_values($recs)) : [];
		// The collection comes back under a new id, and so do its records. The older changes
		// still waiting to be undone name the old ids: they are pointed at the new ones, so
		// undoing them goes on in the collection brought back (owner, 2026-11-06). A deletion
		// recorded before record ids were kept maps the collection only.
		$oldCid = (int)($s['id'] ?? 0);
		if ($oldCid > 0) {
			$recMap = [];
			foreach (array_values($recs) as $i => $r) {
				if (isset($r['id'], $newIds[$i])) {
					$recMap[(int)$r['id']] = $newIds[$i];
				}
			}
			$this->history->remapPending($userId, $oldCid, $nid, $recMap);
		}
		return $nid;
	}

	public function replaceFields(string $userId, int $id, array $fields, ?string $grp = null): array {
		return $this->change($userId, fn () => $this->replaceFieldsNow($userId, $id, $fields, $grp));
	}

	private function replaceFieldsNow(string $userId, int $id, array $fields, ?string $grp = null): array {
		$this->assertEditable($this->findOwned($userId, $id)); // ownership + not locked
		$oldFields = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($id));
		$this->journal->fieldsBefore($id, $oldFields);
		$this->rec($userId, 'fields.replace', $id, $this->l->t('Edit fields'), self::withView(['kind' => 'restore_fields', 'collectionId' => $id, 'fields' => $oldFields], fn () => HistoryView::fieldsView($oldFields, $fields)), $grp);
		// Old fields out and new ones in as one write: a field that failed to insert used to
		// leave the collection with no fields at all (review).
		$this->fields->deleteForCollection($id);
		$this->insertFields($id, $fields);
		$this->dropForeignInNewAttachFields($userId, $id, $oldFields);
		$this->fieldsMadeSecret($userId, $id, $oldFields);
		return $this->getCollection($userId, $id);
	}

	/**
	 * After the fields changed: in a field that has just become an attachment field (a new one,
	 * or one of another type before), a value that is not a file the owner can open is cleared.
	 * Values stored under that key before — typed by an editor, or left from an older field —
	 * would otherwise be served to every recipient as an attachment (review P8).
	 */
	private function dropForeignInNewAttachFields(string $userId, int $cid, array $oldFields): void {
		$was = [];
		foreach ($oldFields as $f) {
			if (in_array($f['type'] ?? '', self::ATTACH_TYPES, true)) {
				$was[(string)$f['key']] = true;
			}
		}
		$now = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($cid));
		$fresh = [];
		foreach ($now as $f) {
			if (in_array($f['type'], self::ATTACH_TYPES, true) && !isset($was[(string)$f['key']])) {
				$fresh[(string)$f['key']] = true;
			}
		}
		if ($fresh === []) {
			return;
		}
		foreach ($this->records->findForCollection($cid) as $r) {
			$data = json_decode($r->getData() ?: '{}', true) ?: [];
			$kept = $this->dropForeignAttachments($userId, $now, $data, $fresh);
			if ($kept !== $data) {
				$r->setData(json_encode($kept ?: new \stdClass(), JSON_UNESCAPED_UNICODE));
				$this->records->update($r);
			}
		}
	}

	private function insertFields(int $collectionId, array $fields): void {
		$i = 0;
		$hasTitle = false;
		foreach ($fields as $f) {
			if (!empty($f['is_title'])) {
				$hasTitle = true;
			}
		}
		$seenKeys = [];
		foreach ($fields as $idx => $f) {
			// Guarantee a unique field key regardless of what the caller sent.
			// Duplicate keys make several fields share one form binding (editing
			// one writes them all), so any collision — from the client, a CSV/JSON
			// import, or a restore — is resolved here at the single write chokepoint.
			$key = trim((string)($f['key'] ?? ''));
			if ($key === '') {
				$key = 'f_' . $idx;
			}
			if (isset($seenKeys[$key])) {
				$n = 2;
				while (isset($seenKeys[$key . '_' . $n])) {
					$n++;
				}
				$key = $key . '_' . $n;
			}
			$seenKeys[$key] = true;
			$e = new FieldEntity();
			$e->setCollectionId($collectionId);
			$e->setFieldKey(self::cut($key, self::FIELD_KEY_MAX));
			$e->setLabel(self::cut($f['label'] ?? '', self::LABEL_MAX));
			$e->setType(self::cut($f['type'] ?? 'text', self::TYPE_MAX));
			$e->setOptions(!empty($f['options']) ? json_encode($f['options']) : null);
			$e->setRequired(!empty($f['required']));
			$e->setSecret(!empty($f['secret']));
			$e->setIsTitle(!$hasTitle && $idx === 0 ? true : !empty($f['is_title']));
			$e->setListShow(array_key_exists('list_show', $f) ? (bool)$f['list_show'] : true);
			$e->setTableShow(array_key_exists('table_show', $f) ? (bool)$f['table_show'] : true);
			$e->setCardShow(array_key_exists('card_show', $f) ? (bool)$f['card_show'] : true);
			$e->setPlaceholder(isset($f['placeholder']) ? self::cut($f['placeholder'], self::PLACEHOLDER_MAX) : null);
			$e->setSort($idx);
			$e->setConcat((int)($f['concat'] ?? 0));
			$e->setConcatSep(self::oneOf($f['concat_sep'] ?? null, self::CONCAT_SEPS, 'space'));
			$e->setConcatSepChar(mb_substr((string)($f['concat_sep_char'] ?? ''), 0, 4));
			$this->fields->insert($e);
		}
	}

	// ---- records ----
	/** Resolve a collection's key-separator setting to the actual join string. */
	private function keySep(CollectionEntity $c): string {
		switch ($c->getKeySep()) {
			case 'none': return '';
			case 'fullspace': return '　';
			case 'custom': return (string)$c->getKeySepChar();
			case 'space':
			default: return ' ';
		}
	}

	private function titleFor(array $fields, array $data, string $sep = ' '): string {
		// One or more fields may be flagged as the title (key). When several are,
		// their values are joined in field order (e.g. first name + last name) with
		// the collection's chosen separator, skipping any that are empty — so a
		// missing part does not leave a dangling separator.
		$parts = [];
		foreach ($fields as $f) {
			if (($f['is_title'] ?? false) && !empty($data[$f['key']])) {
				$parts[] = (string)$data[$f['key']];
			}
		}
		if ($parts) {
			return implode($sep, $parts);
		}
		foreach ($fields as $f) {
			if (!empty($data[$f['key']])) {
				return (string)$data[$f['key']];
			}
		}
		return $this->l->t('(untitled)');
	}

	private function computeReading(string $title): string {
		return Reading::norm($title);
	}

	/** Longest regular expression a search takes, and its backtracking bound (review P13). */
	private const REGEX_MAX_LEN = 200;
	private const REGEX_BACKTRACK_LIMIT = 100000;

	/**
	 * What a search looks through: the title and each value, one per line. Encrypted values
	 * are left out; the server cannot read them, and their text matches at random.
	 */
	private function searchText(array $r): string {
		$subject = (string)$r['title'];
		foreach ((array)$r['data'] as $v) {
			if (is_string($v) && str_starts_with($v, 'rbenc1:')) {
				continue;
			}
			$subject .= "\n" . (is_scalar($v) ? (string)$v : json_encode($v, JSON_UNESCAPED_UNICODE));
		}
		return $subject;
	}

	public function listRecords(string $userId, int $collectionId, ?string $q, ?string $sort, bool $regex = false): array {
		[$c, , $isOwner, $share] = $this->resolve($userId, $collectionId); // any recipient level may read
		$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($collectionId));
		$mode = ($sort && in_array($sort, self::ALLOWED_SORTS, true)) ? $sort : $c->getRecordSort();

		$sep = $this->keySep($c);
		$rows = [];
		foreach ($this->records->findForCollection($collectionId) as $r) {
			$j = $r->jsonSerialize();
			// before the title and the search below, so neither can tell a hidden value
			$j['data'] = $this->hideSecrets(is_array($j['data']) ? $j['data'] : [], $fieldsJson, $isOwner, $share);
			$j['title'] = $this->titleFor($fieldsJson, $j['data'], $sep);
			$rows[] = $this->hideReading($j, $isOwner);
		}

		if ($q !== null && trim($q) !== '') {
			if ($regex) {
				// Build a case-sensitive PCRE from the user's pattern. On an invalid
				// pattern, leave the rows unfiltered (the client flags it too).
				// 'm': the title and each value are lines of their own, and ^ / $ stand at the
				// start and end of every line -- "^090" finds a phone field starting with 090,
				// as the search help says (review J10).
				$re = '~' . str_replace('~', '\\~', $q) . '~um';
				// A broken pattern is said so (400), where every record used to come back as a
				// match. The pattern is kept short and the backtracking bounded, so a pattern
				// like (a+)+$ cannot hold the server for every record (review P13).
				if (mb_strlen($q) > self::REGEX_MAX_LEN || @preg_match($re, '') === false) {
					throw new BadRegexException('Invalid regular expression');
				}
				$limit = ini_get('pcre.backtrack_limit');
				ini_set('pcre.backtrack_limit', (string)self::REGEX_BACKTRACK_LIMIT);
				try {
					$kept = [];
					foreach ($rows as $r) {
						$hit = @preg_match($re, $this->searchText($r));
						if ($hit === false) {
							throw new BadRegexException('Invalid regular expression');
						}
						if ($hit === 1) {
							$kept[] = $r;
						}
					}
					$rows = $kept;
				} finally {
					ini_set('pcre.backtrack_limit', (string)$limit);
				}
			} else {
				// The values themselves are searched, as the regular expression search does. The
				// JSON text used to be: a field key ("memo", "url") matched every record, and
				// "https://" none, JSON having written it as https:\/\/ (review P12).
				$needle = mb_strtolower(trim($q));
				$rows = array_values(array_filter($rows, fn ($r) => str_contains(mb_strtolower($this->searchText($r)), $needle)));
			}
		}

		// Name sort = Unicode code-point order (language-neutral / multilingual).
		// For valid UTF-8, byte-wise strcmp() equals code-point order.
		$cmpTitle = function ($a, $b) {
			$c = strcmp((string)($a['title'] ?? ''), (string)($b['title'] ?? ''));
			return $c !== 0 ? $c : ($a['id'] - $b['id']);
		};
		// Backward compat: old kana_* preferences map to the new name sort.
		if ($mode === 'kana_title' || $mode === 'kana_reading') {
			$mode = 'title_asc';
		}
		// Registration order follows the per-record `sort` position (id as tie-break),
		// so it reflects any manual drag / sort-by-field reordering the user applied.
		$cmpPos = fn ($a, $b) => ($a['sort'] <=> $b['sort']) ?: ($a['id'] - $b['id']);
		switch ($mode) {
			case 'created_asc': usort($rows, $cmpPos); break;
			case 'title_asc': usort($rows, $cmpTitle); break;
			case 'title_desc': usort($rows, fn ($a, $b) => -$cmpTitle($a, $b)); break;
			case 'created_desc':
			default: usort($rows, fn ($a, $b) => -$cmpPos($a, $b)); break;
		}
		return $rows;
	}

	/** @return array{0: RecordEntity, 1: CollectionEntity, 2: bool, 3: ?ShareEntity} record, collection, isOwner, share */
	private function collectionOfRecord(string $userId, int $recordId): array {
		$r = $this->records->find($recordId);
		[$c, , $isOwner, $share] = $this->resolve($userId, (int)$r->getCollectionId()); // owner or share recipient
		return [$r, $c, $isOwner, $share];
	}

	/** Like collectionOfRecord() but require at least $min permission. */
	private function recordWithPerm(string $userId, int $recordId, string $min): array {
		$r = $this->records->find($recordId);
		[$c, , $isOwner, $share] = $this->require($userId, (int)$r->getCollectionId(), $min);
		return [$r, $c, $isOwner, $share];
	}

	/**
	 * The stored reading is made from the whole record, a secret title field included (in
	 * plain text when no master key is set). Somebody who is not the owner gets it made again
	 * from what they are shown, as the title is (review).
	 */
	private function hideReading(array $j, bool $isOwner): array {
		if (!$isOwner) {
			$j['reading'] = $this->computeReading((string)($j['title'] ?? ''));
		}
		return $j;
	}

	public function getRecord(string $userId, int $id): array {
		[$r, $c, $isOwner, $share] = $this->collectionOfRecord($userId, $id);
		$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection((int)$c->getId()));
		$j = $r->jsonSerialize();
		$j['data'] = $this->hideSecrets(is_array($j['data']) ? $j['data'] : [], $fieldsJson, $isOwner, $share);
		$j['title'] = $this->titleFor($fieldsJson, $j['data'], $this->keySep($c));
		$j = $this->hideReading($j, $isOwner);
		return $j;
	}

	/** Types a field's input rule applies to, and the rule's character sets, as in js/regibase.js. */
	private const RULE_TYPES = ['text', 'textarea', 'password', 'tel', 'email', 'url', 'number'];
	private const CHARSET_RE = [
		'digits' => '/^[0-9]*$/', 'alnum' => '/^[0-9A-Za-z]*$/', 'alpha' => '/^[A-Za-z]*$/',
		'hex' => '/^[0-9A-Fa-f]*$/', 'ascii' => '/^[\x20-\x7E]*$/', 'phone' => '/^[0-9+\-() #*.,;]*$/',
	];
	private const CHARSET_LABEL = [
		'digits' => 'Digits', 'alnum' => 'Alphanumeric', 'alpha' => 'Letters', 'hex' => 'Hexadecimal',
		'ascii' => 'ASCII characters', 'phone' => 'Phone number (digits, +-() )',
	];

	/**
	 * A field's input rule (characters, length, format) is checked here too; it was only a
	 * promise of the page, and the API took anything (review P14). As on the page, only
	 * the values this write changes are checked, so a record whose old value breaks a rule
	 * made stricter later, or came in by an import, can still be saved (review J15).
	 * Encrypted values cannot be read here and are left alone. The messages are the page's.
	 */
	/**
	 * A required field may not be left empty. The same rule as the page's: a new record is
	 * checked in full, an edit only where it empties a field that had a value, so a record
	 * that came in by an import, or a field made required later, does not block every other
	 * change to that record (review J15). Requests from scripts (the HTTP API) and the AI
	 * tools get the check the page has always made.
	 */
	private function assertRequired(array $fieldsJson, array $data, array $oldData, bool $isNew, bool $secretsLater = false): void {
		$empty = static function ($v): bool {
			if ($v === null) {
				return true;
			}
			if (is_array($v)) {
				return $v === [];
			}
			// true and false are values, as the page reads them ("false" is not empty there);
			// (string)false would be '' and refuse a required yes/no sent as a JSON boolean
			if (is_bool($v)) {
				return false;
			}
			return is_scalar($v) && trim((string)$v) === '';
		};
		foreach ($fieldsJson as $f) {
			if (empty($f['required']) || ($secretsLater && !empty($f['secret']))) {
				continue;
			}
			$k = $f['key'];
			if (!$empty($data[$k] ?? null) || (!$isNew && $empty($oldData[$k] ?? null))) {
				continue;
			}
			throw new FieldRuleException(strtr($this->l->t('{label} is required'), ['{label}' => (string)$f['label']]));
		}
	}

	private function assertFieldRules(array $fieldsJson, array $data, array $oldData): void {
		foreach ($fieldsJson as $f) {
			$o = $f['options'] ?? null;
			if (!empty($f['secret']) || !in_array($f['type'] ?? '', self::RULE_TYPES, true)
				|| !is_array($o) || array_is_list($o)) {
				continue;
			}
			$v = $data[$f['key']] ?? '';
			if (!is_scalar($v)) {
				continue;
			}
			$s = (string)$v;
			if ($s === '' || str_starts_with($s, 'rbenc1:')
				|| (array_key_exists($f['key'], $oldData) && is_scalar($oldData[$f['key']]) && (string)$oldData[$f['key']] === $s)) {
				continue;
			}
			$label = (string)$f['label'];
			// counted in UTF-16 units, as the page's s.length does
			$len = intdiv(strlen((string)mb_convert_encoding($s, 'UTF-16LE', 'UTF-8')), 2);
			$min = (int)($o['min'] ?? 0);
			$max = (int)($o['max'] ?? 0);
			$err = null;
			if ($min > 0 && $len < $min) {
				$err = strtr($this->l->t('{label} must be at least {min} characters'), ['{label}' => $label, '{min}' => (string)$min]);
			} elseif ($max > 0 && $len > $max) {
				$err = strtr($this->l->t('{label} must be at most {max} characters'), ['{label}' => $label, '{max}' => (string)$max]);
			} elseif (($o['charset'] ?? '') === 'custom' && is_string($o['pattern'] ?? null) && $o['pattern'] !== '') {
				// A pattern PCRE cannot read, or one that runs too long, does not stop the save;
				// the page checked it with its own engine already.
				$limit = ini_get('pcre.backtrack_limit');
				ini_set('pcre.backtrack_limit', (string)self::REGEX_BACKTRACK_LIMIT);
				$hit = @preg_match("\x01^(?:" . str_replace("\x01", '', $o['pattern']) . ")$\x01u", $s);
				ini_set('pcre.backtrack_limit', (string)$limit);
				if ($hit === 0) {
					$err = strtr($this->l->t('{label} has an invalid format'), ['{label}' => $label]);
				}
			} elseif (isset(self::CHARSET_RE[$o['charset'] ?? '']) && !preg_match(self::CHARSET_RE[$o['charset']], $s)) {
				$err = strtr($this->l->t('{label} may contain {charset} only'), ['{label}' => $label, '{charset}' => $this->l->t(self::CHARSET_LABEL[$o['charset']])]);
			}
			if ($err !== null) {
				throw new FieldRuleException($err);
			}
		}
	}

	/** @param bool $secretsLater the AI tools: they never write a secret value, the person types it on the page later */
	public function createRecord(string $userId, int $collectionId, array $data, bool $secretsLater = false, ?string $grp = null): array {
		return $this->change($userId, fn () => $this->createRecordNow($userId, $collectionId, $data, $secretsLater, $grp), $collectionId);
	}

	private function createRecordNow(string $userId, int $collectionId, array $data, bool $secretsLater = false, ?string $grp = null): array {
		$this->requireEditable($userId, $collectionId, self::PERM_EDIT);
		$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($collectionId));
		$this->assertRequired($fieldsJson, $data, [], true, $secretsLater);
		$this->assertFieldRules($fieldsJson, $data, []);
		$this->assertAttachmentsKept($userId, $this->collections->findById($collectionId), $fieldsJson, $data, []);
		$this->checkAttachments($userId, $fieldsJson, $data, []);
		$data = $this->keepForeignKeys($userId, $this->collections->findById($collectionId), $fieldsJson, $data, []);
		$this->keys->check($this->collections->findById($collectionId), $fieldsJson, $data);
		$e = new RecordEntity();
		$e->setCollectionId($collectionId);
		$e->setData(json_encode($data ?: new \stdClass(), JSON_UNESCAPED_UNICODE));
		$e->setReading($this->readingOf($fieldsJson, $data));
		$e->setSort($this->records->maxSort($collectionId) + 1);
		$e->setCreatedAt($this->now());
		$e->setUpdatedAt($this->recordNow());
		$e = $this->records->insert($e);
		$this->rec($userId, 'record.create', $collectionId, $this->l->t('Added: %s', [$this->summaryTitle($fieldsJson, $data)]), self::withView(['kind' => 'del_record', 'id' => (int)$e->getId()], fn () => HistoryView::recordView($fieldsJson, $data)), $grp);
		return $this->getRecord($userId, (int)$e->getId());
	}

	public function updateRecord(string $userId, int $id, array $data, ?string $grp = null, bool $noHistory = false, bool $manualVersion = false, ?string $base = null, bool $checkRules = true, array $released = []): array {
		return $this->change($userId, fn () => $this->updateRecordNow($userId, $id, $data, $grp, $noHistory, $manualVersion, $base, $checkRules, $released), null, $id);
	}

	private function updateRecordNow(string $userId, int $id, array $data, ?string $grp = null, bool $noHistory = false, bool $manualVersion = false, ?string $base = null, bool $checkRules = true, array $released = []): array {
		[$r, $c, , $share] = $this->recordWithPerm($userId, $id, self::PERM_EDIT);
		$this->assertEditable($c);
		// $base: when the writer opened the record. Somebody else's save since then is not
		// silently overwritten (review J18).
		if ($base !== null && $base !== '' && $base !== (string)$r->getUpdatedAt()) {
			throw new ConflictException('conflict');
		}
		$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection((int)$c->getId()));
		$oldData = json_decode($r->getData() ?: '{}', true) ?: [];
		if ($checkRules) {
			$this->assertFieldRules($fieldsJson, $data, $oldData);
		}
		$this->assertAttachmentsKept($userId, $c, $fieldsJson, $data, $oldData);
		$this->checkAttachments($userId, $fieldsJson, $data, $oldData);
		$data = $this->keepForeignKeys($userId, $c, $fieldsJson, $data, $oldData);
		$data = $this->keepHiddenSecrets($userId, $c, $share, $fieldsJson, $data, $oldData);
		$this->keys->check($c, $fieldsJson, $data, $oldData);
		// after the hidden secrets are put back: a share that cannot see them does not send them
		if ($checkRules) {
			// $released: fields the owner is removing or changing the type of; their values are
			// taken out record by record before the fields are saved, so "required" does not
			// hold them. Only the owner, who can change the fields, can say so.
			$required = (string)$c->getUserId() === $userId && $released !== []
				? array_values(array_filter($fieldsJson, fn ($f) => !in_array((string)$f['key'], array_map('strval', $released), true)))
				: $fieldsJson;
			$this->assertRequired($required, $data, $oldData, false);
		}
		$oldReading = (string)$r->getReading();
		$r->setData(json_encode($data ?: new \stdClass(), JSON_UNESCAPED_UNICODE));
		$r->setReading($this->readingOf($fieldsJson, $data));
		$r->setUpdatedAt($this->recordNow());
		// A page only putting plain secret values under the key: no version keeps the plain text.
		$quiet = $noHistory && self::onlyEncrypts($fieldsJson, $oldData, $data) && !$this->journal->suspended();
		if ($quiet) {
			$this->journal->suspend(true);
		}
		// Written only if nobody saved since $base, in the same statement: reading updated_at
		// and then writing let two saves at the same moment both pass (review J18).
		try {
			if ($base !== null && $base !== '') {
				if ($this->records->updateIfUnchanged($r, $base) === 0) {
					throw new ConflictException('conflict');
				}
			} else {
				$this->records->update($r);
			}
		} finally {
			if ($quiet) {
				$this->journal->suspend(false);
			}
		}
		// Silent updates (automatic re-encryption of secret fields) are not user
		// edits and must not enter the snapshot history — undoing one would revert
		// the encryption and expose the plaintext.
		if (!$noHistory) {
			$this->rec($userId, 'record.update', (int)$c->getId(), $this->l->t('Edited: %s', [$this->summaryTitle($fieldsJson, $data)]), self::withView(['kind' => 'set_data', 'id' => $id, 'data' => $oldData, 'after' => self::changedTo($oldData, $data)], fn () => HistoryView::editView($fieldsJson, $oldData, $data)), $grp);
			// A numbered version of the record as it stood just before this write,
			// kept beside it the way EditBase keeps versions beside a document —
			// independent of the account-wide undo log above, and surviving past
			// its retention limit.
			// How many versions are kept, and when, is the collection owner's setting: an
			// editor it was shared with, set to keep one, wiped the owner's versions with a
			// single save (review P3).
			$owner = (string)$c->getUserId();
			$keep = $this->versions->keep($owner);
			if ($keep > 0 && $oldData !== [] && ($manualVersion || $this->versions->when($owner) === 'auto')) {
				$this->keys->part(fn () => $this->versions->take($id, ['data' => $oldData, 'reading' => $oldReading], $keep));   // must not cost the writer their save
			}
		}
		// trash attachments that were replaced or cleared by this edit
		foreach ($fieldsJson as $f) {
			if (in_array($f['type'], self::ATTACH_TYPES, true)) {
				$old = $oldData[$f['key']] ?? '';
				$new = $data[$f['key']] ?? '';
				if ($old !== '' && (string)$old !== (string)$new) {
					$this->keys->later(fn () => $this->images->holdIfOwned($userId, (string)$old, (string)$c->getFilesFolder()));
				}
			}
		}
		return $this->getRecord($userId, $id);
	}

	/** Whether the only difference is secret values that were plain text and are encrypted now. */
	private static function onlyEncrypts(array $fieldsJson, array $old, array $new): bool {
		$secret = [];
		foreach ($fieldsJson as $f) {
			$secret[(string)$f['key']] = !empty($f['secret']);
		}
		foreach ($old + $new as $k => $v) {
			$a = $old[$k] ?? null;
			$b = $new[$k] ?? null;
			if ($a !== $b && !(!empty($secret[(string)$k]) && is_scalar($a) && !str_starts_with((string)$a, 'rbenc1:') && is_string($b) && str_starts_with($b, 'rbenc1:'))) {
				return false;
			}
		}
		return true;
	}

	/** What an edit changed: field => its new value (null: taken out). Undo looks at it to tell its own change from a later one. */
	private static function changedTo(array $old, array $new): array {
		$out = [];
		foreach ($old + $new as $k => $v) {
			if (($old[$k] ?? null) !== ($new[$k] ?? null)) {
				$out[(string)$k] = $new[$k] ?? null;
			}
		}
		return $out;
	}

	/**
	 * Fields that have become secret: their values leave the readings and the snapshot list,
	 * which nobody encrypts. The values themselves are encrypted by the page.
	 */
	private function fieldsMadeSecret(string $userId, int $cid, array $before): void {
		$open = [];
		$titles = false;
		$first = true;
		foreach ($before as $f) {
			if (empty($f['secret'])) {
				$open[(string)$f['key']] = !empty($f['is_title']) || $first;
			}
			$first = false;
		}
		$made = [];
		foreach ($this->fieldsJson($cid) as $f) {
			if (!empty($f['secret']) && isset($open[(string)$f['key']])) {
				$made[] = (string)$f['key'];
				$titles = $titles || $open[(string)$f['key']];
			}
		}
		if ($made === []) {
			return;
		}
		$this->sweep->readings((string)$this->collections->findById($cid)->getUserId(), [$cid]);
		$this->sweep->madeSecret($cid, $made, $titles, fn (string $op): ?string => match ($op) {
			'record.create' => $this->l->t('Added: %s', ['•••']),
			'record.update' => $this->l->t('Edited: %s', ['•••']),
			'record.delete' => $this->l->t('Deleted: %s', ['•••']),
			default => null,
		});
	}

	/**
	 * Fields as an undo puts them back, except that one which is secret now and still holds
	 * encrypted values stays secret: they would show as ciphertext, and what is typed beside
	 * them would be stored as plain text.
	 */
	private function keepSecretFields(int $cid, array $fields): array {
		$now = [];
		foreach ($this->fieldsJson($cid) as $f) {
			$now[(string)$f['key']] = !empty($f['secret']);
		}
		foreach ($fields as $i => $f) {
			if (is_array($f) && empty($f['secret']) && !empty($now[(string)($f['key'] ?? '')]) && $this->sweep->hasCiphertext($cid, (string)$f['key'])) {
				$fields[$i]['secret'] = true;
			}
		}
		return $fields;
	}

	// ---- per-record version history ----

	public function versionKeep(string $userId): int {
		return $this->versions->keep($userId);
	}

	public function setVersionKeep(string $userId, int $n): int {
		return $this->versions->setKeep($userId, $n);
	}

	public function versionWhen(string $userId): string {
		return $this->versions->when($userId);
	}

	public function setVersionWhen(string $userId, string $when): string {
		return $this->versions->setWhen($userId, $when);
	}

	/**
	 * Where a record that is moved or duplicated goes in the collection it lands in: 'front' (the
	 * first the list shows, the default) or 'back' (the owner, 2026-12-17). A setting of the user.
	 */
	public function recordPlacement(string $userId): string {
		return $this->config->getUserValue($userId, Application::APP_ID, 'record_placement', 'front') === 'back' ? 'back' : 'front';
	}

	public function setRecordPlacement(string $userId, string $where): string {
		$where = $where === 'back' ? 'back' : 'front';
		$this->config->setUserValue($userId, Application::APP_ID, 'record_placement', $where);
		return $where;
	}

	/** The versions kept beside a record, newest first. */
	public function recordVersions(string $userId, int $id): array {
		[, $c] = $this->recordWithPerm($userId, $id, self::PERM_VIEW);
		unset($c);
		return $this->versions->list($id);
	}

	/** What one version of a record held: the same shape as getRecord()'s `data`. */
	public function readRecordVersion(string $userId, int $id, int $number): array {
		[, $c, $isOwner, $share] = $this->recordWithPerm($userId, $id, self::PERM_VIEW);
		$snap = $this->versions->read($id, $number);
		$data = is_array($snap['data'] ?? null) ? $snap['data'] : [];
		// a version is read the way the record is: secrets not shared stay with the owner
		$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection((int)$c->getId()));
		return $this->hideSecrets($data, $fieldsJson, $isOwner, $share);
	}

	/**
	 * Put a version back. What is there now becomes #1 first (this is routed
	 * through updateRecord(), which both records the usual undo entry and takes
	 * that version), so restoring can itself be undone either way.
	 */
	public function restoreRecordVersion(string $userId, int $id, int $number): array {
		return $this->change($userId, fn () => $this->restoreRecordVersionNow($userId, $id, $number), null, $id);
	}

	private function restoreRecordVersionNow(string $userId, int $id, int $number): array {
		[, $c] = $this->recordWithPerm($userId, $id, self::PERM_EDIT);
		$this->assertEditable($c);
		$snap = $this->versions->read($id, $number);
		$restoredData = is_array($snap['data'] ?? null) ? $snap['data'] : [];
		if ((string)$c->getUserId() !== $userId) {
			// somebody it is shared with restores the text; the attachments stay the owner's as they are
			$cur = json_decode($this->records->find($id)->getData() ?: '{}', true) ?: [];
			foreach ($this->attachmentFields((int)$c->getId()) as $f) {
				if (array_key_exists($f['key'], $cur)) {
					$restoredData[$f['key']] = $cur[$f['key']];
				} else {
					unset($restoredData[$f['key']]);
				}
			}
		}
		// a version brings back what was there, even where a rule changed since (review P14)
		return $this->updateRecord($userId, $id, $restoredData, null, false, true, null, false);
	}

	/**
	 * Update many records of one collection in a single call (used by find & replace).
	 * The collection is permission-checked once and its fields loaded once, so this is
	 * dramatically faster than one HTTP PUT per record. All edits share $grp for undo.
	 * @param array $updates list of ['id' => int, 'data' => array]
	 * @return int number of records actually updated
	 */
	/**
	 * @return array{updated:int, conflicts:int} conflicts: records somebody else saved after
	 *         the writer loaded them (each update may carry the updated_at it was made from as
	 *         _base); those are left as they are (review J18)
	 */
	public function bulkUpdateRecords(string $userId, int $collectionId, array $updates, ?string $grp = null): array {
		return $this->change($userId, fn () => $this->bulkUpdateRecordsNow($userId, $collectionId, $updates, $grp), $collectionId);
	}

	private function bulkUpdateRecordsNow(string $userId, int $collectionId, array $updates, ?string $grp = null): array {
		[$c, , , $share] = $this->requireEditable($userId, $collectionId, self::PERM_EDIT); // owner/edit + not locked
		// versions follow the owner's setting, as in updateRecord (review P22)
		$owner = (string)$c->getUserId();
		$keep = $this->versions->keep($owner);
		$autoVersion = $keep > 0 && $this->versions->when($owner) === 'auto';
		$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($collectionId));
		$attach = array_values(array_filter($fieldsJson, fn ($f) => in_array($f['type'], self::ATTACH_TYPES, true)));
		$now = $this->recordNow();
		$n = 0;
		$conflicts = 0;
		// every new attachment is checked before anything is written
		foreach ($updates as $u) {
			try {
				$r = $this->records->find((int)($u['id'] ?? 0));
			} catch (DoesNotExistException $e) {
				continue;
			}
			if ((int)$r->getCollectionId() === $collectionId && is_array($u['data'] ?? null)) {
				$old = json_decode($r->getData() ?: '{}', true) ?: [];
				$this->assertFieldRules($fieldsJson, $u['data'], $old);
				$this->assertRequired($fieldsJson, $this->keepHiddenSecrets($userId, $c, $share, $fieldsJson, $u['data'], $old), $old, false);
				$this->assertAttachmentsKept($userId, $c, $fieldsJson, $u['data'], $old);
				$this->checkAttachments($userId, $fieldsJson, $u['data'], $old);
				$this->keys->check($c, $fieldsJson, $u['data'], $old);
			}
		}
		foreach ($updates as $u) {
			$id = (int)($u['id'] ?? 0);
			if ($id <= 0) {
				continue;
			}
			// An update without its data is skipped: it was checked by nothing above and
			// wrote an empty record, attachments and all (review P8).
			if (!isset($u['data']) || !is_array($u['data'])) {
				continue;
			}
			try {
				$r = $this->records->find($id);
			} catch (DoesNotExistException $e) {
				continue;
			}
			if ((int)$r->getCollectionId() !== $collectionId) {
				continue; // never touch a record outside the authorised collection
			}
			$oldData = json_decode($r->getData() ?: '{}', true) ?: [];
			$data = $this->keepForeignKeys($userId, $c, $fieldsJson, $u['data'], $oldData);
			$data = $this->keepHiddenSecrets($userId, $c, $share, $fieldsJson, $data, $oldData);
			$oldReading = (string)$r->getReading();
			$r->setData(json_encode($data ?: new \stdClass(), JSON_UNESCAPED_UNICODE));
			$r->setReading($this->readingOf($fieldsJson, $data));
			$r->setUpdatedAt($now);
			$base = isset($u['_base']) && is_string($u['_base']) ? $u['_base'] : '';
			if ($base !== '') {
				if ($this->records->updateIfUnchanged($r, $base) === 0) {
					$conflicts++;   // saved by somebody else meanwhile: left as it is
					continue;
				}
			} else {
				$this->records->update($r);
			}
			$this->rec($userId, 'record.update', $collectionId, $this->l->t('Edited: %s', [$this->summaryTitle($fieldsJson, $data)]), self::withView(['kind' => 'set_data', 'id' => $id, 'data' => $oldData, 'after' => self::changedTo($oldData, $data)], fn () => HistoryView::editView($fieldsJson, $oldData, $data)), $grp);
			if ($autoVersion && $oldData !== []) {
				$this->keys->part(fn () => $this->versions->take($id, ['data' => $oldData, 'reading' => $oldReading], $keep));   // must not cost the writer their save
			}
			foreach ($attach as $f) {
				$old = $oldData[$f['key']] ?? '';
				$new = $data[$f['key']] ?? '';
				if ($old !== '' && (string)$old !== (string)$new) {
					$this->keys->later(fn () => $this->images->holdIfOwned($userId, (string)$old, (string)$c->getFilesFolder()));
				}
			}
			$n++;
		}
		return ['updated' => $n, 'conflicts' => $conflicts];
	}

	/** Permission-checked delete that returns the data needed to re-create it (for undo). */
	private function deleteRecordCapture(string $userId, int $id): array {
		[$r, $c] = $this->recordWithPerm($userId, $id, self::PERM_DELETE);
		$this->assertEditable($c);
		$data = json_decode($r->getData() ?: '{}', true) ?: [];
		if ((string)$c->getUserId() === $userId) {
			$this->trashDataAttachments($userId, $this->attachmentFields((int)$c->getId()), $data, (string)$c->getFilesFolder());
		}
		$snap = ['id' => $id, 'collectionId' => (int)$c->getId(), 'data' => $data, 'sort' => (int)$r->getSort(), 'createdAt' => (string)$r->getCreatedAt()];
		$this->versions->drop($id);
		$this->records->delete($r);
		return $snap;
	}

	public function deleteRecord(string $userId, int $id): void {
		$this->change($userId, fn () => $this->deleteRecordNow($userId, $id), null, $id);
	}

	private function deleteRecordNow(string $userId, int $id): void {
		$snap = $this->deleteRecordCapture($userId, $id);
		$fj = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection((int)$snap['collectionId']));
		$this->rec($userId, 'record.delete', $snap['collectionId'], $this->l->t('Deleted: %s', [$this->summaryTitle($fj, $snap['data'])]), ['kind' => 'reinsert', 'record' => $snap]);
	}

	public function deleteRecords(string $userId, array $ids): int {
		$first = $ids === [] ? null : (int)reset($ids);
		return $this->change($userId, fn () => $this->deleteRecordsNow($userId, $ids), null, $first);
	}

	private function deleteRecordsNow(string $userId, array $ids): int {
		$snaps = [];
		$cid = null;
		foreach ($ids as $id) {
			try {
				$s = $this->deleteRecordCapture($userId, (int)$id);
				$snaps[] = $s;
				$cid = $s['collectionId'];
			} catch (DoesNotExistException | ForbiddenException | LockedException $e) {
				// skip records the user cannot delete. A record of a locked share among them
				// used to stop the call with a 500, and what was deleted before it had no
				// undo entry (review).
			}
		}
		if ($snaps) {
			$this->rec($userId, 'record.delete_many', $cid, $this->l->t('Delete %s records', [count($snaps)]), ['kind' => 'reinsert_many', 'records' => $snaps]);
		}
		return count($snaps);
	}

	/**
	 * Reassign the registration order (`sort` position) of a collection's records
	 * to match the given id order (position 1..N). Edit permission required. Ids
	 * that don't belong to the collection are ignored; any records omitted from
	 * $orderedIds keep their current relative order, appended after the listed ones.
	 * @return int number of records whose position actually changed
	 */
	public function reorderRecords(string $userId, int $collectionId, array $orderedIds): int {
		return $this->change($userId, fn () => $this->reorderRecordsNow($userId, $collectionId, $orderedIds), $collectionId);
	}

	private function reorderRecordsNow(string $userId, int $collectionId, array $orderedIds): int {
		$this->requireEditable($userId, $collectionId, self::PERM_EDIT);
		$records = $this->records->findForCollection($collectionId);
		$byId = [];
		$prevOrder = [];
		foreach ($records as $r) {
			$byId[(int)$r->getId()] = $r;
			$prevOrder[] = [(int)$r->getId(), (int)$r->getSort()];
		}
		$this->rec($userId, 'record.reorder', $collectionId, $this->l->t('Change record order'), ['kind' => 'reorder', 'orders' => $prevOrder]);

		$seen = [];
		$sequence = [];
		foreach ($orderedIds as $id) {
			$id = (int)$id;
			if (isset($byId[$id]) && !isset($seen[$id])) {
				$sequence[] = $byId[$id];
				$seen[$id] = true;
			}
		}
		// records not mentioned in the payload keep their existing order, at the end
		foreach ($records as $r) {
			$id = (int)$r->getId();
			if (!isset($seen[$id])) {
				$sequence[] = $r;
				$seen[$id] = true;
			}
		}

		$pos = 0;
		$changed = 0;
		foreach ($sequence as $r) {
			$pos++;
			if ((int)$r->getSort() !== $pos) {
				$r->setSort($pos);
				$this->records->update($r);
				$changed++;
			}
		}
		return $changed;
	}

	// ---- fields (append) ----
	/**
	 * Append new fields to a collection (used by transfer "add as new field").
	 * Skips keys that already exist; forces is_title=false. Returns keys added.
	 */
	public function appendFields(string $userId, int $collectionId, array $fields): array {
		return $this->change($userId, fn () => $this->appendFieldsNow($userId, $collectionId, $fields));
	}

	private function appendFieldsNow(string $userId, int $collectionId, array $fields): array {
		$this->assertEditable($this->findOwned($userId, $collectionId)); // ownership + not locked
		$existingFields = $this->fields->findForCollection($collectionId);
		$this->journal->fieldsBefore($collectionId, array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $existingFields));
		$this->rec($userId, 'fields.append', $collectionId, $this->l->t('Add fields'), self::withView(['kind' => 'restore_fields', 'collectionId' => $collectionId, 'fields' => array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $existingFields)],
			fn () => HistoryView::fieldsView([], array_values(array_filter($fields, fn ($f) => is_array($f) && ($f['key'] ?? '') !== '' && !in_array((string)$f['key'], array_map(fn (FieldEntity $x) => $x->getFieldKey(), $existingFields), true))))));
		$existing = [];
		$maxSort = 0;
		foreach ($existingFields as $f) {
			$existing[$f->getFieldKey()] = true;
			$maxSort = max($maxSort, $f->getSort());
		}
		$added = [];
		$i = 1;
		foreach ($fields as $f) {
			$key = (string)($f['key'] ?? '');
			if ($key === '' || isset($existing[$key])) {
				continue;
			}
			$e = new FieldEntity();
			$e->setCollectionId($collectionId);
			$e->setFieldKey(self::cut($key, self::FIELD_KEY_MAX));
			$e->setLabel(self::cut($f['label'] ?? '', self::LABEL_MAX));
			$e->setType(self::cut($f['type'] ?? 'text', self::TYPE_MAX));
			$e->setOptions(!empty($f['options']) ? json_encode($f['options']) : null);
			$e->setRequired(!empty($f['required']));
			$e->setSecret(!empty($f['secret']));
			$e->setIsTitle(false);
			$e->setListShow(array_key_exists('list_show', $f) ? (bool)$f['list_show'] : true);
			$e->setTableShow(array_key_exists('table_show', $f) ? (bool)$f['table_show'] : true);
			$e->setCardShow(array_key_exists('card_show', $f) ? (bool)$f['card_show'] : true);
			$e->setPlaceholder(isset($f['placeholder']) ? self::cut($f['placeholder'], self::PLACEHOLDER_MAX) : null);
			$e->setSort($maxSort + $i);
			$this->fields->insert($e);
			$existing[$key] = true;
			$added[] = $key;
			$i++;
		}
		return $added;
	}

	// ---- bulk insert ----
	/** Insert many records into a collection (ownership already checked). */
	private function bulkInsertRecords(int $collectionId, array $dataArray): int {
		return count($this->bulkInsertRecordsIds($collectionId, $dataArray));
	}

	/** Like bulkInsertRecords() but returns the ids of the inserted records (for undo). */
	private function bulkInsertRecordsIds(int $collectionId, array $dataArray, ?string $place = null, string $listOrder = 'created_desc', array $was = []): array {
		$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($collectionId));
		$ts = $this->now();
		$sort = $this->records->maxSort($collectionId);
		// $place 'front' / 'back': where the new records stand in the list as the collection shows it.
		// The list runs by `sort`, from the highest (newest first, the default) or from the lowest
		// (oldest first); the new ones keep the order they were given in, top to bottom. For a list
		// sorted by name `sort` does not decide, and the page puts them where asked.
		// Without $place they are appended with the highest numbers, as before.
		$n = count($dataArray);
		$desc = $listOrder !== 'created_asc';
		$next = null;   // [the sort of the next new record, the step to the one after]
		if ($place === 'front' || $place === 'back') {
			if ($desc) {   // the highest number is shown first
				$next = $place === 'front' ? [$sort + $n, -1] : [$this->records->minSort($collectionId) - 1, -1];
			} else {       // the lowest number is shown first
				$next = $place === 'front' ? [$this->records->minSort($collectionId) - $n, 1] : [$sort + 1, 1];
			}
		}
		$ids = [];
		foreach (array_values($dataArray) as $i => $data) {
			$data = is_array($data) ? $data : [];
			$e = new RecordEntity();
			$e->setCollectionId($collectionId);
			$e->setData(json_encode($data ?: new \stdClass(), JSON_UNESCAPED_UNICODE));
			$e->setReading($this->readingOf($fieldsJson, $data));
			if ($next !== null) { $e->setSort($next[0]); $next[0] += $next[1]; } else { $e->setSort(++$sort); }
			$e->setCreatedAt($ts);
			// a record brought back ($was) stands where it stood and keeps the day it was made: the
			// older changes still to be undone put records back by these numbers
			if (isset($was[$i]['sort'])) {
				$e->setSort((int)$was[$i]['sort']);
			}
			if (($was[$i]['createdAt'] ?? '') !== '') {
				$e->setCreatedAt((string)$was[$i]['createdAt']);
			}
			$e->setUpdatedAt($ts);
			$e = $this->records->insert($e);
			$ids[] = (int)$e->getId();
		}
		return $ids;
	}

	// ---- transfer (move/copy between collections) ----
	/** Map a source record's data onto the target collection's field keys. */
	private function mapData(array $sourceData, array $cleanMapping, ?string $appendTo, array $sourceFields, array $targetFields = []): array {
		$td = [];
		$used = [];
		// A secret value goes into a secret field, whole and alone, or nowhere: joined to other
		// text its ciphertext could never be opened again, and in an open field it was shown.
		$secret = self::secretKeys($sourceFields);
		$into = self::secretKeys($targetFields);
		$is = static fn (string $k, $v): bool => isset($secret[$k]) || (is_string($v) && str_starts_with($v, 'rbenc1:'));
		$sealed = [];
		foreach ($cleanMapping as $sk => $tk) {
			$v = $sourceData[$sk] ?? null;
			if ($v === null || $v === '') {
				continue;
			}
			if ($is((string)$sk, $v)) {
				if (isset($into[$tk]) && !isset($td[$tk])) {
					$td[$tk] = $v;
					$sealed[$tk] = true;
					$used[$sk] = true;
				}
				continue;
			}
			if (isset($sealed[$tk])) {
				continue;   // beside a secret value: kept with the fields that were not taken over
			}
			$td[$tk] = isset($td[$tk]) ? ($td[$tk] . "\n" . $v) : $v; // collision -> concatenate
			$used[$sk] = true;
		}
		if ($appendTo && !isset($into[$appendTo])) {
			$lines = [];
			foreach ($sourceFields as $f) {
				$k = $f['key'];
				if (isset($used[$k])) {
					continue;
				}
				$v = $sourceData[$k] ?? null;
				if ($v === null || $v === '') {
					continue;
				}
				if ($is((string)$k, $v)) {
					continue;
				}
				$lines[] = $f['label'] . ': ' . $v;
			}
			if (count($lines) > 0) {
				$cur = $td[$appendTo] ?? '';
				$td[$appendTo] = ($cur !== '' ? $cur . "\n" : '') . implode("\n", $lines);
			}
		}
		return $td;
	}

	/** @return array<string,true> */
	private static function secretKeys(array $fieldsJson): array {
		$out = [];
		foreach ($fieldsJson as $f) {
			if (!empty($f['secret'])) {
				$out[(string)$f['key']] = true;
			}
		}
		return $out;
	}

	/** How many secret values of a record are not among what goes to the target. */
	private static function secretsLeft(array $sourceData, array $sourceFields, array $mapped): int {
		$n = 0;
		$secret = self::secretKeys($sourceFields);
		foreach ($sourceData as $k => $v) {
			if (is_scalar($v) && (string)$v !== '' && (isset($secret[(string)$k]) || str_starts_with((string)$v, 'rbenc1:')) && !in_array($v, $mapped, true)) {
				$n++;
			}
		}
		return $n;
	}

	/**
	 * Move or copy records to another collection, remapping fields.
	 * @return array{count: int}
	 */
	public function transferRecords(string $userId, array $opts): array {
		return $this->change($userId, fn () => $this->transferRecordsNow($userId, $opts));
	}

	private function transferRecordsNow(string $userId, array $opts): array {
		$sourceId = (int)($opts['sourceCollectionId'] ?? 0);
		$targetId = (int)($opts['targetCollectionId'] ?? 0);
		$mode = ($opts['mode'] ?? 'copy') === 'move' ? 'move' : 'copy';
		$recordIds = $opts['recordIds'] ?? [];
		if (!is_array($recordIds) || count($recordIds) === 0) {
			throw new \RuntimeException('recordIds is required');
		}

		$srcEntity = $this->findOwned($userId, $sourceId); // transfer is owner-only (both sides)
		$source = $this->getCollection($userId, $sourceId); // fields
		$tgtEntity = $this->findOwned($userId, $targetId); // ownership of target
		$this->assertEditable($tgtEntity); // target is always written to
		if ($mode === 'move') {
			$this->assertEditable($srcEntity); // move also deletes from the source
		}

		if (!empty($opts['addFields']) && is_array($opts['addFields'])) {
			$this->appendFields($userId, $targetId, $opts['addFields']);
		}
		$target = $this->getCollection($userId, $targetId);

		$targetKeys = [];
		foreach ($target['fields'] as $f) {
			$targetKeys[$f['key']] = true;
		}
		$cleanMapping = [];
		foreach (($opts['mapping'] ?? []) as $sk => $tk) {
			if ($tk && isset($targetKeys[$tk])) {
				$cleanMapping[$sk] = $tk;
			}
		}
		$appendTo = (!empty($opts['appendUnmappedTo']) && isset($targetKeys[$opts['appendUnmappedTo']]))
			? (string)$opts['appendUnmappedTo'] : null;

		$otherKey = $this->keys->collectionKeyId($srcEntity) !== $this->keys->collectionKeyId($tgtEntity)
			&& ($srcEntity->getKeyWrap() ?? '') !== ($tgtEntity->getKeyWrap() ?? '');
		$left = 0;
		$mapped = [];
		$moveIds = [];
		foreach ($recordIds as $rid) {
			try {
				$r = $this->records->find((int)$rid);
			} catch (DoesNotExistException $e) {
				continue;
			}
			if ((int)$r->getCollectionId() !== $sourceId) {
				continue; // not from the source collection -> skip (ownership already checked)
			}
			$sourceData = json_decode($r->getData() ?: '{}', true) ?: [];
			// A collection shared with its secrets has a key of its own. An encrypted
			// value copied across to a collection under another key could never be
			// opened there, so it is refused rather than copied (review K3).
			if ($otherKey) {
				foreach ($sourceData as $v) {
					if (is_string($v) && str_starts_with($v, 'rbenc1:')) {
						throw new \RuntimeException('Encrypted secret fields cannot be moved or copied between collections with different keys. Open the secret fields as plain text first, or copy them by hand.');
					}
				}
			}
			// onto an attachment field only a file the owner can open (review P8)
			$td = $this->mapData($sourceData, $cleanMapping, $appendTo, $source['fields'], $target['fields']);
			$left += self::secretsLeft($sourceData, $source['fields'], $td);
			$mapped[] = $this->dropForeignAttachments($userId, $target['fields'], $td);
			$moveIds[] = (int)$r->getId();
		}
		// A move takes the original away: secret values with nowhere to go are asked about first.
		if ($mode === 'move' && $left > 0 && !filter_var($opts['dropSecrets'] ?? false, FILTER_VALIDATE_BOOLEAN)) {
			throw SecretsLeftException::count($left);
		}

		// The files of the attachments go along: left in the source's folder, they went with
		// the source when it (or the record kept there) was deleted.
		$from = (string)$srcEntity->getFilesFolder();
		$to = (string)$tgtEntity->getFilesFolder();
		$attachKeys = $this->attachmentKeys($target['fields']);
		$movedFiles = [];   // file ids that go to the target's folder
		$copiedFiles = [];  // ids of the copies made there
		if ($from !== '' && $to !== '' && $from !== $to && $attachKeys !== []) {
			$stay = $mode === 'move' ? $this->attachmentIdsIn($sourceId, $moveIds) : [];
			foreach ($mapped as $i => $data) {
				foreach ($attachKeys as $k) {
					$id = (string)($data[$k] ?? '');
					if (!preg_match('/^\d+$/', $id) || !$this->images->isInFolder($userId, $id, $from)) {
						continue; // empty, or a file kept somewhere else and only referred to
					}
					if ($mode === 'move' && !isset($stay[$id])) {
						$movedFiles[$id] = true;
						continue;
					}
					// still used where it is: the target gets its own copy
					$new = $this->images->copyInto($userId, $id, $to);
					if ($new !== null) {
						$mapped[$i][$k] = $new;
						$copiedFiles[] = $new;
						$this->keys->onFailure(fn () => $this->images->trashIfOwned($userId, (string)$new, $to));
					}
				}
			}
		}

		$createdIds = $this->bulkInsertRecordsIds($targetId, $mapped, $this->recordPlacement($userId), (string)$tgtEntity->getRecordSort());
		foreach (array_keys($movedFiles) as $id) {
			$this->keys->later(fn () => $this->images->moveInto($userId, (string)$id, $to));
		}
		$movedBack = [];
		if ($mode === 'move') {
			foreach ($moveIds as $mid) {
				try {
					$r = $this->records->find($mid);
					$movedBack[] = ['id' => (int)$mid, 'collectionId' => $sourceId, 'data' => json_decode($r->getData() ?: '{}', true) ?: [], 'sort' => (int)$r->getSort(), 'createdAt' => (string)$r->getCreatedAt()];
					$this->versions->drop((int)$r->getId());
					$this->records->delete($r);
				} catch (DoesNotExistException $e) {
					// skip
				}
			}
		}
		if ($mode === 'move') {
			foreach ($moveIds as $i => $mid) {
				if (isset($createdIds[$i])) {
					$this->journal->movedTo($sourceId, (int)$mid, (int)$createdIds[$i]);
				}
			}
		}
		// Seen from the collection they left, moved records are deleted records: the
		// move is kept there as well, and undoing either one puts them back (owner,
		// 2026-09-29). The two entries are one group, and only one carries the undo.
		$grp = $mode === 'move' ? ('xfer-' . bin2hex(random_bytes(8))) : null;
		$this->rec($userId, 'record.transfer', $targetId,
			$mode === 'move' ? $this->l->t('Move %s records', [count($createdIds)]) : $this->l->t('Copy %s records', [count($createdIds)]),
			self::withView(['kind' => 'undo_transfer', 'createdIds' => $createdIds, 'restore' => $movedBack,
				'fromFolder' => $from, 'toFolder' => $to, 'copiedFiles' => $copiedFiles], fn () => ['m' => $mode, 'n' => count($createdIds),
				'from' => HistoryView::cut((string)$srcEntity->getName()), 'to' => HistoryView::cut((string)$tgtEntity->getName())]), $grp);
		if ($mode === 'move' && $sourceId !== $targetId) {
			$this->rec($userId, 'record.transfer', $sourceId,
				$this->l->t('Move %s records to “%s” (deleted here)', [count($createdIds), (string)$tgtEntity->getName()]),
				['kind' => 'none', 'view' => ['m' => 'move', 'n' => count($createdIds), 'to' => HistoryView::cut((string)$tgtEntity->getName())]], $grp);
		}
		return ['count' => count($createdIds), 'ids' => $createdIds, 'placement' => $this->recordPlacement($userId), 'secrets_left' => $left];
	}

	// ---- CSV import ----
	/** @return array{collectionId: int, imported: int} */
	public function importCommit(string $userId, string $csv, array $collectionMeta, array $columns, ?IL10N $l = null): array {
		return $this->change($userId, fn () => $this->importCommitNow($userId, $csv, $collectionMeta, $columns, $l));
	}

	private function importCommitNow(string $userId, string $csv, array $collectionMeta, array $columns, ?IL10N $l = null): array {
		$l = $l ?? $this->l;
		$built = DataImport::buildRecords($csv, $columns);
		// Values encrypted with a key that is not the one in use would never open again.
		$key = DataImport::keyOf($csv);
		if (isset($key['key_id']) && $this->keys->masterId($userId) !== (isset($key['key_wrap']) ? ($key['master_id'] ?? '') : $key['key_id'])) {
			throw new \RuntimeException('This file holds values encrypted with another key, so it cannot be imported.');
		}
		$c = $this->createCollection($userId, [
			'name' => $collectionMeta['name'] ?? $l->t('Imported data'),
			'icon' => $collectionMeta['icon'] ?? '📥',
			'color' => $collectionMeta['color'] ?? '#0ea5e9',
			'fields' => $built['fields'],
		], $l);
		if (isset($key['key_id'], $key['key_wrap'])) {   // they are under the collection's own key: it comes along
			$e = $this->collections->findForUser((int)$c['id'], $userId);
			$e->setKeyWrap($key['key_wrap']);
			$this->collections->update($e);
			$this->keys->named($userId, (int)$c['id'], $key['key_id']);
		}
		$imported = $this->bulkInsertRecords((int)$c['id'], $built['records']);
		return ['collectionId' => (int)$c['id'], 'imported' => $imported];
	}

	// ---- export ----
	private function sanitizeFilename(string $name): string {
		$name = str_replace(['/', '\\', "\0", ':', '*', '?', '"', '<', '>', '|'], '-', $name);
		$name = trim($name, " \t.");
		return $name !== '' ? mb_substr($name, 0, 120) : 'collection';
	}

	/** A stored value as text: a number with all its digits (a cast to string keeps 14), a list as the page joins it. */
	private static function text($v): string {
		return is_float($v) ? (string)json_encode($v) : (is_array($v) ? implode(', ', array_filter($v, 'is_scalar')) : (string)$v);
	}

	/**
	 * Export a collection as CSV or JSON.
	 * @return array{filename: string, mime: string, content: string}
	 */
	public function exportCollection(string $userId, int $id, string $format): array {
		[$c, , $isOwner, $share] = $this->resolve($userId, $id); // owner or any share recipient may export
		$fields = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($id));
		$rows = [];
		foreach ($this->records->findForCollection($id) as $r) {
			$j = $r->jsonSerialize();
			$j['data'] = $this->hideSecrets(is_array($j['data']) ? $j['data'] : [], $fields, $isOwner, $share);
			$rows[] = $j;
		}
		usort($rows, fn ($a, $b) => $a['id'] - $b['id']);
		$base = $this->sanitizeFilename($c->getName());

		if ($format === 'json') {
			$obj = [
				'app' => 'RegiBase',
				'version' => 1,
				'collection' => [
					'name' => $c->getName(),
					'icon' => $c->getIcon(),
					'color' => $c->getColor(),
					'description' => $c->getDescription() ?? '',
					'view' => $c->getView(),
					'record_sort' => $c->getRecordSort(),
					'key_head' => $c->getKeyHead(),
					'key_sep' => $c->getKeySep(),
					'key_sep_char' => $c->getKeySepChar(),
				],
				'fields' => $fields,
				'records' => array_map(fn ($r) => $r['data'], $rows),
			];
			$sealed = array_filter($obj['records'], fn ($d) => array_filter($d, fn ($v) => is_string($v) && str_starts_with($v, 'rbenc1:')) !== []);
			if ($sealed !== []) {
				// which key opens them, so that an import can tell; a key itself is only here wrapped
				$obj['encryption'] = ['key_id' => $this->keys->collectionKeyId($c)]
					+ ($isOwner && ($c->getKeyWrap() ?? '') !== '' ? ['key_wrap' => $c->getKeyWrap(), 'master_id' => $this->keys->masterId($userId)] : []);
			}
			return [
				'filename' => $base . '.json',
				'mime' => 'application/json; charset=UTF-8',
				'content' => json_encode($obj, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT),
			];
		}

		// CSV: header row of field labels, then one row per record.
		$lines = [];
		$lines[] = implode(',', array_map(fn ($f) => CsvImport::cell((string)$f['label']), $fields));
		foreach ($rows as $r) {
			$cells = [];
			foreach ($fields as $f) {
				$cells[] = CsvImport::cell(self::text($r['data'][$f['key']] ?? ''));
			}
			$lines[] = implode(',', $cells);
		}
		$content = "\xEF\xBB\xBF" . implode("\r\n", $lines) . "\r\n"; // BOM for Excel
		return [
			'filename' => $base . '.csv',
			'mime' => 'text/csv; charset=UTF-8',
			'content' => $content,
		];
	}

	// ---- full backup / restore ----

	/**
	 * Everything needed to reconstruct the user's RegiBase data.
	 * @return array{struct: array, attachmentIds: string[]}
	 */
	public function exportAll(string $userId): array {
		$collections = [];
		$attachmentIds = [];
		foreach ($this->collections->findAllForUser($userId) as $c) {
			$cid = (int)$c->getId();
			$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($cid));
			$attachKeys = array_values(array_filter($fieldsJson, fn ($f) => in_array($f['type'], self::ATTACH_TYPES, true)));
			$records = [];
			foreach ($this->records->findForCollection($cid) as $r) {
				$j = $r->jsonSerialize();
				$data = is_array($j['data'] ?? null) ? $j['data'] : [];
				foreach ($attachKeys as $f) {
					$v = $data[$f['key']] ?? '';
					if ($v !== '' && $v !== null && preg_match('/^\d+$/', (string)$v)) {
						$attachmentIds[(string)$v] = true;
					}
				}
				$records[] = ['data' => $data, 'created_at' => (string)$r->getCreatedAt(), 'sort' => (int)$r->getSort()];
			}
			$cj = $c->jsonSerialize();
			// who it is shared with, as it is stored (hashes and wrapped keys, never a password)
			$shares = array_map(fn (ShareEntity $sh) => self::shareDump($sh), $this->shares->findForCollection($cid));
			$collections[] = [
				'name' => $cj['name'] ?? '',
				'icon' => $cj['icon'] ?? '📁',
				'color' => $cj['color'] ?? '#3b82f6',
				'description' => $cj['description'] ?? '',
				'view' => $cj['view'] ?? 'list',
				'record_sort' => $cj['record_sort'] ?? 'created_desc',
				'key_head' => $cj['key_head'] ?? false,
				'key_sep' => $cj['key_sep'] ?? 'space',
				'key_sep_char' => $cj['key_sep_char'] ?? '',
				// the collection's own key (wrapped with the master key), or its secrets cannot be read after a restore
				'key_wrap' => $cj['key_wrap'] ?? null,
				// settings a restore used to lose: a hidden collection came back in plain view,
				// unlocked, in another order, with a different save folder (review P10, K6)
				'secret' => (bool)$c->getSecret(),
				'secret_hash' => $c->getSecretHash(),
				'locked' => (bool)$c->getLocked(),
				'files_folder' => (string)$c->getFilesFolder(),
				'map_provider' => (string)$c->getMapProvider(),
				'sort' => (int)$c->getSort(),
				'shares' => $shares,
				'category' => CategoryStore::of($this->config, $userId, $cid)['name'] ?? '',
				'fields' => $fieldsJson,
				'records' => $records,
			];
		}
		$templates = array_map(fn ($t) => [
			'tpl_key' => (string)$t->getTplKey(), 'builtin_key' => $t->getBuiltinKey(), 'name' => (string)$t->getName(), 'icon' => (string)$t->getIcon(),
			'color' => (string)$t->getColor(), 'description' => (string)$t->getDescription(), 'fields' => (string)$t->getFields(), 'sort' => (int)$t->getSort(),
		], \OCP\Server::get(\OCA\RegiBase\Db\TemplateMapper::class)->findAllForUser($userId));
		return [
			'struct' => ['app' => 'RegiBase', 'backup_version' => 2, 'exported_at' => $this->now(), 'collections' => $collections, 'templates' => $templates,
				'categories' => CategoryStore::all($this->config, $userId)],
			'attachmentIds' => array_keys($attachmentIds),
		];
	}

	/**
	 * Replace ALL of the user's collections/records with the backup's contents.
	 * $fileIdMap maps old attachment fileIds → freshly restored fileIds.
	 * $mode: 'overwrite' (wipe then restore) | 'merge' (add only non-duplicate
	 * records into same-name collections) | 'add' (always create new collections).
	 * @return array{collections: int, records: int, mode: string}
	 */
	/**
	 * Names of the user's hidden (secret) collections not opened in this session that a restore
	 * in $mode would have to change: every one for an overwrite (they are deleted first), those
	 * whose name a collection of the backup has for a merge. A hidden collection is "not found"
	 * until its 6-digit key is given, so such a restore used to stop half way and end with
	 * "could not be completed", no reason given (review). It is refused up front instead.
	 * @return string[]
	 */
	public function closedSecretsInTheWay(string $userId, array $struct, string $mode): array {
		if ($mode !== 'overwrite' && $mode !== 'merge') {
			return [];
		}
		$names = [];
		foreach (($struct['collections'] ?? []) as $col) {
			if (is_array($col)) {
				$names[(string)($col['name'] ?? 'RegiBase')] = true;
			}
		}
		$out = [];
		foreach ($this->collections->findAllForUser($userId) as $c) {
			if (!$c->getSecret() || $this->secretOpen((int)$c->getId())) {
				continue;
			}
			if ($mode === 'overwrite' || isset($names[(string)$c->getName()])) {
				$out[] = (string)$c->getName();
			}
		}
		return $out;
	}

	public function importAll(string $userId, array $struct, array $fileIdMap, string $mode = 'overwrite'): array {
		return $this->change($userId, fn () => $this->importAllNow($userId, $struct, $fileIdMap, $mode));
	}

	private function importAllNow(string $userId, array $struct, array $fileIdMap, string $mode = 'overwrite'): array {
		if (!in_array($mode, ['overwrite', 'merge', 'add'], true)) {
			$mode = 'overwrite';
		}
		if ($this->closedSecretsInTheWay($userId, $struct, $mode) !== []) {
			throw new SecretCollectionsClosedException('Open the secret collections with their 6-digit key first, then restore again.');
		}
		// The old attachments are only moved to the trash by the caller once everything
		// has been written (an overwrite that failed half way used to leave the records
		// pointing at files already in the trash, review K16).
		$oldAttachments = [];
		$oldIds = [];
		$oldFolders = [];
		// Where the collections there are now are filed, by name (a secret category first):
		// a backup from before categories were kept in it says nothing about them.
		$filedNow = [];
		foreach ($this->collections->findAllForUser($userId) as $c) {
			$where = CategoryStore::of($this->config, $userId, (int)$c->getId());
			if ($where !== null && !CategoryStore::isSecret($filedNow[(string)$c->getName()] ?? null)) {
				$filedNow[(string)$c->getName()] = $where;
			}
		}
		$backupCats = is_array($struct['categories'] ?? null) ? $struct['categories'] : [];
		$backupMeta = is_array($backupCats['meta'] ?? null) ? $backupCats['meta'] : [];
		if ($mode === 'overwrite') {
			// the categories of the backup, the empty ones among them
			foreach ((is_array($backupCats['order'] ?? null) ? $backupCats['order'] : []) as $n) {
				if (is_string($n)) {
					CategoryStore::ensure($this->config, $userId, $n, is_array($backupMeta[$n] ?? null) ? $backupMeta[$n] : null);
				}
			}
		}
		if ($mode === 'overwrite') {
			foreach ($this->collections->findAllForUser($userId) as $c) {
				$cid0 = (int)$c->getId();
				$oldIds[] = $cid0;
				if ((string)$c->getFilesFolder() !== '') {
					$oldFolders[(string)$c->getFilesFolder()] = true;
				}
				$keys0 = $this->attachmentKeys(array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($cid0)));
				foreach ($this->records->findForCollection($cid0) as $r) {
					$d = json_decode($r->getData() ?: '{}', true) ?: [];
					foreach ($keys0 as $k) {
						if (preg_match('/^\d+$/', (string)($d[$k] ?? ''))) {
							$oldAttachments[(string)$d[$k]] = (string)$c->getFilesFolder();
						}
					}
				}
				$this->deleteCollection($userId, $cid0, false, false);
			}
			// A backup put back in place of everything is the state to return to, and
			// the snapshots and versions of what was there before would name
			// collections and records that are gone: they go too (owner, 2026-09-29).
			$this->journal->dropForCollections($oldIds);
			foreach ($oldIds as $old) {
				// of everybody who changed them: the values in it are under a key that may go now
				$this->history->clearCollection((int)$old);
			}
			$this->restoreTemplates($userId, is_array($struct['templates'] ?? null) ? $struct['templates'] : [], true);
		} elseif (is_array($struct['templates'] ?? null)) {
			$this->restoreTemplates($userId, $struct['templates'], false);
		}

		// For merge: index existing collections by name + the signatures of their records.
		$existingByName = [];
		if ($mode === 'merge') {
			foreach ($this->collections->findAllForUser($userId) as $c) {
				$cid = (int)$c->getId();
				$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($cid));
				$attachKeys = $this->attachmentKeys($fieldsJson);
				$sigs = [];
				foreach ($this->records->findForCollection($cid) as $r) {
					$rd = $r->jsonSerialize();
					$rd = is_array($rd['data'] ?? null) ? $rd['data'] : [];
					$sigs[$this->recordSignature($rd, $attachKeys)][] = self::attachmentsOf($rd, $attachKeys);
				}
				$name = (string)$c->getName();
				if (!isset($existingByName[$name])) {
					$existingByName[$name] = ['id' => $cid, 'sigs' => $sigs, 'wrap' => (string)($c->getKeyWrap() ?? ''), 'locked' => (bool)$c->getLocked()];
				}
			}
		}

		$colCount = 0;
		$recCount = 0;
		foreach (($struct['collections'] ?? []) as $col) {
			$fields = is_array($col['fields'] ?? null) ? $col['fields'] : [];
			$attachKeys = $this->attachmentKeys($fields);
			$name = (string)($col['name'] ?? 'RegiBase');

			// Records under a collection key of their own only go into a collection under
			// the same key; otherwise they come back as a collection of their own.
			// A collection locked against editing is not merged into: it comes back as a new one.
			if ($mode === 'merge' && isset($existingByName[$name]) && $existingByName[$name]['wrap'] === (string)($col['key_wrap'] ?? '')
				&& !$existingByName[$name]['locked']) {
				$cid = $existingByName[$name]['id'];
				// The fields are matched by key, else by name and type; the rest are added. A
				// collection made separately under the same name has other keys, and the merged
				// values used to sit under keys no column showed (review K7).
				$keyMap = $this->matchFields($userId, $cid, $fields);
				$attachNow = $this->attachmentKeys(array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($cid)));
				$renamed = static function (array $data) use ($keyMap): array {
					$out = [];
					foreach ($data as $k => $v) {
						$out[$keyMap[(string)$k] ?? (string)$k] = $v;
					}
					return $out;
				};
				// The records of the backup by their values. Of those with the same values and other
				// attachments (photos without a word to them) each is a record of its own.
				$groups = [];
				foreach (($col['records'] ?? []) as $rec) {
					$was = is_array($rec['data'] ?? null) ? $rec['data'] : [];
					$data = $renamed($this->remapAttachments($userId, $was, $attachKeys, $fileIdMap));
					$files = self::attachmentsOf($renamed($was), $attachNow);
					$groups[$this->recordSignature($data, $attachNow)][json_encode($files)] ??= [$files, $data];
				}
				$dataArray = [];
				foreach ($groups as $sig => $group) {
					$there = $existingByName[$name]['sigs'][$sig] ?? [];
					$more = count($group) - count($there);   // attachments restored before have other numbers now
					foreach ($group as [$files, $data]) {
						if ($more > 0 && !in_array($files, $there, true) && ($files !== [] || $there === [])) {
							$dataArray[] = $data;
							$existingByName[$name]['sigs'][$sig][] = $files;
							$more--;
						}
					}
				}
				$recCount += $this->bulkInsertRecords($cid, $dataArray);
				continue;
			}

			// overwrite / add / merge-with-no-matching-collection → create a new collection.
			// Its own save folder goes in with it (the same checks as one set in the settings):
			// the default "<base>/<name>" used to be made first and left behind empty (review).
			$created = $this->createCollection($userId, [
				'name' => $name,
				'icon' => $col['icon'] ?? '📁',
				'color' => $col['color'] ?? '#3b82f6',
				'description' => $col['description'] ?? '',
				'view' => $col['view'] ?? 'list',
				'key_head' => $col['key_head'] ?? false,
				'key_sep' => $col['key_sep'] ?? 'space',
				'key_sep_char' => $col['key_sep_char'] ?? '',
				'files_folder' => is_string($col['files_folder'] ?? null) ? $col['files_folder'] : '',
				'fields' => $fields,
			]);
			$cid = (int)$created['id'];
			$now = $filedNow[$name] ?? null;
			$cat = is_string($col['category'] ?? null) ? CategoryStore::name($col['category']) : null;
			// no word in the backup, or "none" for what is in a secret category now: as it is now
			if ($cat === null || ($cat === '' && CategoryStore::isSecret($now))) {
				CategoryStore::file($this->config, $userId, $cid, (string)($now['name'] ?? ''), $now['meta'] ?? null);
			} else {
				CategoryStore::file($this->config, $userId, $cid, $cat, is_array($backupMeta[$cat] ?? null) ? $backupMeta[$cat] : null);
			}
			$ce = $this->collections->findForUser($cid, $userId);
			if (!empty($col['key_wrap'])) {
				$ce->setKeyWrap((string)$col['key_wrap']);
			}
			if (!empty($col['secret']) && is_string($col['secret_hash'] ?? null) && $col['secret_hash'] !== '') {
				$ce->setSecret(true);
				$ce->setSecretHash($col['secret_hash']);
			}
			$ce->setLocked(!empty($col['locked']));
			// an empty choice is left unset, as the collection had it (not stored as '')
			if (is_string($col['map_provider'] ?? null) && $col['map_provider'] !== '' && in_array($col['map_provider'], self::MAP_PROVIDERS, true)) {
				$ce->setMapProvider($col['map_provider']);
			}
			if ($mode === 'overwrite' && isset($col['sort'])) {
				$ce->setSort((int)$col['sort']);
			}
			$this->collections->update($ce);
			if (!empty($col['key_wrap'])) {
				$this->keys->named($userId, $cid);
			}
			$recs = [];
			foreach (($col['records'] ?? []) as $rec) {
				$recs[] = ['data' => $this->remapAttachments($userId, is_array($rec['data'] ?? null) ? $rec['data'] : [], $attachKeys, $fileIdMap)]
					+ array_intersect_key($rec, ['created_at' => 1, 'sort' => 1]);
			}
			$recCount += $this->insertRestored($cid, $recs);
			// the shares come back only with a full overwrite, and only to people and groups that still exist
			if ($mode === 'overwrite') {
				foreach ((is_array($col['shares'] ?? null) ? $col['shares'] : []) as $sh) {
					$this->restoreShare($userId, $cid, is_array($sh) ? $sh : []);
				}
			}
			$colCount++;
		}
		// old attachments the restored records still point at stay where they are; copies made for
		// records that were there already (a merge) are of no use
		$unused = array_flip(array_map('strval', $fileIdMap));
		foreach ($this->collections->findAllForUser($userId) as $c) {
			$keys1 = $this->attachmentKeys(array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection((int)$c->getId())));
			foreach ($this->records->findForCollection((int)$c->getId()) as $r) {
				$d = json_decode($r->getData() ?: '{}', true) ?: [];
				foreach ($keys1 as $k) {
					unset($oldAttachments[(string)($d[$k] ?? '')], $unused[(string)($d[$k] ?? '')]);
				}
			}
		}
		if ($mode === 'overwrite') {
			// Last, so that making the collections of the backup again leaves no
			// snapshot either: undoing one would take the restored collection away.
			$this->history->clearForUser($userId);
		}
		return ['collections' => $colCount, 'records' => $recCount, 'mode' => $mode, '_trash' => $oldAttachments, '_held' => array_keys($oldFolders), '_unused' => array_keys($unused)];
	}

	/**
	 * For a merge: which existing field each field of the backup goes into (same key and type,
	 * else same name and type), adding the ones that have no match. @return array<string,string>
	 */
	private function matchFields(string $userId, int $cid, array $fields): array {
		$existing = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($cid));
		$byKey = [];
		$byLabel = [];
		// The secret flag is part of the match: a backup's secret field merged into a plain one
		// showed its ciphertext, and a plain one merged into a secret field left plain text
		// on the server (review, second look).
		$sig = static fn (array $f): string => (string)($f['type'] ?? 'text') . "\0" . (!empty($f['secret']) ? 's' : '');
		foreach ($existing as $f) {
			$byKey[(string)$f['key']] = $sig($f);
			$byLabel[mb_strtolower(trim((string)$f['label'])) . "\0" . $sig($f)][] = (string)$f['key'];
		}
		$map = [];
		$taken = [];
		$add = [];
		foreach ($fields as $f) {
			$bk = (string)($f['key'] ?? '');
			$type = $sig($f);
			if ($bk === '') {
				continue;
			}
			if (($byKey[$bk] ?? null) === $type && !isset($taken[$bk])) {
				$map[$bk] = $bk;
				$taken[$bk] = true;
				continue;
			}
			foreach ($byLabel[mb_strtolower(trim((string)($f['label'] ?? ''))) . "\0" . $type] ?? [] as $ek) {
				if (!isset($taken[$ek])) {
					$map[$bk] = $ek;
					$taken[$ek] = true;
					continue 2;
				}
			}
			$nk = $bk;
			for ($n = 2; isset($byKey[$nk]) || isset($taken[$nk]); $n++) {
				$nk = $bk . '_' . $n;
			}
			$map[$bk] = $nk;
			$taken[$nk] = true;
			$add[] = ['key' => $nk] + $f;
		}
		if ($add) {
			$this->appendFields($userId, $cid, $add);
		}
		return $map;
	}

	/** Move to the trash the old attachments a finished overwrite restore no longer uses. */
	public function trashAfterRestore(string $userId, array $oldAttachments, array $heldFolders = []): void {
		foreach ($oldAttachments as $id => $folder) {
			$this->images->trashIfOwned($userId, (string)$id, (string)$folder);
		}
		// and what was held for the snapshots and versions that went with the restore
		foreach ($heldFolders as $folder) {
			foreach ($this->images->heldIds($userId, (string)$folder) as $id) {
				$this->images->trashIfOwned($userId, (string)$id, (string)$folder);
			}
		}
	}

	/** Records from a backup, with their own dates and order when the backup has them. */
	private function insertRestored(int $collectionId, array $recs): int {
		$fieldsJson = array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($collectionId));
		$ts = $this->now();
		$sort = $this->records->maxSort($collectionId);
		$n = 0;
		foreach ($recs as $rec) {
			$data = is_array($rec['data'] ?? null) ? $rec['data'] : [];
			$e = new RecordEntity();
			$e->setCollectionId($collectionId);
			$e->setData(json_encode($data ?: new \stdClass(), JSON_UNESCAPED_UNICODE));
			$e->setReading($this->readingOf($fieldsJson, $data));
			$e->setSort(isset($rec['sort']) ? (int)$rec['sort'] : ++$sort);
			$e->setCreatedAt(is_string($rec['created_at'] ?? null) && $rec['created_at'] !== '' ? $rec['created_at'] : $ts);
			$e->setUpdatedAt($ts);
			$this->records->insert($e);
			$n++;
		}
		return $n;
	}

	private function restoreShare(string $ownerUid, int $cid, array $sh): void {
		$type = ($sh['type'] ?? 'user') === 'group' ? 'group' : 'user';
		$to = (string)($sh['recipient'] ?? '');
		if ($to === '' || $to === $ownerUid || ($type === 'user' ? $this->userManager->get($to) === null : !$this->groupManager->groupExists($to))) {
			return;
		}
		// A backup is written by its user and can say anything: its shares follow the same
		// rules as shares made on the page — the Nextcloud sharing policy, one share per
		// recipient, a real end date (review, second look).
		try {
			$this->checkSharePolicy($ownerUid, $type, $to);
			$expires = $this->cleanDate($sh['expires_at'] ?? null);
		} catch (\RuntimeException $e) {
			return;
		}
		if ($this->shares->findOne($cid, $to, $type) !== null) {
			return;
		}
		$s = new ShareEntity();
		$s->setCollectionId($cid);
		$s->setOwnerUid($ownerUid);
		$s->setRecipientUid($to);
		$s->setRecipientType($type);
		$s->setPerm(isset(self::PERM_RANK[(string)($sh['perm'] ?? '')]) ? (string)$sh['perm'] : self::PERM_VIEW);
		foreach (['PwHash' => 'pw_hash', 'AuthSalt' => 'auth_salt', 'EncKey' => 'enc_key', 'EncSalt' => 'enc_salt'] as $set => $k) {
			$s->{'set' . $set}(is_string($sh[$k] ?? null) && $sh[$k] !== '' ? $sh[$k] : null);
		}
		if (($s->getPwHash() ?? '') === '') {
			// a wrapped key needs a share password to open it, as addShare requires
			$s->setEncKey(null);
			$s->setEncSalt(null);
			$s->setAuthSalt(null);
		}
		if (($this->collections->findById($cid)->getKeyWrap() ?? '') === '') {
			// a copy of a key the collection does not have (any more) would encrypt what nobody else can open
			$s->setEncKey(null);
			$s->setEncSalt(null);
		}
		$s->setExpiresAt($expires);
		$s->setCreatedAt(is_string($sh['created_at'] ?? null) && $sh['created_at'] !== '' ? $sh['created_at'] : $this->now());
		if (ShareEntity::isPast($s->getExpiresAt(), ShareEntity::ownerZone($ownerUid))) {
			return; // it ran out while it was in the backup
		}
		$this->shares->insert($s);
	}

	/** Templates from a backup: all of them replace the user's own on an overwrite; otherwise only new ones are added. */
	private function restoreTemplates(string $userId, array $list, bool $replace): void {
		$tm = \OCP\Server::get(\OCA\RegiBase\Db\TemplateMapper::class);
		$have = [];
		foreach ($tm->findAllForUser($userId) as $t) {
			if ($replace) {
				$tm->delete($t);
			} else {
				$have[(string)$t->getTplKey()] = true;
			}
		}
		foreach ($list as $t) {
			if (!is_array($t) || !is_string($t['tpl_key'] ?? null) || $t['tpl_key'] === '' || isset($have[$t['tpl_key']])) {
				continue;
			}
			$e = new \OCA\RegiBase\Db\TemplateEntity();
			$e->setUserId($userId);
			$e->setTplKey($t['tpl_key']);
			$e->setBuiltinKey(is_string($t['builtin_key'] ?? null) ? $t['builtin_key'] : null);
			$e->setName((string)($t['name'] ?? ''));
			$e->setIcon((string)($t['icon'] ?? '📁'));
			$e->setColor((string)($t['color'] ?? '#3b82f6'));
			$e->setDescription((string)($t['description'] ?? ''));
			$e->setFields(is_string($t['fields'] ?? null) ? $t['fields'] : json_encode($t['fields'] ?? [], JSON_UNESCAPED_UNICODE));
			$e->setSort((int)($t['sort'] ?? 0));
			$e->setCreatedAt($this->now());
			$e->setUpdatedAt($this->now());
			$tm->insert($e);
			$have[$t['tpl_key']] = true;
		}
	}

	/** Insert many records (from data arrays) into a collection the user owns. */
	public function bulkAddRecords(string $userId, int $collectionId, array $dataArray): int {
		return $this->change($userId, fn () => $this->bulkAddRecordsNow($userId, $collectionId, $dataArray));
	}

	private function bulkAddRecordsNow(string $userId, int $collectionId, array $dataArray): int {
		$this->assertEditable($this->findOwned($userId, $collectionId)); // owner + not locked
		$ids = $this->bulkInsertRecordsIds($collectionId, $dataArray);
		if ($ids) {
			$this->rec($userId, 'record.bulk_add', $collectionId, $this->l->t('Import %s records', [count($ids)]), self::withView(['kind' => 'del_many', 'ids' => $ids], fn () => HistoryView::bulkView(
				array_map(fn (FieldEntity $f) => $f->jsonSerialize(), $this->fields->findForCollection($collectionId)), $dataArray)));
		}
		return count($ids);
	}

	// ---- shares (internal sharing between users) ----

	/** List a collection's shares (owner only). @return array[] */
	public function listShares(string $ownerUid, int $collectionId): array {
		$this->findOwned($ownerUid, $collectionId); // owner only
		$list = $this->shares->findForCollection($collectionId);
		foreach ($list as $s) {
			$this->purgeIfExpired($s);
		}
		return array_map(fn (ShareEntity $s) => $s->jsonSerialize() + ['paused' => !$this->shareAllowedNow($s)], $list);
	}

	/**
	 * Share a collection with another user or a whole group (owner only).
	 * $recipientType: 'user' | 'group'.
	 * $auth/$authSalt: a value derived from the share password in the page, and its salt. The
	 * password itself never reaches the server (review K3): the server keeps a hash of $auth.
	 * $encKey/$encSalt: the COLLECTION's own key wrapped with the share password (optional;
	 * lets the recipient read the secret fields). Never the owner's master key.
	 * $expiresAt: YYYY-MM-DD, the last day the share works; null for no end.
	 */
	public function addShare(string $ownerUid, int $collectionId, string $recipientUid, string $perm,
		?string $auth, ?string $authSalt, ?string $encKey, ?string $encSalt, ?string $expiresAt, string $recipientType = 'user'): array {
		return $this->change($ownerUid, fn () => $this->addShareNow($ownerUid, $collectionId, $recipientUid, $perm, $auth, $authSalt, $encKey, $encSalt, $expiresAt, $recipientType));
	}

	private function addShareNow(string $ownerUid, int $collectionId, string $recipientUid, string $perm,
		?string $auth, ?string $authSalt, ?string $encKey, ?string $encSalt, ?string $expiresAt, string $recipientType = 'user'): array {
		$this->findOwned($ownerUid, $collectionId); // owner only
		$recipientType = ($recipientType === 'group') ? 'group' : 'user';
		if ($recipientType === 'user') {
			if ($recipientUid === $ownerUid) {
				throw new \RuntimeException('Cannot share with yourself');
			}
			if ($this->userManager->get($recipientUid) === null) {
				throw new \RuntimeException('No such user');
			}
		} else {
			if (!$this->groupManager->groupExists($recipientUid)) {
				throw new \RuntimeException('No such group');
			}
		}
		$this->checkSharePolicy($ownerUid, $recipientType, $recipientUid);
		if ($encKey !== null && $encKey !== '') {
			$this->keys->checkKey($this->collections->findById($collectionId));
		}
		if (!isset(self::PERM_RANK[$perm])) {
			$perm = self::PERM_VIEW;
		}
		if ($this->shares->findOne($collectionId, $recipientUid, $recipientType) !== null) {
			throw new \RuntimeException('Already shared');
		}
		$s = new ShareEntity();
		$s->setCollectionId($collectionId);
		$s->setOwnerUid($ownerUid);
		$s->setRecipientUid($recipientUid);
		$s->setRecipientType($recipientType);
		$s->setPerm($perm);
		$hasAuth = $auth !== null && $auth !== '';
		$s->setPwHash($hasAuth ? password_hash($auth, PASSWORD_DEFAULT) : null);
		$s->setAuthSalt($hasAuth ? (string)$authSalt : null);
		// a wrapped key needs a password to open it
		$s->setEncKey(($hasAuth && $encKey !== null && $encKey !== '') ? $encKey : null);
		$s->setEncSalt(($hasAuth && $encSalt !== null && $encSalt !== '') ? $encSalt : null);
		$s->setExpiresAt($this->cleanDate($expiresAt));
		$s->setCreatedAt($this->now());
		return $this->shares->insert($s)->jsonSerialize();
	}

	/**
	 * The administrator's sharing settings apply here as they do in Files: sharing may be off
	 * (for everybody or for the owner's groups), group sharing may be off, and sharing may be
	 * limited to people the owner shares a group with.
	 */
	public function checkSharePolicy(string $ownerUid, string $recipientType, string $recipientUid): void {
		if (!$this->shareManager->shareApiEnabled() || $this->shareManager->sharingDisabledForUser($ownerUid)) {
			throw new \RuntimeException('Sharing is not allowed for your account');
		}
		if ($recipientType === 'group' && !$this->shareManager->allowGroupSharing()) {
			throw new \RuntimeException('Sharing with groups is not allowed');
		}
		if ($this->shareManager->shareWithGroupMembersOnly()) {
			$mine = array_diff($this->userGroupIds($ownerUid), $this->shareManager->shareWithGroupMembersOnlyExcludeGroupsList());
			$ok = $recipientType === 'group'
				? in_array($recipientUid, $mine, true)
				: array_intersect($mine, $this->userGroupIds($recipientUid)) !== [];
			if (!$ok) {
				// The same answer as for a name that does not exist: a separate message told
				// which accounts exist outside one's groups, where the admin limits lookup (review, second look).
				throw new \RuntimeException($recipientType === 'group' ? 'No such group' : 'No such user');
			}
		}
	}

	/** Change a share's permission / password / wrapped key (owner only). */
	public function updateShare(string $ownerUid, int $collectionId, string $recipientUid, array $patch, string $recipientType = 'user'): array {
		return $this->change($ownerUid, fn () => $this->updateShareNow($ownerUid, $collectionId, $recipientUid, $patch, $recipientType));
	}

	private function updateShareNow(string $ownerUid, int $collectionId, string $recipientUid, array $patch, string $recipientType = 'user'): array {
		$this->findOwned($ownerUid, $collectionId); // owner only
		$s = $this->shares->findOne($collectionId, $recipientUid, $recipientType);
		if ($s === null) {
			throw new DoesNotExistException('no such share');
		}
		if (!empty($patch['enc_key'])) {
			$this->keys->checkKey($this->collections->findById($collectionId));
		}
		if (isset($patch['perm']) && isset(self::PERM_RANK[(string)$patch['perm']])) {
			$s->setPerm((string)$patch['perm']);
		}
		if (array_key_exists('auth', $patch)) {
			// a new share password (or none): the old wrapped key goes with the old password
			$a = $patch['auth'];
			$has = $a !== null && $a !== '';
			$s->setPwHash($has ? password_hash((string)$a, PASSWORD_DEFAULT) : null);
			$s->setAuthSalt($has ? (string)($patch['auth_salt'] ?? '') : null);
			$s->setEncKey(null);
			$s->setEncSalt(null);
		}
		if (array_key_exists('enc_key', $patch) && ($s->getPwHash() ?? '') !== '') {
			$s->setEncKey($patch['enc_key'] ? (string)$patch['enc_key'] : null);
			$s->setEncSalt((isset($patch['enc_salt']) && $patch['enc_salt']) ? (string)$patch['enc_salt'] : null);
		}
		if (array_key_exists('expires_at', $patch)) {
			$s->setExpiresAt($this->cleanDate($patch['expires_at']));
		}
		$this->shares->update($s);
		return $s->jsonSerialize();
	}

	/** Remove a share (owner only). */
	public function removeShare(string $ownerUid, int $collectionId, string $recipientUid, string $recipientType = 'user'): void {
		$this->findOwned($ownerUid, $collectionId); // owner only
		$s = $this->shares->findOne($collectionId, $recipientUid, $recipientType);
		if ($s !== null) {
			$this->shares->delete($s);
		}
	}

	/**
	 * Recipient unlocks a shared collection: verify the share password (if any) and
	 * return the wrapped key material so the client can decrypt secrets.
	 * @return array{ok: bool, enc_key: ?string, enc_salt: ?string, perm: string}
	 */
	public function unlockShare(string $recipientUid, int $collectionId, string $auth): array {
		$s = $this->bestShare($collectionId, $recipientUid);
		if ($s === null) {
			throw new DoesNotExistException('not shared with you');
		}
		if ($s->getPwHash() !== null && $s->getPwHash() !== '') {
			// $auth is derived from the share password in the page; the password never comes here.
			if (!password_verify($auth, (string)$s->getPwHash())) {
				throw new ForbiddenException('incorrect share password');
			}
		}
		$this->markShareUnlocked($s);
		return [
			'ok' => true,
			'enc_key' => $s->getEncKey(),
			'enc_salt' => $s->getEncSalt(),
			'perm' => $s->getPerm(),
			'key_id' => $this->keys->collectionKeyId($this->collections->findById($collectionId)),
		];
	}

	/** @return string[] keys of attachment-type fields */
	private function attachmentKeys(array $fieldsJson): array {
		$keys = [];
		foreach ($fieldsJson as $f) {
			if (in_array($f['type'] ?? '', self::ATTACH_TYPES, true) && ($f['key'] ?? '') !== '') {
				$keys[] = $f['key'];
			}
		}
		return $keys;
	}

	private function remapAttachments(string $userId, array $data, array $attachKeys, array $fileIdMap): array {
		foreach ($attachKeys as $k) {
			$v = $data[$k] ?? '';
			if ($v === '' || $v === null) {
				continue;
			}
			if (isset($fileIdMap[(string)$v])) {
				$data[$k] = (string)$fileIdMap[(string)$v];
			} elseif (!preg_match('/^\d+$/', (string)$v) || !$this->images->canRead($userId, (string)$v)) {
				// An id the backup brought no file for is kept only when it is a file of the
				// user's own (the attachment still in place): from another server, or crafted,
				// it could name an unrelated file (review, second look).
				unset($data[$k]);
			}
		}
		return $data;
	}

	/** The attachments of a record, by field: what the signature leaves out. */
	private static function attachmentsOf(array $data, array $attachKeys): array {
		$out = array_map('strval', array_filter(array_intersect_key($data, array_flip($attachKeys)), static fn ($v) => is_scalar($v) && (string)$v !== ''));
		ksort($out);
		return $out;
	}

	/** Duplicate-detection signature: non-attachment field values, order-independent. */
	private function recordSignature(array $data, array $attachKeys): string {
		$norm = [];
		foreach ($data as $k => $v) {
			if (in_array($k, $attachKeys, true)) {
				continue;
			}
			if ($v !== '' && $v !== null) {
				$norm[(string)$k] = (string)$v;
			}
		}
		ksort($norm);
		return (string)json_encode($norm, JSON_UNESCAPED_UNICODE);
	}
}
