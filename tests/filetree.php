<?php
/**
 * The users' Files as a tree in memory, for the app's own ImageService: enough of Nextcloud's
 * Files API to save, move, copy and trash attachments and to see afterwards where they are.
 *
 *   $w->tree = new FileTree();                            before the first request
 *   $w->tree->ls('alice')                                 ["RegiBase/A/image.png" => id, ...]
 *   $w->tree->trash                                       [id => path it was trashed from]
 */
declare(strict_types=1);

final class FileTree {
	/** @var array<int, array{name: string, dir: bool, in: int, data: string}> */
	public array $n = [];
	public array $trash = [];
	private int $next = 0;
	private array $home = [];

	public function root(): object {
		return stub(OCP\Files\IRootFolder::class, ['getUserFolder' => fn ($u) => $this->node($this->home[$u] ??= $this->add('files-' . $u, true, 0))]);
	}
	public function add(string $name, bool $dir, int $in, string $data = ''): int {
		$this->n[++$this->next] = ['name' => $name, 'dir' => $dir, 'in' => $in, 'data' => $data];
		return $this->next;
	}
	public function path(int $id): string {
		$p = '';
		for (; $id > 0; $id = $this->n[$id]['in']) {
			$p = '/' . $this->n[$id]['name'] . $p;
		}
		return $p;
	}
	private function child(int $in, string $path): ?int {
		foreach (array_filter(explode('/', $path), 'strlen') as $seg) {
			$found = null;
			foreach ($this->n as $id => $x) {
				if ($x['in'] === $in && $x['name'] === $seg) {
					$found = $id;
				}
			}
			if ($found === null) {
				return null;
			}
			$in = $found;
		}
		return $in;
	}
	private function under(int $id, int $top): bool {
		for (; $id > 0; $id = $this->n[$id]['in']) {
			if ($id === $top) {
				return true;
			}
		}
		return false;
	}
	/** Where an absolute path would go: [folder id, name]. */
	private function place(string $abs): array {
		$in = $this->child(0, dirname($abs)) ?? throw new OCP\Files\NotFoundException($abs);
		if ($this->child($in, basename($abs)) !== null) {
			throw new OCP\Files\NotPermittedException('exists: ' . $abs);
		}
		return [$in, basename($abs)];
	}
	public function ls(string $uid): array {
		$out = [];
		$home = $this->home[$uid] ?? 0;
		foreach ($this->n as $id => $x) {
			if (!$x['dir'] && $home && $this->under($id, $home)) {
				$out[substr($this->path($id), strlen($this->path($home)) + 1)] = $id;
			}
		}
		ksort($out);
		return $out;
	}
	public function node(int $id): object {
		$get = fn (string $p) => $this->node($this->child($id, $p) ?? throw new OCP\Files\NotFoundException($p));
		$all = [
			'getId' => fn () => $id,
			'getName' => fn () => $this->n[$id]['name'],
			'getPath' => fn () => $this->path($id),
			'getOwner' => fn () => user(substr(explode('/', $this->path($id))[1], strlen('files-'))),
			'getPermissions' => fn () => OCP\Constants::PERMISSION_ALL,
			'delete' => function () use ($id) {
				foreach (array_keys($this->n) as $k) {
					if ($k !== $id && isset($this->n[$k]) && $this->under($k, $id)) {
						$this->trash[$k] = $this->path($k);
					}
				}
				$this->trash[$id] = $this->path($id);
				$this->n = array_diff_key($this->n, $this->trash);
			},
			'move' => function (string $to) use ($id) {
				[$this->n[$id]['in'], $this->n[$id]['name']] = $this->place($to);
				return $this->node($id);
			},
			'copy' => fn (string $to) => (fn ($at) => $this->node($this->add($at[1], false, $at[0], $this->n[$id]['data'])))($this->place($to)),
		];
		if (!$this->n[$id]['dir']) {
			return stub(OCP\Files\File::class, $all + [
				'getMimeType' => fn () => str_ends_with($this->n[$id]['name'], '.png') ? 'image/png' : 'application/pdf',
				'getSize' => fn () => strlen($this->n[$id]['data']),
				'getContent' => fn () => $this->n[$id]['data'],
				'fopen' => function () use ($id) {
					$f = fopen('php://temp', 'w+');
					fwrite($f, $this->n[$id]['data']);
					rewind($f);
					return $f;
				},
			]);
		}
		return stub(OCP\Files\Folder::class, $all + [
			'nodeExists' => fn ($p) => $this->child($id, $p) !== null,
			'get' => $get,
			'newFolder' => fn ($p) => $this->node($this->add(basename($p), true, $this->child($id, dirname($p) === '.' ? '' : dirname($p)) ?? $id)),
			'newFile' => fn ($p, $data = '') => $this->node($this->add($p, false, $id, is_resource($data) ? (string)stream_get_contents($data) : (string)$data)),
			'getById' => fn ($i) => isset($this->n[$i]) && $this->under($i, $id) ? [$this->node($i)] : [],
			'getRelativePath' => fn ($p) => str_starts_with($p . '/', $this->path($id) . '/') ? (substr($p, strlen($this->path($id))) ?: '/') : null,
			'getDirectoryListing' => fn () => array_map(fn ($k) => $this->node($k), array_keys(array_filter($this->n, fn ($x) => $x['in'] === $id))),
		]);
	}
}

/** A one-pixel PNG, as the page sends it. */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
