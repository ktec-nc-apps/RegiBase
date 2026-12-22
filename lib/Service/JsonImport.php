<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

/**
 * JSON import. Accepts either:
 *   - an array of flat objects: [{"name":"...","url":"..."}, ...]
 *   - a RegiBase export object: {"collection":{...},"fields":[...],"records":[...]}
 *   - a single flat object (treated as one record)
 * Produces the same analysis/records contract as CsvImport.
 */
class JsonImport {
	/** What else a field of an exported file brings with it: its choices, "required", how it is shown. */
	private const KEPT = ['options' => 1, 'required' => 1, 'list_show' => 1, 'table_show' => 1, 'card_show' => 1,
		'placeholder' => 1, 'concat' => 1, 'concat_sep' => 1, 'concat_sep_char' => 1];

	public static function looksLikeJson(string $text): bool {
		$t = ltrim($text);
		return $t !== '' && ($t[0] === '[' || $t[0] === '{');
	}

	private static function decode(string $text) {
		// a long number without quotes (a card number) stays as its digits, not 1.2345678901235E+19 (review K18)
		$data = json_decode($text, true, 512, JSON_BIGINT_AS_STRING);
		if ($data === null && trim($text) !== 'null') {
			throw new \RuntimeException('Failed to parse JSON');
		}
		return $data;
	}

	private static function isList(array $a): bool {
		if (function_exists('array_is_list')) {
			return array_is_list($a);
		}
		return $a === [] || array_keys($a) === range(0, count($a) - 1);
	}

	/** Normalise any accepted shape into [fieldsMeta[]|null, rows[](assoc), formatLabel]. */
	private static function normalise($data): array {
		if (is_array($data) && isset($data['records']) && is_array($data['records'])) {
			// RegiBase export object
			$fields = is_array($data['fields'] ?? null) ? $data['fields'] : null;
			return [$fields, array_values($data['records']), 'RegiBase JSON', $data['collection'] ?? null];
		}
		if (is_array($data) && self::isList($data)) {
			$rows = array_values(array_filter($data, 'is_array'));
			return [null, $rows, 'JSON (array)', null];
		}
		if (is_array($data)) {
			// single object -> one record
			return [null, [$data], 'JSON (single object)', null];
		}
		throw new \RuntimeException('Unsupported JSON format');
	}

	/**
	 * The key an exported file's encrypted values are under, as the export wrote it; [] when it
	 * holds none, or does not say (a file from before exports did).
	 * @return array{key_id?: string, key_wrap?: string, master_id?: string}
	 */
	public static function keyOf(string $text): array {
		if (!str_contains($text, 'rbenc1:')) {
			return [];
		}
		$k = self::decode($text);
		$k = is_array($k) && is_array($k['records'] ?? null) && is_array($k['encryption'] ?? null) ? $k['encryption'] : [];
		return array_filter(array_intersect_key($k, ['key_id' => 1, 'key_wrap' => 1, 'master_id' => 1]), 'is_string');
	}

	private static function scalar($v): string {
		if ($v === null) {
			return '';
		}
		if (is_bool($v)) {
			return $v ? 'true' : 'false';
		}
		if (is_scalar($v)) {
			return (string)$v;
		}
		return json_encode($v, JSON_UNESCAPED_UNICODE);
	}

	public static function analyze(string $text, \OCP\IL10N $l): array {
		[$fields, $rows, $label, $coll] = self::normalise(self::decode($text));

		$columns = [];
		if ($fields !== null) {
			// columns straight from the export's field definitions
			foreach ($fields as $i => $f) {
				$key = (string)($f['key'] ?? ('col_' . ($i + 1)));
				$columns[] = [
					'index' => $i,
					'header' => $key,
					'key' => $key,
					'label' => (string)($f['label'] ?? $key),
					'type' => (string)($f['type'] ?? 'text'),
					'secret' => !empty($f['secret']),
					'is_title' => !empty($f['is_title']),
				] + array_intersect_key($f, self::KEPT);
			}
		} else {
			// derive columns from the union of object keys (first-seen order)
			$seen = [];
			foreach ($rows as $row) {
				foreach (array_keys($row) as $k) {
					if (!isset($seen[$k])) {
						$seen[$k] = true;
					}
				}
			}
			$i = 0;
			foreach (array_keys($seen) as $k) {
				$k = (string)$k;   // PHP makes a number of a name like "2024"
				$secret = CsvImport::isSecret($k);
				$columns[] = [
					'index' => $i,
					'header' => $k,
					'key' => CsvImport::slugKey($k, $i),
					'label' => $k,
					'type' => CsvImport::inferType($k, $secret),
					'secret' => $secret,
					'is_title' => false,
				];
				$i++;
			}
		}
		$columns = CsvImport::uniqueKeys($columns);
		$hasTitle = false;
		foreach ($columns as $c) {
			if ($c['is_title']) { $hasTitle = true; break; }
		}
		if (!$hasTitle && count($columns) > 0) {
			$columns[0]['is_title'] = true;
		}

		$sample = [];
		foreach (array_slice($rows, 0, 5) as $row) {
			$line = [];
			foreach ($columns as $c) {
				$line[] = self::scalar($row[$c['header']] ?? '');
			}
			$sample[] = $line;
		}

		return [
			'format' => 'json',
			'formatLabel' => $l->t($label),
			'suggestedName' => is_array($coll) ? (string)($coll['name'] ?? $l->t('Imported data')) : $l->t('Imported data (JSON)'),
			'suggestedIcon' => is_array($coll) ? (string)($coll['icon'] ?? '📥') : '📥',
			'suggestedColor' => is_array($coll) ? (string)($coll['color'] ?? '#0ea5e9') : '#0ea5e9',
			'columns' => $columns,
			'rowCount' => count($rows),
			'sample' => $sample,
		];
	}

	/** @return array{fields: array, records: array} */
	public static function buildRecords(string $text, array $columns): array {
		[, $rows] = self::normalise(self::decode($text));
		$columns = CsvImport::uniqueKeys(array_values($columns));
		$fields = [];
		foreach ($columns as $c) {
			$fields[] = [
				'key' => $c['key'],
				'label' => $c['label'],
				'type' => $c['type'],
				'secret' => !empty($c['secret']),
				'is_title' => !empty($c['is_title']),
			] + array_intersect_key($c, self::KEPT);
		}
		$records = [];
		foreach ($rows as $row) {
			$data = [];
			foreach ($columns as $c) {
				$v = self::scalar($row[$c['header']] ?? '');
				if ($v !== '') {
					$data[$c['key']] = $v;
				}
			}
			$records[] = $data;
		}
		return ['fields' => $fields, 'records' => $records];
	}
}
