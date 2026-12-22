<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

use OCA\RegiBase\AppInfo\Application;
use OCA\RegiBase\Db\CollectionMapper;
use OCA\RegiBase\Db\ShareMapper;
use OCP\IConfig;

/**
 * A change of the keys, for the page and for occ alike: every secret value, wherever it is
 * kept, the collections' own keys and the key settings are written together or not at all, and
 * only if nothing was written since the values were read.
 */
class KeyChange {
	public function __construct(
		private KeyStore $keys,
		private SecretSweep $sweep,
		private CollectionMapper $collections,
		private ShareMapper $shares,
		private VersionJournal $journal,
		private IConfig $config,
	) {
	}

	/** What a change has to transform (SecretSweep::owned), with the key it is under and its stamp. */
	public function read(string $uid, ?int $only = null, bool $fresh = false): array {
		return $this->keys->run([$uid], function () use ($uid, $only, $fresh): array {
			if ($only !== null) {
				$this->collections->findForUser($only, $uid);   // the user's own only
			}
			$o = $this->sweep->owned($uid, $only, $fresh);
			$key = $this->scopeKey($uid, $only);
			return $o + ['key_id' => $key, 'stamp' => SecretSweep::stamp($o, $key)];
		});
	}

	private function scopeKey(string $uid, ?int $only): string {
		return $only === null ? $this->keys->masterId($uid) : $this->keys->collectionKeyId($this->collections->findForUser($only, $uid));
	}

	/**
	 * @param array $in {items, vers, hist, wraps: {collection id or "h<row>": wrap|null},
	 *        settings: {enc_enabled?, enc_salt?, enc_verifier?, enc_kdf_iter?, clear?}, stamp, collection?, fresh?}
	 * @return int records written
	 * @throws KeyChangedException|\InvalidArgumentException nothing was written
	 */
	public function write(string $uid, array $in): int {
		$only = isset($in['collection']) ? (int)$in['collection'] : null;
		$settings = $in['settings'] ?? [];
		$list = static fn (string $k): array => array_values(array_filter(is_array($in[$k] ?? null) ? $in[$k] : [], 'is_array'));
		return $this->keys->run([$uid], function () use ($uid, $in, $only, $settings, $list): int {
			$now = $this->sweep->owned($uid, $only, !empty($in['fresh']));
			if (!is_string($in['stamp'] ?? null) || !hash_equals(SecretSweep::stamp($now, $this->scopeKey($uid, $only)), $in['stamp'])) {
				throw new KeyChangedException('changed meanwhile');
			}
			$wraps = is_array($in['wraps'] ?? null) ? $in['wraps'] : [];
			if ($only === null) {
				$this->assertWhole($now, $list('items'), $settings, $wraps);
			} elseif (array_diff(array_map('strval', array_keys($wraps)), [(string)$only]) !== []) {
				throw new \InvalidArgumentException('Bad request');
			}
			$histWraps = array_filter($wraps, static fn ($k) => str_starts_with((string)$k, 'h'), ARRAY_FILTER_USE_KEY);
			$items = $this->sweep->planItems($uid, $list('items'));
			$plan = array_merge($items, $this->sweep->plan($uid, $list('vers'), $list('hist'), $histWraps));
			$was = $this->journal->suspended();
			$this->journal->suspend(true);
			try {
				$this->sweep->write($plan);
				$this->writeWraps($uid, array_diff_key($wraps, $histWraps));
				$this->sweep->readings($uid, $only === null ? null : [$only]);
				if ($only === null) {
					$this->writeSettings($uid, $settings);
				}
			} finally {
				$this->journal->suspend($was);
			}
			return count($items);
		});
	}

	/** A new master key, or none, has to come with every record value it covers. */
	private function assertWhole(array $now, array $items, array $settings, array $wraps): void {
		$clear = !empty($settings['clear']);
		if (!$clear && !array_key_exists('enc_salt', $settings)) {
			return;
		}
		foreach (array_keys($now['wraps']) as $ref) {
			// a deleted collection's key that does not open is left out by the page: it was lost before
			if (!array_key_exists($ref, $wraps) && !str_starts_with((string)$ref, 'h')) {
				throw new \InvalidArgumentException('A collection key is missing');
			}
		}
		$got = [];
		foreach ($items as $it) {
			$got[(int)($it['id'] ?? 0)] = is_array($it['data'] ?? null) ? $it['data'] : [];
		}
		foreach ($now['items'] as $it) {
			if (isset($now['wraps'][(string)$it['collection']]) && !$clear) {
				continue;   // under the collection's own key, which stays
			}
			foreach ($it['data'] as $k => $v) {
				$new = $got[$it['id']][$k] ?? null;
				$enc = str_starts_with($v, 'rbenc1:');
				if (($new === null || $new === $v) && ($enc || !$clear)) {
					throw new \InvalidArgumentException('A secret value is missing');
				}
				if (is_string($new) && !$clear && !str_starts_with($new, 'rbenc1:')) {
					throw new \InvalidArgumentException('A secret value is not encrypted');
				}
			}
		}
	}

	/** A collection's own key, (re)wrapped with the master key, or taken away (null). */
	private function writeWraps(string $uid, array $wraps): void {
		foreach ($wraps as $cid => $wrap) {
			if ($wrap !== null && !is_string($wrap)) {
				throw new \InvalidArgumentException('Bad request');
			}
			$c = $this->collections->findForUser((int)$cid, $uid);
			$had = ($c->getKeyWrap() ?? '') !== '';
			$has = $wrap !== null && $wrap !== '';
			$c->setKeyWrap($has ? $wrap : null);
			$this->collections->update($c);
			if ($has && !$had) {
				$this->keys->named($uid, (int)$cid);
			}
			if (!$has) {
				$this->keys->drop((int)$cid);
				// no key of its own any more: the shares' wrapped copies of it go too
				foreach ($this->shares->findForCollection((int)$cid) as $sh) {
					$sh->setEncKey(null);
					$sh->setEncSalt(null);
					$this->shares->update($sh);
				}
			}
		}
	}

	/**
	 * The key settings alone (PUT settings). They do not touch the values, so they are taken only
	 * while nothing is encrypted yet, or when they name the key already in use.
	 * @throws KeyChangedException
	 */
	public function settingsOnly(string $uid, array $enc): void {
		$this->keys->run([$uid], function () use ($uid, $enc): void {
			$was = $this->keys->settings($uid);
			$new = $was;
			foreach ($enc as $k => $v) {
				if ($k === 'enc_enabled') {
					$new[$k] = $v === true || $v === '1' || $v === 1 ? '1' : '0';
				} elseif (self::valueOk($k, $v)) {
					$new[$k] = (string)$v;
				}
			}
			if ($new === $was) {
				return;
			}
			$o = $this->sweep->owned($uid);
			$held = $o['wraps'] !== [];
			foreach (['items', 'vers', 'hist'] as $k) {
				foreach ($o[$k] as $it) {
					foreach ($it['data'] as $v) {
						$held = $held || str_starts_with($v, 'rbenc1:');
					}
				}
			}
			if ($held) {
				throw new KeyChangedException('values are encrypted with the key in use');
			}
			$this->writeSettings($uid, ['enc_enabled' => $new['enc_enabled'] === '1'] + array_intersect_key($enc, ['enc_salt' => 1, 'enc_verifier' => 1, 'enc_kdf_iter' => 1]));
		});
	}

	private function writeSettings(string $uid, array $settings): void {
		$app = Application::APP_ID;
		if (!empty($settings['clear'])) {
			foreach (['enc_enabled', 'enc_salt', 'enc_verifier', 'enc_kdf_iter'] as $k) {
				$this->config->deleteUserValue($uid, $app, $k);
			}
			$this->keys->masterChanged($uid);
			return;
		}
		$any = false;
		foreach (['enc_salt', 'enc_verifier', 'enc_kdf_iter'] as $k) {
			if (array_key_exists($k, $settings) && self::valueOk($k, $settings[$k])) {
				$this->config->setUserValue($uid, $app, $k, (string)$settings[$k]);
				$any = true;
			}
		}
		// A page from before the rounds were kept makes a new key with 250000 and does not say
		// so; the stored count must follow, or the key would not open again (review K17).
		if (array_key_exists('enc_salt', $settings) && !array_key_exists('enc_kdf_iter', $settings)) {
			$this->config->setUserValue($uid, $app, 'enc_kdf_iter', (string)Kdf::LEGACY);
		}
		if (array_key_exists('enc_enabled', $settings)) {
			$this->config->setUserValue($uid, $app, 'enc_enabled', $settings['enc_enabled'] ? '1' : '0');
			$any = true;
		}
		if ($any) {
			$this->keys->masterChanged($uid);
		}
	}

	/**
	 * Whether an enc_salt / enc_verifier is of the shape the page writes: a base64 salt, and a
	 * verifier that is encrypted (rbenc1:iv:data). A plain "regibase-ok" verifier let any key
	 * unlock, and what was then encrypted with the wrong key could not be read later (review K14).
	 * Empty means "no master key".
	 */
	public static function valueOk(string $k, $v): bool {
		if ($k === 'enc_kdf_iter') {
			return Kdf::valid($v);
		}
		if (!is_string($v) || $v === '') {
			return $v === '' || $v === null;
		}
		return $k === 'enc_verifier'
			? (bool)preg_match('~^rbenc1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$~', $v)
			: (bool)preg_match('~^[A-Za-z0-9+/=]{8,}$~', $v);
	}
}
