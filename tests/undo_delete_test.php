<?php
/**
 * Regression test: what comes back when a collection's deletion is undone or a backup is
 * restored. Its category (a secret one keeps it out of the list), and after an undo its
 * place in the list, the time it was made and who it is shared with.
 *
 * Run: php tests/undo_delete_test.php
 */
declare(strict_types=1);
require __DIR__ . '/boot.php';
require __DIR__ . '/memdb.php';

// importAll()/exportAll() ask the server for the templates: none here
$server = \OC::$server;
\OC::$server = new class($server) {
	public function __construct(private object $inner) {
	}
	public function get(string $name) {
		if ($name === OCA\RegiBase\Db\TemplateMapper::class) {
			return new class {
				public function findAllForUser(string $u): array { return []; }
			};
		}
		return $this->inner->get($name);
	}
};

const SECRET = ['icon' => '🔒', 'note' => 'n', 'secret' => true, 'hash' => 'h'];

function file_under(World $w, string $uid, array $map, array $meta): void {
	$w->conf[$uid]['coll_categories'] = json_encode((object)$map);
	$w->conf[$uid]['coll_category_order'] = json_encode(array_values(array_unique(array_values($map))));
	$w->conf[$uid]['coll_category_meta'] = json_encode((object)$meta);
}

function category(World $w, string $uid, int $cid): string {
	return (string)(json_decode($w->conf[$uid]['coll_categories'] ?? '{}', true)[(string)$cid] ?? '');
}

function meta(World $w, string $uid, string $name): array {
	return json_decode($w->conf[$uid]['coll_category_meta'] ?? '{}', true)[$name] ?? [];
}

attempt('a deleted collection comes back as it was', function (): void {
	$w = world();
	$a = $w->coll('alice', 'A', [['key' => 'name', 'is_title' => true]], ['Sort' => 3, 'CreatedAt' => '2025-05-05T05:05:05Z']);
	$w->record($a, ['name' => 'Sato']);
	$w->share($a, 'alice', 'bob', 'edit');
	file_under($w, 'alice', [(string)$a => 'Private'], ['Private' => SECRET]);
	file_under($w, 'bob', [(string)$a => 'Work'], []);
	$w->svc->deleteCollection('alice', $a);
	// as the AI tools and the next save of the categories leave it: nothing about it any more
	$w->conf['alice']['coll_categories'] = '{}';
	$w->conf['alice']['coll_category_order'] = '[]';
	$w->conf['alice']['coll_category_meta'] = '{}';
	$w->conf['bob']['coll_categories'] = '{}';
	$back = $w->svc->undo('alice', null);
	$n = (int)($back['collection_id'] ?? 0);
	check('it came back', $n > 0, json_encode($back));
	$c = $w->colls->get($n);
	check('under its category', category($w, 'alice', $n) === 'Private', category($w, 'alice', $n));
	check('which is secret again', !empty(meta($w, 'alice', 'Private')['secret']) && (meta($w, 'alice', 'Private')['hash'] ?? '') === 'h');
	check('in its place', (int)$c->getSort() === 3, (string)$c->getSort());
	check('with its own creation time', $c->getCreatedAt() === '2025-05-05T05:05:05Z', (string)$c->getCreatedAt());
	$sh = $w->shares->where(fn ($s) => (int)$s->getCollectionId() === $n);
	check('shared as before', count($sh) === 1 && $sh[0]->getRecipientUid() === 'bob' && $sh[0]->getPerm() === 'edit');
	check('filed by the other person as before', category($w, 'bob', $n) === 'Work', category($w, 'bob', $n));
});

function backup(World $w): array {
	$s = $w->svc->exportAll('alice')['struct'];
	return json_decode((string)json_encode($s), true);
}

function secretWorld(): array {
	$w = world();
	$a = $w->coll('alice', 'A', [['key' => 'name', 'is_title' => true]]);
	$w->record($a, ['name' => 'Sato']);
	file_under($w, 'alice', [(string)$a => 'Private'], ['Private' => SECRET]);
	return [$w, $a];
}

function only(World $w): int {
	$c = $w->colls->where(fn ($c) => $c->getUserId() === 'alice');
	return count($c) === 1 ? (int)$c[0]->getId() : 0;
}

attempt('a restore files the collections as they were', function (): void {
	[$w] = secretWorld();
	$s = backup($w);
	$w->conf['alice'] = [];
	$w->svc->importAll('alice', $s, [], 'overwrite');
	$n = only($w);
	check('under its category', $n > 0 && category($w, 'alice', $n) === 'Private', category($w, 'alice', $n));
	check('which is secret', !empty(meta($w, 'alice', 'Private')['secret']));
});

attempt('a backup without categories keeps the ones there are', function (): void {
	[$w] = secretWorld();
	$s = backup($w);
	unset($s['categories'], $s['collections'][0]['category']);
	$w->svc->importAll('alice', $s, [], 'overwrite');
	$n = only($w);
	check('still under its category', $n > 0 && category($w, 'alice', $n) === 'Private', category($w, 'alice', $n));
});

attempt('a restore never takes the secrecy off a category', function (): void {
	[$w] = secretWorld();
	$s = backup($w);
	$s['categories']['meta']['Private'] = ['icon' => '', 'note' => ''];
	$w->svc->importAll('alice', $s, [], 'overwrite');
	check('still secret', !empty(meta($w, 'alice', 'Private')['secret']));
});

finish();
