<?php
/**
 * To the Tables app and back: no value is dropped or changed on the way. Tables is played by
 * stand-ins that keep and show a cell as Tables 2.5.0 does (its lib/Service/ColumnTypes and
 * lib/Db/RowCell*Mapper): a value that does not fit its column becomes null, without an error,
 * and a number is shown with the decimals of its column.
 *
 * Run: php tests/tables_bridge_test.php
 */
namespace OCA\Tables\Dto {
	class Column {
		public function __construct(public ?string $title = null, public ?string $type = null, public ?string $subtype = null, public ?int $numberDecimals = null) {}
	}
}
namespace OCA\Tables\Service {
	class Thing {
		public function __construct(public int $id, public object $d, public array $opts = []) {}
		public function getId() { return $this->id; }
		public function getTitle() { return $this->d->title; }
		public function getEmoji() { return ''; }
		public function getType() { return $this->d->type; }
		public function getSubtype() { return $this->d->subtype; }
		public function getSelectionOptionsArray() { return $this->opts; }
		public function getData() { return $this->d->cells; }
	}
	class TableService {
		public function create($title, ...$x) { return new Thing(1, (object)['title' => $title]); }
		public function find(...$x) { return new Thing(1, (object)['title' => 'T']); }
	}
	class ColumnService {
		public static array $cols = [];
		public function create($user, $table, $view, $dto) { return self::$cols[] = new Thing(count(self::$cols) + 1, $dto); }
		public function findAllByTable(...$x) { return self::$cols; }
	}
	class RowService {
		public static array $rows = [];
		private static function day(string $v, string $f): bool { $d = date_create($v); return $d && $d->format($f) === $v; }
		public function create($table, $view, $data) {
			$cells = [];
			foreach ($data as $c) {
				$d = ColumnService::$cols[$c['columnId'] - 1]->d;
				$v = $c['value'];
				$v = match ($d->type . '-' . $d->subtype) {
					'number-' => !$v || floatval($v) ? floatval($v) : null,
					'datetime-date' => self::day((string)$v, 'Y-m-d') ? $v : null,
					'datetime-' => self::day((string)$v, 'Y-m-d H:i') ? $v : '',
					default => $v,
				};
				if ($d->type === 'number' && $v !== null) {
					$v = $d->numberDecimals === 0 ? (int)$v : round($v, $d->numberDecimals);
				}
				$cells[] = ['columnId' => $c['columnId'], 'value' => $v];
			}
			self::$rows[] = new Thing(count(self::$rows) + 1, (object)['cells' => $cells]);
		}
		public function findAllByTable(...$x) { return self::$rows; }
	}
}
namespace {
	require __DIR__ . '/boot.php';
	use OCA\RegiBase\Service\TablesBridge;
	use OCA\Tables\Dto\Column;
	use OCA\Tables\Service as T;

	class OC {
		public static $server;
	}
	OC::$server = new class {
		public function get($n) { return new $n(); }
	};

	/** Out and in again: the values of each record under the fields' labels, and the column types. */
	function there(array $fields, array $rows): array {
		T\ColumnService::$cols = T\RowService::$rows = [];
		$b = new TablesBridge();
		$b->exportCollection('alice', 'T', null, '', $fields, array_map(static fn ($d) => ['data' => $d], $rows));
		return back($b);
	}
	function back(TablesBridge $b): array {
		$r = $b->buildImport('alice', 1);
		$label = array_column($r['fields'], 'label', 'key');
		return [array_map(static fn ($d) => array_combine(array_map(static fn ($k) => $label[$k], array_keys($d)), array_values($d)), $r['records']),
			array_column($r['fields'], 'type', 'label')];
	}

	foreach ([
		'number' => [[12.5, '3', '-0.25', 0.1], ['12.5', '3', '-0.25', '0.1'], 'number'],
		'number, whole' => [[5, '1200'], ['5', '1200'], 'number'],
		'number, not only numbers' => [['12.5', 'about 5'], ['12.5', 'about 5'], 'text'],
		'number, leading zeros' => [['0012'], ['0012'], 'text'],
		'number, 17 digits' => [['98765432101234567'], ['98765432101234567'], 'text'],
		'month' => [['2026-02'], ['2026-02'], 'text'],
		'date' => [['2026-02-28', '2024-02-29'], ['2026-02-28', '2024-02-29'], 'date'],
		'date, one as Excel writes it' => [['2026-02-28', '2026/2/3'], ['2026-02-28', '2026/2/3'], 'text'],
		'datetime' => [['2026-02-28 09:30'], ['2026-02-28 09:30'], 'datetime'],
		'datetime, a day alone' => [['2026-02-28'], ['2026-02-28'], 'text'],
		'textarea' => [["a\nb"], ["a\nb"], 'textarea'],
		'checkbox' => [['red, green'], ['red, green'], 'text'],
	] as $what => [$in, $want, $type]) {
		attempt($what, function () use ($what, $in, $want, $type): void {
			[$rows, $types] = there([['key' => 'f', 'label' => 'F', 'type' => explode(',', $what)[0]]], array_map(static fn ($v) => ['f' => $v], $in));
			$got = array_map(static fn ($r) => $r['F'] ?? null, $rows);
			// a number is kept with the decimals of the column: 3 comes back as 3
			check($what, $got === $want && $types['F'] === $type, json_encode([$got, $types]));
		});
	}

	attempt('links, people and numbers of a table', function (): void {
		T\ColumnService::$cols = [
			new T\Thing(1, new Column(title: 'Site', type: 'text', subtype: 'link')),
			new T\Thing(2, new Column(title: 'Who', type: 'usergroup')),
			new T\Thing(3, new Column(title: 'Sum', type: 'number', numberDecimals: 6)),
		];
		T\RowService::$rows = [new T\Thing(1, (object)['cells' => [
			['columnId' => 1, 'value' => json_encode(['title' => 'Our site', 'value' => 'https://example.org/a?b=1', 'providerId' => 'url'])],
			['columnId' => 2, 'value' => [['id' => 'bob', 'type' => 0, 'displayName' => 'Bob B.'], ['id' => 'staff', 'type' => 1, 'displayName' => 'Staff']]],
			['columnId' => 3, 'value' => 123456789.123456],
		]])];
		[$rows] = back(new TablesBridge());
		check('the address of a link, for the URL field it goes into', $rows[0]['Site'] === 'https://example.org/a?b=1', $rows[0]['Site']);
		check('the names of people and groups', $rows[0]['Who'] === 'Bob B., Staff', $rows[0]['Who']);
		check('all digits of a number', $rows[0]['Sum'] === '123456789.123456', $rows[0]['Sum']);
	});
	finish();
}
