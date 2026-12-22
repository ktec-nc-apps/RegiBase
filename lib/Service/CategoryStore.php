<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

use OCA\RegiBase\AppInfo\Application;
use OCP\IConfig;

/**
 * The categories of the collection list as they are stored: each person's own settings
 * (coll_categories {collection id: name}, coll_category_order [names], coll_category_meta
 * {name: {icon, note, secret, hash}}). A collection that is deleted and brought back, or
 * restored from a backup, gets a new id: what files it under its category, a secret one
 * among them, has to be written again under that id.
 */
final class CategoryStore {
	private static function read(IConfig $config, string $uid, string $key): array {
		$v = json_decode((string)$config->getUserValue($uid, Application::APP_ID, $key, ''), true);
		return is_array($v) ? $v : [];
	}

	private static function write(IConfig $config, string $uid, string $key, string $json): void {
		$config->setUserValue($uid, Application::APP_ID, $key, $json);
	}

	/** A category name as the page saves it. */
	public static function name($v): string {
		return mb_substr(trim((string)(preg_replace('/\s+/u', ' ', is_scalar($v) ? (string)$v : '') ?? '')), 0, 60);
	}

	/** @return array{name: string, meta: ?array}|null where this person filed the collection */
	public static function of(IConfig $config, string $uid, int $collectionId): ?array {
		$name = self::read($config, $uid, 'coll_categories')[(string)$collectionId] ?? '';
		if (!is_string($name) || $name === '') {
			return null;
		}
		$meta = self::read($config, $uid, 'coll_category_meta')[$name] ?? null;
		return ['name' => $name, 'meta' => is_array($meta) ? $meta : null];
	}

	/** @return array{order: list<string>, meta: array<string, array>} every category of this person */
	public static function all(IConfig $config, string $uid): array {
		return [
			'order' => array_values(array_filter(self::read($config, $uid, 'coll_category_order'), 'is_string')),
			'meta' => array_filter(self::read($config, $uid, 'coll_category_meta'), 'is_array'),
		];
	}

	public static function isSecret(?array $where): bool {
		return !empty($where['meta']['secret']);
	}

	/**
	 * Have the category exist. Its details as given are used when it has none now, or when
	 * they make it secret and it is not: nothing here ever takes the secrecy off a category.
	 */
	public static function ensure(IConfig $config, string $uid, string $name, ?array $meta): void {
		$name = self::name($name);
		if ($name === '') {
			return;
		}
		$all = self::all($config, $uid);
		if (!in_array($name, $all['order'], true)) {
			$all['order'][] = $name;
			self::write($config, $uid, 'coll_category_order', (string)json_encode($all['order'], JSON_UNESCAPED_UNICODE));
		}
		if ($meta === null) {
			return;
		}
		// a secret category without its key could never be opened: not taken as secret
		$secret = !empty($meta['secret']) && is_string($meta['hash'] ?? null) && $meta['hash'] !== '';
		$cur = $all['meta'][$name] ?? null;
		if ($cur !== null && (!$secret || !empty($cur['secret']))) {
			return;
		}
		$m = [
			'icon' => mb_substr(is_string($meta['icon'] ?? null) ? $meta['icon'] : '', 0, 16),
			'note' => mb_substr(is_string($meta['note'] ?? null) ? $meta['note'] : '', 0, 1000),
		];
		if ($secret) {
			$m['secret'] = true;
			$m['hash'] = $meta['hash'];
		}
		$all['meta'][$name] = $m;
		self::write($config, $uid, 'coll_category_meta', (string)json_encode((object)$all['meta'], JSON_UNESCAPED_UNICODE));
	}

	/** File the collection under the category, making the category if it is not there. */
	public static function file(IConfig $config, string $uid, int $collectionId, string $name, ?array $meta): void {
		$name = self::name($name);
		if ($name === '') {
			return;
		}
		self::ensure($config, $uid, $name, $meta);
		$map = self::read($config, $uid, 'coll_categories');
		$map[(string)$collectionId] = $name;
		self::write($config, $uid, 'coll_categories', (string)json_encode((object)$map, JSON_UNESCAPED_UNICODE));
	}
}
