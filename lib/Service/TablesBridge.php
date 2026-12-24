<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

use OCP\App\IAppManager;
use OCP\Server;

/**
 * Bridge to the Nextcloud Tables app (in-process). Import a Tables table into a
 * RegiBase collection, and export a RegiBase collection into a new Tables table.
 *
 * Tables exposes no public OCP API, so its service classes are resolved lazily
 * from the server container and the app is treated as optional (available()).
 */
class TablesBridge {
	/** RegiBase field types that hold attachments (file ids) — cannot go to Tables. */
	private const ATTACH_TYPES = ['image', 'image_crop', 'file'];

	/**
	 * Whether Tables can be used by the signed-in user: enabled for them (not only installed;
	 * an app can be limited to groups) and with the service classes this bridge calls (review P20).
	 */
	public function available(): bool {
		try {
			$user = Server::get(\OCP\IUserSession::class)->getUser();
			return Server::get(IAppManager::class)->isEnabledForUser('tables', $user)
				&& class_exists(\OCA\Tables\Service\TableService::class);
		} catch (\Throwable $e) {
			return false;
		}
	}

	/** @return object */
	private function tableService() { return Server::get(\OCA\Tables\Service\TableService::class); }
	/** @return object */
	private function columnService() { return Server::get(\OCA\Tables\Service\ColumnService::class); }
	/** @return object */
	private function rowService() { return Server::get(\OCA\Tables\Service\RowService::class); }

	/**
	 * Tables the user can access, for the import picker.
	 * @return array<int, array{id:int, title:string, emoji:?string, columns:int}>
	 */
	public function listTables(string $userId): array {
		$out = [];
		foreach ($this->tableService()->findAll($userId) as $t) {
			$id = (int)$t->getId();
			$cols = 0;
			try {
				$cols = count($this->columnService()->findAllByTable($id, $userId));
			} catch (\Throwable $e) { /* keep listing */ }
			$out[] = [
				'id' => $id,
				'title' => (string)$t->getTitle(),
				'emoji' => self::read($t, 'getEmoji') ?: null,
				'columns' => $cols,
			];
		}
		return $out;
	}

	/** A value of a table or column. Their getters are magic: method_exists() says no to every one of them. */
	private static function read(object $entity, string $getter): string {
		try {
			return (string)$entity->$getter();
		} catch (\BadFunctionCallException) {
			return ''; // not in this version of Tables
		}
	}

	private static function subtype($col): string {
		return self::read($col, 'getSubtype');
	}

	/** Whether a selection column takes several choices (they are kept as a list of option ids). */
	private static function several(string $subtype): bool {
		return $subtype === 'selection-multi' || $subtype === 'multi';
	}

	/** Slug a column title into a stable RegiBase field key. */
	private static function keyFor(string $title, int $colId, array $used): string {
		$k = strtolower(trim($title));
		$k = preg_replace('/[^a-z0-9]+/u', '_', $k) ?? '';
		$k = trim($k, '_');
		if ($k === '' || preg_match('/[^\x00-\x7F]/', $k)) {
			$k = 'col' . $colId;
		}
		$base = substr($k, 0, 180);
		$k = $base;
		$n = 2;
		while (in_array($k, $used, true)) {
			$k = $base . '_' . $n;
			$n++;
		}
		return $k;
	}

	/** Map one Tables column to a RegiBase field definition. */
	private function fieldFor($col, string $key): array {
		$type = (string)$col->getType();
		$sub = self::subtype($col);
		$f = ['key' => $key, 'label' => (string)$col->getTitle(), 'type' => 'text'];
		switch ($type) {
			case 'number':
				$f['type'] = 'number';
				break;
			case 'datetime':
				// a date, or a date and time; a time of day alone stays text
				$f['type'] = ($sub === 'date') ? 'date' : (($sub === '' || $sub === null) ? 'datetime' : 'text');
				break;
			case 'text':
				if ($sub === 'long' || $sub === 'rich') {
					$f['type'] = 'textarea';
				} elseif ($sub === 'link') {
					$f['type'] = 'url';
				} else {
					$f['type'] = 'text';
				}
				break;
			case 'selection':
				if ($sub === '' || $sub === 'default' || self::several($sub)) {
					$opts = [];
					foreach ($col->getSelectionOptionsArray() as $o) {
						if (isset($o['label'])) {
							$opts[] = (string)$o['label'];
						}
					}
					$f['type'] = self::several($sub) ? 'checkbox' : 'select';
					$f['options'] = $opts;
				} else {
					$f['type'] = 'text';
				}
				break;
			default:
				$f['type'] = 'text';
		}
		return $f;
	}

	/** Convert a stored Tables cell value to a RegiBase string, resolving selection ids. */
	private function cellToString($col, $value, array $selMap): string {
		if ($value === null || $value === '') {
			return '';
		}
		$type = (string)$col->getType();
		$sub = self::subtype($col);
		if ($type === 'text' && $sub === 'link') {
			// stored as {"title", "value": the address, "providerId"}; a URL field holds the address
			$link = is_array($value) ? $value : json_decode((string)$value, true);
			return is_array($link) ? (string)($link['value'] ?? $link['resourceUrl'] ?? '') : (string)$value;
		}
		if ($type === 'usergroup' && is_array($value)) {
			// a list of {"id", "type", "displayName"}
			return implode(', ', array_map(static fn ($v) => is_array($v) ? (string)($v['displayName'] ?? $v['id'] ?? '') : (string)$v, isset($value['id']) ? [$value] : $value));
		}
		if (is_float($value)) {
			return (string)json_encode($value);   // all its digits: a cast to string keeps 14
		}
		if ($type === 'selection' && ($sub === '' || $sub === 'default' || self::several($sub))) {
			$ids = is_array($value) ? $value : (is_string($value) && str_starts_with($value, '[') ? (json_decode($value, true) ?: [$value]) : [$value]);
			$labels = [];
			foreach ((array)$ids as $id) {
				$labels[] = $selMap[(string)$id] ?? (string)$id;
			}
			return implode(', ', $labels);
		}
		if ($type === 'datetime' && $sub === 'date') {
			return substr((string)$value, 0, 10);
		}
		if ($type === 'datetime' && ($sub === '' || $sub === null)) {
			return str_replace('T', ' ', substr((string)$value, 0, 16));
		}
		if (is_array($value)) {
			return implode(', ', array_map(fn ($v) => is_scalar($v) ? (string)$v : json_encode($v), $value));
		}
		return (string)$value;
	}

	/**
	 * Build a RegiBase collection payload (fields + records) from a Tables table.
	 * @return array{name:string, icon:string, color:string, view:string, fields:array, records:array}
	 */
	public function buildImport(string $userId, int $tableId): array {
		$table = $this->tableService()->find($tableId, false, $userId);
		$columns = $this->columnService()->findAllByTable($tableId, $userId);

		$fields = [];
		$byColId = [];       // columnId => field key
		$selMaps = [];       // columnId => [optionId => label]
		$used = [];
		foreach ($columns as $col) {
			$colId = (int)$col->getId();
			$key = self::keyFor((string)$col->getTitle(), $colId, $used);
			$used[] = $key;
			$fields[] = $this->fieldFor($col, $key);
			$byColId[$colId] = $col;
			$map = [];
			if ((string)$col->getType() === 'selection') {
				try {
					foreach ($col->getSelectionOptionsArray() as $o) {
						if (isset($o['id'])) {
							$map[(string)$o['id']] = (string)($o['label'] ?? $o['id']);
						}
					}
				} catch (\Throwable $e) { /* ignore */ }
			}
			$selMaps[$colId] = $map;
		}
		$keyByColId = [];
		foreach ($fields as $i => $f) {
			$keyByColId[(int)$columns[$i]->getId()] = $f['key'];
		}

		$records = [];
		foreach ($this->rowService()->findAllByTable($tableId, $userId) as $row) {
			$data = [];
			foreach (($row->getData() ?? []) as $cell) {
				$colId = (int)($cell['columnId'] ?? 0);
				if (!isset($byColId[$colId])) {
					continue;
				}
				$s = $this->cellToString($byColId[$colId], $cell['value'] ?? null, $selMaps[$colId] ?? []);
				if ($s !== '') {
					$data[$keyByColId[$colId]] = $s;
				}
			}
			$records[] = $data;
		}

		$emoji = self::read($table, 'getEmoji');
		return [
			'name' => (string)$table->getTitle(),
			'icon' => $emoji !== '' ? $emoji : '📊',
			'color' => '#16a34a',
			'view' => 'list',
			'fields' => $fields,
			'records' => $records,
		];
	}

	/**
	 * Export a RegiBase collection (its fields + records) into a NEW Tables table.
	 * Secret and attachment fields are skipped (their stored values are ciphertext
	 * or file ids and would be meaningless in Tables).
	 * @param array $fields  RegiBase field definitions (jsonSerialize form)
	 * @param array $records RegiBase records (each with a 'data' assoc keyed by field key)
	 * @return array{tableId:int, exported:int, skippedFields:int}
	 */
	public function exportCollection(string $userId, string $title, ?string $emoji, ?string $description, array $fields, array $records): array {
		$table = $this->tableService()->create($title, 'custom', $emoji ?: null, (string)($description ?? ''), $userId);
		$tableId = (int)$table->getId();

		$colIdByKey = [];
		$typeByKey = [];
		$skipped = 0;
		foreach ($fields as $f) {
			if (!empty($f['secret']) || in_array((string)($f['type'] ?? 'text'), self::ATTACH_TYPES, true)) {
				$skipped++;
				continue;
			}
			$key = (string)$f['key'];
			$values = [];
			foreach ($records as $rec) {
				$v = $rec['data'][$key] ?? $rec[$key] ?? null;
				if ($v !== null && $v !== '') {
					$values[] = $v;
				}
			}
			[$type, $decimals] = self::columnTypeFor((string)($f['type'] ?? 'text'), $values);
			$dto = $this->columnDtoFor(['type' => $type] + $f, $decimals);
			$col = $this->columnService()->create($userId, $tableId, null, $dto);
			$colIdByKey[$key] = (int)$col->getId();
			$typeByKey[$key] = $type;
		}

		$exported = 0;
		foreach ($records as $rec) {
			$data = [];
			$rowData = is_array($rec['data'] ?? null) ? $rec['data'] : (is_array($rec) ? $rec : []);
			foreach ($colIdByKey as $key => $colId) {
				if (!array_key_exists($key, $rowData)) {
					continue;
				}
				$val = $this->exportValue($typeByKey[$key] ?? 'text', $rowData[$key]);
				if ($val === null || $val === '') {
					continue;
				}
				$data[] = ['columnId' => $colId, 'value' => $val];
			}
			$this->rowService()->create($tableId, null, $data);
			$exported++;
		}

		return ['tableId' => $tableId, 'exported' => $exported, 'skippedFields' => $skipped];
	}

	/**
	 * The type a field gets in Tables: its own when Tables keeps every value of it, else text.
	 * Tables drops a value that does not fit its column without a word (a month in a date
	 * column, "about 5" in a number column) and shows a number with the decimals of the column.
	 * @return array{0: string, 1: int} type, decimals of a number column
	 */
	private static function columnTypeFor(string $type, array $values): array {
		$decimals = 0;
		foreach ($type === 'month' ? [] : $values as $v) {
			$v = is_float($v) ? (string)json_encode($v) : (is_scalar($v) ? (string)$v : '');
			switch ($type) {
				case 'number':
					// kept as a floating point number: exact to 15 digits, without leading zeros
					if (!preg_match('/^-?(?:0|[1-9]\d*)(?:\.(\d+))?$/', $v, $m) || strlen(ltrim(preg_replace('/\D/', '', $v), '0')) > 15) {
						return ['text', 0];
					}
					$decimals = max($decimals, strlen($m[1] ?? ''));
					break;
				case 'date':
				case 'datetime':
				case 'datetime_sec':
					$time = $type === 'date' ? '' : ' ([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?';
					if (!preg_match('/^(\d{4})-(\d\d)-(\d\d)' . $time . '$/', $v, $m) || !checkdate((int)$m[2], (int)$m[3], (int)$m[1])) {
						return ['text', 0];
					}
			}
		}
		return [$type === 'month' ? 'text' : $type, $decimals];
	}

	private function columnDtoFor(array $f, int $decimals = 0) {
		$title = (string)($f['label'] ?? $f['key'] ?? 'Column');
		$type = (string)($f['type'] ?? 'text');
		$dtoClass = \OCA\Tables\Dto\Column::class;
		switch ($type) {
			case 'number':
				return new $dtoClass(title: $title, type: 'number', numberDecimals: $decimals);
			case 'textarea':
				return new $dtoClass(title: $title, type: 'text', subtype: 'long');
			case 'date':
				return new $dtoClass(title: $title, type: 'datetime', subtype: 'date');
			case 'datetime':
			case 'datetime_sec':
				// Tables keeps minutes, not seconds
				return new $dtoClass(title: $title, type: 'datetime');
			default:
				return new $dtoClass(title: $title, type: 'text', subtype: 'line');
		}
	}

	private function exportValue(string $type, $value) {
		if ($value === null) {
			return '';
		}
		if (is_array($value)) {
			$value = implode(', ', array_map(fn ($v) => is_scalar($v) ? (string)$v : json_encode($v), $value));
		}
		if ($type === 'number') {
			return is_numeric($value) ? (float)$value : (string)$value;
		}
		if ($type === 'date') {
			return substr((string)$value, 0, 10);
		}
		if ($type === 'datetime' || $type === 'datetime_sec') {
			return substr((string)$value, 0, 16);
		}
		return is_float($value) ? (string)json_encode($value) : (string)$value;
	}
}
