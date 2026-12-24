<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

/**
 * CSV import: parse arbitrary CSV, auto-detect known formats (e.g. Google
 * Password Manager), infer a field schema, and build a collection from it.
 * Ported from the standalone RegiBase (src/import.ts).
 */
class CsvImport {
	private const SECRET_RE = '/pass|pwd|pin|cvc|cvv|secret|token|暗証|パスワード|セキュリティ/iu';
	private const URL_RE = '/\burl\b|website|link|サイト|homepage/iu';
	private const EMAIL_RE = '/e?-?mail|メール/iu';
	private const NOTE_RE = '/note|memo|comment|備考|メモ|摘要/iu';
	private const TEL_RE = '/\btel\b|phone|mobile|電話/iu';
	private const DATE_RE = '/date|期限|日付|発行日/iu';

	/**
	 * The separator of a CSV: comma, semicolon (Excel where the decimal mark is a comma) or
	 * tab, whichever the first line has most of, outside quotes. A ; or tab separated file
	 * came in as a single column (review K15). Comma when there is none.
	 */
	public static function detectDelimiter(string $text): string {
		$counts = [',' => 0, ';' => 0, "\t" => 0];
		$inQuotes = false;
		$start = true;   // nothing of the field yet: only here does a " open a quoted one (see parse())
		$n = strlen($text);
		for ($i = str_starts_with($text, "\xEF\xBB\xBF") ? 3 : 0; $i < $n; $i++) {
			$c = $text[$i];
			$was = $start;
			$start = $was ? $c === ' ' || isset($counts[$c]) : !$inQuotes && isset($counts[$c]);
			if ($c === '"') {
				$inQuotes = !$inQuotes && $was;
			} elseif (!$inQuotes && ($c === "\n" || $c === "\r")) {
				break;
			} elseif (!$inQuotes && isset($counts[$c])) {
				$counts[$c]++;
			}
		}
		arsort($counts);
		$best = (string)array_key_first($counts);
		return $counts[$best] > 0 ? $best : ',';
	}

	/** RFC4180-ish CSV parser (quotes, escaped "", CRLF, newlines in quotes). */
	public static function parseCsv(string $text, ?string $delim = null): array {
		return self::parse($text, $delim, false);
	}

	/**
	 * A " opens a quoted cell at its beginning only: one in the middle (5" disk) is a character
	 * like any other, and used to swallow everything up to the next one. A line ends at CR, LF
	 * or both (Excel for Mac can write CR alone).
	 *
	 * @param bool $trim take the spaces off around a cell; what is in quotes is meant as it is
	 */
	private static function parse(string $text, ?string $delim, bool $trim): array {
		$delim ??= self::detectDelimiter($text);
		$rows = [];
		$field = '';
		$row = [];
		$inQuotes = false;
		$quoted = false;   // this cell was in quotes
		$i = 0;
		$n = strlen($text);
		// strip UTF-8 BOM
		if ($n >= 3 && substr($text, 0, 3) === "\xEF\xBB\xBF") {
			$i = 3;
		}
		$end = static function () use (&$row, &$field, &$quoted, $trim): void {
			$row[] = $trim && !$quoted ? trim($field) : $field;
			$field = '';
			$quoted = false;
		};
		while ($i < $n) {
			$c = $text[$i];
			if ($inQuotes) {
				if ($c === '"') {
					if ($i + 1 < $n && $text[$i + 1] === '"') { $field .= '"'; $i += 2; continue; }
					$inQuotes = false; $i++; continue;
				}
				$field .= $c; $i++; continue;
			}
			if ($c === '"' && !$quoted && trim($field) === '') { $inQuotes = $quoted = true; $field = ''; $i++; continue; }
			if ($c === $delim) { $end(); $i++; continue; }
			if ($c === "\r" || $c === "\n") {
				$end(); $rows[] = $row; $row = [];
				$i += $c === "\r" && $i + 1 < $n && $text[$i + 1] === "\n" ? 2 : 1;
				continue;
			}
			if ($quoted && ($c === ' ' || $c === "\t")) { $i++; continue; }   // between the closing " and the separator
			$field .= $c; $i++;
		}
		if ($field !== '' || $quoted || count($row) > 0) { $end(); $rows[] = $row; }
		return $rows;
	}

	/** Begins a formula in a spreadsheet, once the apostrophes put before it are off. */
	private const FORMULA = "/^'*[=+\\-@\\t\\r]/";

	/**
	 * A cell for our own CSV. One beginning with = + - @ or a tab / CR is taken for a formula by
	 * Excel and LibreOffice (=HYPERLINK(...), =cmd|...), so it is written as text behind an
	 * apostrophe, as the spreadsheets themselves do. A plain number such as -5 is left alone: it
	 * cannot be a formula, and the apostrophe would make it text (review). unescape() takes the
	 * apostrophe off again; so that it can, a value that has one there itself gets another.
	 */
	public static function cell(string $s): string {
		if (preg_match(self::FORMULA, $s) && !preg_match('/^[+-]?\d+([.,]\d+)?$/', $s)) {
			$s = "'" . $s;
		}
		if (preg_match('/["\r\n,;\t]|^\s|\s$/', $s)) {
			$s = '"' . str_replace('"', '""', $s) . '"';
		}
		return $s;
	}

	/**
	 * The apostrophes cell() put before a possible formula come off: a phone number (+81...) or a
	 * password (-x...) came back from an exported file with one it never had. Only in a file where
	 * every such cell has one; another program's file has them because they belong there.
	 */
	private static function unescape(array $rows): array {
		$found = false;
		foreach ($rows as $r) {
			foreach ($r as $c) {
				if (preg_match(self::FORMULA, $c)) {
					if ($c[0] === "'") {
						$found = true;
					} elseif (!preg_match('/^[+-]?[\d.,]+%?$/', $c)) {
						return $rows;
					}
				}
			}
		}
		return !$found ? $rows : array_map(static fn (array $r): array => array_map(
			static fn (string $c): string => $c !== '' && $c[0] === "'" && preg_match(self::FORMULA, $c) ? substr($c, 1) : $c, $r), $rows);
	}

	/** The rows of a file to import: as parsed, spaces around the cells off, the empty ones left out. */
	private static function rows(string $csv): array {
		return self::unescape(self::nonEmptyRows(self::parse($csv, null, true)));
	}

	private static function nonEmptyRows(array $rows): array {
		return array_values(array_filter($rows, function ($r) {
			foreach ($r as $c) {
				if (trim($c) !== '') { return true; }
			}
			return false;
		}));
	}

	public static function slugKey(string $s, int $fallbackIndex): string {
		$base = mb_strtolower(trim($s));
		$base = preg_replace('/[^a-z0-9぀-ヿ一-鿿]+/u', '_', $base);
		$base = trim((string)$base, '_');
		return $base !== '' ? $base : ('col_' . ($fallbackIndex + 1));
	}

	/**
	 * Give every column a key of its own. Headings such as "E-mail" and "E mail", or two
	 * "Memo" columns, came out as the same key: the fields were told apart, but every row
	 * wrote both values into one key, so one column was lost without a word (review K13).
	 */
	public static function uniqueKeys(array $columns): array {
		$used = [];
		foreach ($columns as $i => $c) {
			$key = (string)($c['key'] ?? '');
			if ($key === '') {
				$key = 'col_' . ($i + 1);
			}
			$try = $key;
			for ($n = 2; isset($used[$try]); $n++) {
				$try = $key . '_' . $n;
			}
			$used[$try] = true;
			$columns[$i]['key'] = $try;
		}
		return $columns;
	}

	public static function isSecret(string $header): bool {
		return (bool)preg_match(self::SECRET_RE, $header);
	}

	public static function inferType(string $header, bool $secret): string {
		if ($secret) { return 'password'; }
		if (preg_match(self::URL_RE, $header)) { return 'url'; }
		if (preg_match(self::EMAIL_RE, $header)) { return 'email'; }
		if (preg_match(self::NOTE_RE, $header)) { return 'textarea'; }
		if (preg_match(self::TEL_RE, $header)) { return 'tel'; }
		if (preg_match(self::DATE_RE, $header)) { return 'date'; }
		return 'text';
	}

	/** Known-format recognizers keyed by header signature. */
	private static function recognizers(): array {
		return [
			[
				'format' => 'google_passwords',
				'formatLabel' => 'Google Password Manager',
				'name' => 'Passwords (Google import)',
				'icon' => '🔐',
				'color' => '#2563eb',
				'signature' => ['name', 'url', 'username', 'password'],
				'map' => [
					'name' => ['label' => 'Service name', 'type' => 'text', 'title' => true],
					'url' => ['label' => 'URL', 'type' => 'url'],
					'username' => ['label' => 'Username', 'type' => 'text'],
					'password' => ['label' => 'Password', 'type' => 'password', 'secret' => true],
					'note' => ['label' => 'Memo', 'type' => 'textarea'],
				],
			],
		];
	}

	public static function analyze(string $csv, \OCP\IL10N $l): array {
		$rows = self::rows($csv);
		if (count($rows) === 0) {
			throw new \RuntimeException('The CSV is empty');
		}
		$headers = array_map('trim', $rows[0]);
		$dataRows = array_slice($rows, 1);
		$lowered = array_map('mb_strtolower', $headers);

		$rec = null;
		foreach (self::recognizers() as $r) {
			$ok = true;
			foreach ($r['signature'] as $s) {
				if (!in_array($s, $lowered, true)) { $ok = false; break; }
			}
			if ($ok) { $rec = $r; break; }
		}

		$columns = [];
		foreach ($headers as $index => $header) {
			$low = mb_strtolower($header);
			$override = ($rec && isset($rec['map'][$low])) ? $rec['map'][$low] : null;
			$secret = $override['secret'] ?? (bool)preg_match(self::SECRET_RE, $header);
			$columns[] = [
				'index' => $index,
				'header' => $header,
				'key' => self::slugKey($header, $index),
				'label' => isset($override['label']) ? $l->t($override['label']) : ($header !== '' ? $header : ($l->t('Column') . ($index + 1))),
				'type' => $override['type'] ?? self::inferType($header, $secret),
				'secret' => $secret,
				'is_title' => $override['title'] ?? false,
			];
		}
		$columns = self::uniqueKeys($columns);
		// ensure exactly one title
		$hasTitle = false;
		foreach ($columns as $c) {
			if ($c['is_title']) { $hasTitle = true; break; }
		}
		if (!$hasTitle && count($columns) > 0) {
			$columns[0]['is_title'] = true;
		}

		return [
			'format' => $rec['format'] ?? 'generic',
			'formatLabel' => $l->t($rec['formatLabel'] ?? 'Generic CSV'),
			'suggestedName' => $l->t($rec['name'] ?? 'Imported data'),
			'suggestedIcon' => $rec['icon'] ?? '📥',
			'suggestedColor' => $rec['color'] ?? '#0ea5e9',
			'columns' => $columns,
			'rowCount' => count($dataRows),
			'sample' => array_slice($dataRows, 0, 5),
		];
	}

	/**
	 * Build the field list + record data arrays from csv + chosen columns.
	 * @return array{fields: array, records: array}
	 */
	public static function buildRecords(string $csv, array $columns): array {
		$rows = self::rows($csv);
		$dataRows = array_slice($rows, 1);
		$columns = self::uniqueKeys(array_values($columns));
		$fields = [];
		foreach ($columns as $c) {
			$fields[] = [
				'key' => $c['key'],
				'label' => $c['label'],
				'type' => $c['type'],
				'secret' => !empty($c['secret']),
				'is_title' => !empty($c['is_title']),
			];
		}
		$records = [];
		foreach ($dataRows as $r) {
			$data = [];
			foreach ($columns as $c) {
				$v = $r[$c['index']] ?? '';
				if ($v !== '') { $data[$c['key']] = $v; }
			}
			$records[] = $data;
		}
		return ['fields' => $fields, 'records' => $records];
	}
}
