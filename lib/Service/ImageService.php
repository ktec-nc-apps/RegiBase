<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\IRootFolder;
use OCP\Files\NotFoundException;
use OCP\Files\NotPermittedException;
use OCP\IConfig;

/**
 * Stores record images/files in the user's own Files area, under a
 * configurable base folder (default "RegiBase") with one sub-folder per
 * collection ("RegiBase/<collection name>/"). Files are referenced by their
 * Nextcloud fileId, which is stable across rename/move, and kept in plaintext
 * (owner's decision: single-user access, so at-rest encryption adds little).
 */
class ImageService {
	private const DEFAULT_FOLDER = 'RegiBase';
	private const MIME_EXT = [
		'image/png' => 'png',
		'image/jpeg' => 'jpg',
		'image/webp' => 'webp',
		'image/gif' => 'gif',
	];

	public function __construct(
		private IRootFolder $rootFolder,
		private IConfig $config,
	) {
	}

	/** Per-user base folder name (Files-relative), configurable in settings. */
	public function getBaseFolder(string $userId): string {
		$v = trim((string)$this->config->getUserValue($userId, 'regibase', 'files_folder', self::DEFAULT_FOLDER));
		return $v !== '' ? $this->sanitizePath($v) : self::DEFAULT_FOLDER;
	}

	public function setBaseFolder(string $userId, string $folder): string {
		$folder = $this->sanitizePath(trim($folder));
		if ($folder === '') {
			$folder = self::DEFAULT_FOLDER;
		}
		$this->config->setUserValue($userId, 'regibase', 'files_folder', $folder);
		// Create the base folder now so it shows up in Files immediately.
		$this->ensureFolderExists($userId, $folder);
		return $folder;
	}

	/**
	 * Best-effort: make sure an attachment folder exists on disk, creating the
	 * base folder and any sub-folders. Called when a collection is created,
	 * opened, or the base folder is set, so the folder is present even before
	 * the first attachment. Never throws — a Files problem must not block the
	 * caller.
	 */
	public function ensureFolderExists(string $userId, string $folderPath): void {
		try {
			$this->ensurePath($userId, $folderPath);
		} catch (\Throwable $e) {
			// best-effort; a Files error must not block collection create/open
		}
	}

	/** Does the given Files-relative folder already exist for the user? */
	public function folderExists(string $userId, string $folderPath): bool {
		$path = $this->sanitizePath(trim($folderPath));
		if ($path === '') {
			return false;
		}
		try {
			return $this->rootFolder->getUserFolder($userId)->nodeExists($path);
		} catch (\Throwable $e) {
			return false;
		}
	}

	/**
	 * Move a collection's save folder to the trash (best-effort, owner's Files).
	 * Returns true only when a folder was actually trashed. Never throws.
	 */
	public function trashFolder(string $userId, string $folderPath): bool {
		$path = $this->sanitizePath(trim($folderPath));
		if ($path === '') {
			return false;
		}
		try {
			$user = $this->rootFolder->getUserFolder($userId);
			if (!$user->nodeExists($path)) {
				return false;
			}
			$node = $user->get($path);
			if ($node instanceof Folder) {
				$node->delete();
				return true;
			}
		} catch (\Throwable $e) {
			// best-effort; a Files error must not block the delete
		}
		return false;
	}

	/** Keep a single-segment-safe name (no slashes / traversal / reserved). */
	private function sanitizeName(string $name): string {
		$name = str_replace(['/', '\\', "\0"], '-', $name);
		$name = trim($name, " \t.");
		if ($name === '' || $name === '.' || $name === '..') {
			return 'Collection';
		}
		return mb_substr($name, 0, 120);
	}

	/**
	 * Allow a multi-segment relative base path (e.g. "書類/RegiBase"). Empty segments
	 * ("", a leading or trailing "/", "a//b", "..") are dropped before each name is made
	 * safe: sanitizeName('') is 'Collection', so they used to turn into a folder of that
	 * name ("/RegiBase" became "Collection/RegiBase", an empty setting "Collection") (review P11).
	 */
	private function sanitizePath(string $path): string {
		$parts = [];
		foreach (explode('/', str_replace('\\', '/', $path)) as $seg) {
			if (trim($seg, " \t.") !== '') {
				$parts[] = $this->sanitizeName($seg);
			}
		}
		return implode('/', $parts);
	}

	/** Whether $path is a folder inside (not the same as) the user's RegiBase save folder (review P18). */
	public function isInsideBase(string $userId, string $path): bool {
		$path = $this->sanitizePath(trim($path));
		$base = $this->getBaseFolder($userId);
		return $path !== '' && str_starts_with($path . '/', $base . '/') && $path !== $base;
	}

	/** The folder path as it will be used in Files, so the stored value is that same path (review P11). */
	public function normalizePath(string $path): string {
		return $this->sanitizePath(trim($path));
	}

	/** Ensure a multi-segment Files-relative folder exists (e.g. "RegiBase/Cards"); returns it. */
	private function ensurePath(string $userId, string $folderPath): Folder {
		$dir = $this->rootFolder->getUserFolder($userId);
		$path = $this->sanitizePath($folderPath);
		if ($path === '') {
			$path = self::DEFAULT_FOLDER;
		}
		foreach (explode('/', $path) as $seg) {
			if ($seg !== '') {
				$dir = $this->ensureFolder($dir, $seg);
			}
		}
		return $dir;
	}

	private function ensureFolder(Folder $parent, string $name): Folder {
		$name = $this->sanitizeName($name);
		if ($parent->nodeExists($name)) {
			$node = $parent->get($name);
			if ($node instanceof Folder) {
				return $node;
			}
			// A file with that name exists — fall back to a suffixed folder.
			$name .= '-files';
			if ($parent->nodeExists($name) && $parent->get($name) instanceof Folder) {
				return $parent->get($name);
			}
		}
		return $parent->newFolder($name);
	}

	/**
	 * Rename/move a collection's attachment folder from $oldPath to $newPath
	 * (both Files-relative). No-op when the source doesn't exist (it may not have
	 * been created yet), and skipped when the target already exists so an
	 * unrelated folder is never overwritten. Returns true only if a folder moved.
	 */
	public function renameFolder(string $userId, string $oldPath, string $newPath): bool {
		$old = $this->sanitizePath($oldPath);
		$new = $this->sanitizePath($newPath);
		if ($old === '' || $new === '' || $old === $new) {
			return false;
		}
		$userFolder = $this->rootFolder->getUserFolder($userId);
		if (!$userFolder->nodeExists($old)) {
			return false;
		}
		$node = $userFolder->get($old);
		if (!($node instanceof Folder)) {
			return false;
		}
		if ($userFolder->nodeExists($new)) {
			return false; // don't merge into / overwrite an existing folder
		}
		// Make sure the destination's parent exists before moving.
		$slash = strrpos($new, '/');
		$parentPath = $slash === false ? '' : substr($new, 0, $slash);
		if ($parentPath !== '') {
			$this->ensurePath($userId, $parentPath);
		}
		$node->move($userFolder->getPath() . '/' . $new);
		return true;
	}

	/**
	 * Save a data URL into the given Files-relative folder and return the fileId.
	 * @throws \RuntimeException on invalid data / unsupported type
	 */
	public function saveDataUrl(string $userId, string $folderPath, string $dataUrl): int {
		if (!preg_match('/^data:([^;]+);base64,(.+)$/s', $dataUrl, $m)) {
			throw new \RuntimeException('The image data is invalid');
		}
		$mime = strtolower($m[1]);
		if (!isset(self::MIME_EXT[$mime])) {
			throw new \RuntimeException('Unsupported image format (PNG/JPEG/WebP/GIF)');
		}
		$ext = self::MIME_EXT[$mime];
		$buf = base64_decode($m[2], true);
		if ($buf === false) {
			throw new \RuntimeException('The image data is invalid');
		}
		if (strlen($buf) > 15 * 1024 * 1024) {
			throw new \RuntimeException('The image is too large');
		}

		try {
			$dir = $this->ensurePath($userId, $folderPath);

			$name = 'image-' . bin2hex(random_bytes(4)) . '.' . $ext;
			while ($dir->nodeExists($name)) {
				$name = 'image-' . bin2hex(random_bytes(4)) . '.' . $ext;
			}
			$file = $dir->newFile($name, $buf);
			return $file->getId();
		} catch (NotPermittedException $e) {
			throw new \RuntimeException('Cannot write to the destination folder');
		}
	}

	/**
	 * Resolve a fileId to its content + mime for the given user.
	 * Only the user's own image files are served.
	 * @return array{content: string, mime: string}|null
	 */
	/** Image types the image endpoint shows (review P17). */
	private const DISPLAY_MIME = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp'];

	public function resolve(string $userId, string $id): ?array {
		if (!preg_match('/^\d+$/', $id)) {
			return null;
		}
		try {
			$userFolder = $this->rootFolder->getUserFolder($userId);
		} catch (\Throwable $e) {
			return null;
		}
		$nodes = $userFolder->getById((int)$id);
		$node = $nodes[0] ?? null;
		if (!($node instanceof File)) {
			return null;
		}
		$mime = $node->getMimeType();
		// Only picture formats: an SVG is a document that can carry script, and it came back
		// here to be shown as it was (review P17). Pictures are uploaded as PNG / JPEG / WebP.
		if (!in_array($mime, self::DISPLAY_MIME, true)) {
			return null; // never stream other user files through this endpoint
		}
		return ['content' => $node->getContent(), 'mime' => $mime];
	}

	// ---- document / notes attachments ----
	// Allowed document types for the "file" field (plus Notes = md/txt).
	private const DOC_EXT = [
		'pdf' => 'application/pdf',
		'odt' => 'application/vnd.oasis.opendocument.text',
		'ods' => 'application/vnd.oasis.opendocument.spreadsheet',
		'odp' => 'application/vnd.oasis.opendocument.presentation',
		'docx' => 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
		'xlsx' => 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	];
	private const NOTE_EXT = ['md', 'txt', 'markdown'];

	private function extOf(string $name): string {
		$dot = strrpos($name, '.');
		return $dot === false ? '' : strtolower(substr($name, $dot + 1));
	}

	private function safeFilename(string $name): string {
		$name = str_replace(['/', '\\', "\0"], '-', $name);
		$name = trim($name, " \t");
		if ($name === '' || $name === '.' || $name === '..') {
			$name = 'file';
		}
		return mb_substr($name, 0, 160);
	}

	/**
	 * Save an uploaded document (pdf/odt/ods/odp/docx/xlsx) into
	 * "<base>/<collectionName>/" keeping its original filename. Returns fileId + name.
	 * @return array{id: int, name: string}
	 */
	public function saveDocument(string $userId, string $folderPath, string $filename, string $base64): array {
		$name = $this->safeFilename($filename);
		$ext = $this->extOf($name);
		if (!isset(self::DOC_EXT[$ext])) {
			throw new \RuntimeException('Unsupported file format (PDF / Word / Excel / ODF only)');
		}
		$buf = base64_decode($base64, true);
		if ($buf === false) {
			throw new \RuntimeException('The file data is invalid');
		}
		if (strlen($buf) > 50 * 1024 * 1024) {
			throw new \RuntimeException('The file is too large (max 50MB)');
		}
		try {
			$dir = $this->ensurePath($userId, $folderPath);
			$stem = substr($name, 0, strlen($name) - strlen($ext) - 1);
			$fname = $name;
			$n = 2;
			while ($dir->nodeExists($fname)) {
				$fname = $stem . ' (' . $n++ . ').' . $ext;
			}
			$file = $dir->newFile($fname, $buf);
			return ['id' => $file->getId(), 'name' => $fname];
		} catch (NotPermittedException $e) {
			throw new \RuntimeException('Cannot write to the destination folder');
		}
	}

	/** File name + raw bytes for a stored attachment (used by backup). */
	public function fileContentById(string $userId, string $id): ?array {
		$node = $this->nodeById($userId, $id);
		if ($node === null) {
			return null;
		}
		try {
			return ['name' => $node->getName(), 'content' => $node->getContent()];
		} catch (\Throwable $e) {
			return null;
		}
	}

	/**
	 * Copy file $id into the local file $dest a chunk at a time and return its name, or
	 * null when it cannot be read. A backup no longer holds every attachment in memory
	 * at once (review K11).
	 */
	public function copyToLocal(string $userId, string $id, string $dest): ?string {
		$node = $this->nodeById($userId, $id);
		if ($node === null) {
			return null;
		}
		try {
			$in = $node->fopen('r');
			if (!is_resource($in)) {
				return null;
			}
			$out = fopen($dest, 'wb');
			if ($out === false) {
				fclose($in);
				return null;
			}
			$ok = stream_copy_to_stream($in, $out) !== false;
			fclose($in);
			fclose($out);
			return $ok ? $node->getName() : null;
		} catch (\Throwable $e) {
			return null;
		}
	}

	/**
	 * Save bytes under the base folder's "_restored" subfolder; returns the new fileId (used
	 * by restore). $content is a string or a readable stream.
	 *
	 * @param string|resource $content
	 */
	public function saveRaw(string $userId, string $name, $content): int {
		$name = $this->safeFilename($name);
		if ($name === '') {
			$name = 'file';
		}
		try {
			$dir = $this->rootFolder->getUserFolder($userId);
			foreach (explode('/', $this->getBaseFolder($userId)) as $seg) {
				$dir = $this->ensureFolder($dir, $seg);
			}
			$dir = $this->ensureFolder($dir, '_restored');
			$ext = $this->extOf($name);
			$stem = $ext !== '' ? substr($name, 0, strlen($name) - strlen($ext) - 1) : $name;
			$fname = $name;
			$n = 2;
			while ($dir->nodeExists($fname)) {
				$fname = $ext !== '' ? ($stem . ' (' . $n++ . ').' . $ext) : ($name . ' (' . $n++ . ')');
			}
			return $dir->newFile($fname, $content)->getId();
		} catch (NotPermittedException $e) {
			throw new \RuntimeException('Cannot write to the destination folder');
		}
	}

	/** Whether $userId can open file $id in their own Files. */
	/**
	 * Whether $userId may put file $id into a record: a file of their own, or one shared with
	 * them that they may share on. A file shared without that right, attached to a shared
	 * collection, reached every recipient of it, around Nextcloud's reshare rule (review, second look).
	 */
	public function canRead(string $userId, string $id): bool {
		$node = $this->nodeById($userId, $id);
		if ($node === null) {
			return false;
		}
		try {
			$owner = $node->getOwner();
			if ($owner !== null && $owner->getUID() === $userId) {
				return true;
			}
			return ($node->getPermissions() & \OCP\Constants::PERMISSION_SHARE) !== 0;
		} catch (\Throwable $e) {
			return false;
		}
	}

	private function nodeById(string $userId, string $id): ?File {
		if (!preg_match('/^\d+$/', $id)) {
			return null;
		}
		try {
			$userFolder = $this->rootFolder->getUserFolder($userId);
		} catch (\Throwable $e) {
			return null;
		}
		$node = $userFolder->getById((int)$id)[0] ?? null;
		return $node instanceof File ? $node : null;
	}

	private function metaFor(File $node): array {
		$name = $node->getName();
		$ext = $this->extOf($name);
		$mime = $node->getMimeType();
		$isImage = strpos($mime, 'image/') === 0;
		$isNote = in_array($ext, self::NOTE_EXT, true);
		$kind = $isImage ? 'image' : ($isNote ? 'note' : ($ext === 'pdf' ? 'pdf' : (isset(self::DOC_EXT[$ext]) ? 'office' : 'other')));
		return [
			'id' => $node->getId(),
			'name' => $name,
			'mime' => $mime,
			'size' => $node->getSize(),
			'ext' => $ext,
			'kind' => $kind,
			'is_note' => $isNote,
			'is_image' => $isImage,
		];
	}

	/**
	 * Metadata for an attached file (document or Notes note).
	 * @return array|null
	 */
	public function fileMeta(string $userId, string $id): ?array {
		$node = $this->nodeById($userId, $id);
		return $node === null ? null : $this->metaFor($node);
	}

	/**
	 * Resolve a Files-relative path (from the Nextcloud file picker) to metadata.
	 * @return array|null
	 */
	public function resolveByPath(string $userId, string $path): ?array {
		try {
			$userFolder = $this->rootFolder->getUserFolder($userId);
			$node = $userFolder->get(ltrim($path, '/'));
		} catch (\Throwable $e) {
			return null;
		}
		return $node instanceof File ? $this->metaFor($node) : null;
	}

	/**
	 * List the contents of a Files folder for the app's own file picker.
	 * Returns folders first, then files, sorted naturally by name.
	 * @return array|null  null when the path is not a readable folder
	 */
	public function browse(string $userId, string $path): ?array {
		try {
			$userFolder = $this->rootFolder->getUserFolder($userId);
			$rel = trim($path, '/');
			$node = $rel === '' ? $userFolder : $userFolder->get($rel);
		} catch (\Throwable $e) {
			return null;
		}
		if (!($node instanceof Folder)) {
			return null;
		}
		$entries = [];
		foreach ($node->getDirectoryListing() as $child) {
			$isDir = $child instanceof Folder;
			$childRel = ltrim((string)($userFolder->getRelativePath($child->getPath()) ?? ''), '/');
			$mime = $isDir ? '' : $child->getMimeType();
			$entries[] = [
				'name' => $child->getName(),
				'path' => $childRel,
				'is_dir' => $isDir,
				'is_image' => !$isDir && strpos($mime, 'image/') === 0,
				'id' => $child->getId(),
				'mime' => $mime,
				'size' => $isDir ? 0 : $child->getSize(),
			];
		}
		usort($entries, static function (array $a, array $b): int {
			if ($a['is_dir'] !== $b['is_dir']) {
				return $a['is_dir'] ? -1 : 1;
			}
			return strnatcasecmp($a['name'], $b['name']);
		});
		$parent = null;
		if ($rel !== '') {
			$p = dirname($rel);
			$parent = ($p === '.' || $p === '/') ? '' : $p;
		}
		return ['path' => $rel, 'parent' => $parent, 'entries' => $entries];
	}

	/**
	 * Move an attachment to the trash — but ONLY if RegiBase created it
	 * (i.e. it lives under the user's RegiBase base folder). Files that were
	 * merely referenced (picked existing files / Notes notes) are left alone.
	 */
	/**
	 * Move an attachment to the trash, but only one inside $folder, the save folder of the
	 * collection it was attached in. It used to be anything under the RegiBase base folder, so
	 * an id put into a record by somebody it was shared with could send the owner's attachment
	 * of another collection to the trash (review P8).
	 */
	public function trashIfOwned(string $userId, string $id, string $folder): bool {
		$folder = trim($this->sanitizePath($folder), '/');
		if ($folder === '') {
			return false;
		}
		$node = $this->nodeById($userId, $id);
		if ($node === null) {
			return false;
		}
		try {
			$userFolder = $this->rootFolder->getUserFolder($userId);
			$rel = $userFolder->getRelativePath($node->getPath());
		} catch (\Throwable $e) {
			return false;
		}
		if ($rel === null) {
			return false;
		}
		$rel = ltrim($rel, '/');
		if (strpos($rel, $folder . '/') !== 0) {
			return false; // outside this collection's folder -> just a reference, keep it
		}
		try {
			$node->delete(); // goes to Nextcloud trash (trashbin app)
			return true;
		} catch (\Throwable $e) {
			return false;
		}
	}

	/** Where a collection keeps the attachments of what was deleted or replaced. */
	public const HOLD = '.snapshot';

	/**
	 * Keep an attachment instead of trashing it (owner, 2026-09-29): the attachment of
	 * a record that was deleted, or one that an edit replaced, goes to a hidden folder
	 * inside the collection's folder, where it keeps its file id. Putting the record
	 * back with a snapshot or a version then finds the very same file, and it is moved
	 * back beside the others. Only a file inside $folder is held, as with trashing.
	 */
	public function holdIfOwned(string $userId, string $id, string $folder): bool {
		$folder = trim($this->sanitizePath($folder), '/');
		$node = $folder === '' ? null : $this->nodeById($userId, $id);
		if ($node === null) {
			return false;
		}
		try {
			$userFolder = $this->rootFolder->getUserFolder($userId);
			$rel = ltrim((string)$userFolder->getRelativePath($node->getPath()), '/');
			if (strpos($rel, $folder . '/') !== 0 || strpos($rel, $folder . '/' . self::HOLD . '/') === 0) {
				return false;
			}
			$hold = $userFolder->nodeExists($folder . '/' . self::HOLD)
				? $userFolder->get($folder . '/' . self::HOLD)
				: $userFolder->newFolder($folder . '/' . self::HOLD);
			$node->move($hold->getPath() . '/' . $node->getId() . '-' . $node->getName());
			return true;
		} catch (\Throwable $e) {
			return false;
		}
	}

	/** Put a held attachment back beside the others in $folder (its own name, made unique). */
	public function unholdIfHeld(string $userId, string $id, string $folder): bool {
		$folder = trim($this->sanitizePath($folder), '/');
		$node = $folder === '' ? null : $this->nodeById($userId, $id);
		if ($node === null) {
			return false;
		}
		try {
			$userFolder = $this->rootFolder->getUserFolder($userId);
			$rel = ltrim((string)$userFolder->getRelativePath($node->getPath()), '/');
			if (strpos($rel, $folder . '/' . self::HOLD . '/') !== 0) {
				return false;
			}
			$name = preg_replace('/^\d+-/', '', $node->getName());
			$dot = strrpos($name, '.');
			$base = $dot ? substr($name, 0, $dot) : $name;
			$ext = $dot ? substr($name, $dot) : '';
			$try = $name;
			for ($i = 2; $userFolder->nodeExists($folder . '/' . $try); $i++) {
				$try = $base . ' (' . $i . ')' . $ext;
			}
			$node->move($userFolder->getPath() . '/' . $folder . '/' . $try);
			return true;
		} catch (\Throwable $e) {
			return false;
		}
	}

	/** @return string[] the ids of the attachments held for a collection */
	public function heldIds(string $userId, string $folder): array {
		$folder = trim($this->sanitizePath($folder), '/');
		try {
			$userFolder = $this->rootFolder->getUserFolder($userId);
			if ($folder === '' || !$userFolder->nodeExists($folder . '/' . self::HOLD)) {
				return [];
			}
			return array_map(fn ($n) => (string)$n->getId(), $userFolder->get($folder . '/' . self::HOLD)->getDirectoryListing());
		} catch (\Throwable $e) {
			return [];
		}
	}

	/** Whether file $id lies inside $folder (one set aside in it does not count). */
	public function isInFolder(string $userId, string $id, string $folder): bool {
		$folder = trim($this->sanitizePath($folder), '/');
		$node = $folder === '' ? null : $this->nodeById($userId, $id);
		if ($node === null) {
			return false;
		}
		try {
			$rel = ltrim((string)$this->rootFolder->getUserFolder($userId)->getRelativePath($node->getPath()), '/');
		} catch (\Throwable $e) {
			return false;
		}
		return str_starts_with($rel, $folder . '/') && !str_starts_with($rel, $folder . '/' . self::HOLD . '/');
	}

	/** Move file $id into $folder; it keeps its id (and a name of its own there). */
	public function moveInto(string $userId, string $id, string $folder): bool {
		$node = $this->nodeById($userId, $id);
		if ($node === null) {
			return false;
		}
		try {
			$dir = $this->ensurePath($userId, $folder);
			$node->move($dir->getPath() . '/' . self::freeName($dir, $node->getName()));
			return true;
		} catch (\Throwable $e) {
			return false;
		}
	}

	/** Copy file $id into $folder and return the copy's id, or null when it could not be made. */
	public function copyInto(string $userId, string $id, string $folder): ?string {
		$node = $this->nodeById($userId, $id);
		if ($node === null) {
			return null;
		}
		try {
			$dir = $this->ensurePath($userId, $folder);
			return (string)$node->copy($dir->getPath() . '/' . self::freeName($dir, $node->getName()))->getId();
		} catch (\Throwable $e) {
			return null;
		}
	}

	private static function freeName(Folder $dir, string $name): string {
		$dot = strrpos($name, '.');
		$base = $dot ? substr($name, 0, $dot) : $name;
		$ext = $dot ? substr($name, $dot) : '';
		$try = $name;
		for ($i = 2; $dir->nodeExists($try); $i++) {
			$try = $base . ' (' . $i . ')' . $ext;
		}
		return $try;
	}

	/**
	 * Resolve an attached file for download (documents + notes only).
	 * @return array{content:string,mime:string,name:string}|null
	 */
	public function resolveFile(string $userId, string $id): ?array {
		$node = $this->nodeById($userId, $id);
		if ($node === null) {
			return null;
		}
		$ext = $this->extOf($node->getName());
		if (!isset(self::DOC_EXT[$ext]) && !in_array($ext, self::NOTE_EXT, true)) {
			return null;
		}
		return ['content' => $node->getContent(), 'mime' => $node->getMimeType(), 'name' => $node->getName()];
	}
}
