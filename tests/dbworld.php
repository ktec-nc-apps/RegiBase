<?php
/**
 * RegiBase on a real MariaDB: its own migrations, mappers, journal and controller, with only
 * Nextcloud's surroundings (users, session, Files) replaced. For what in-memory tables cannot
 * show: transactions, the versions by session, two requests at once.
 *
 *   RB_TEST_DB_SOCKET   the socket of a MariaDB server kept for tests (root, no password)
 *   RB_TEST_DB_NAME     the database to use (default regibase_test); EVERY TABLE IN IT IS DROPPED
 *
 * Without the socket the test says so and is skipped. Never point it at a server in use.
 *
 *   $w = dbWorld();                      empty tables, user alice
 *   $w->req('browser-1', [params])       a new request: fresh objects, that browser session
 *   $w->call('PUT', 'records/1', [...])  one request through the routes: [status, answer]
 *   $w->failAfter(3, 'regibase_records') the 3rd write to that table from now on throws
 */
declare(strict_types=1);

require_once __DIR__ . '/boot.php';

if (!class_exists('OC', false)) {
	class OC {
		public static $server;
		public static string $SERVERROOT = '';
		public static bool $CLI = true;
	}
}
OC::$SERVERROOT = RB_NC;

use OCA\RegiBase\Service as S;

/** Nextcloud's connection, with a write that can be made to fail. */
class FailingConnection extends OC\DB\Connection {
	public int $failIn = 0;
	public string $failOn = '';
	/** @var ?callable called once before the next write to $pauseOn */
	public $pause = null;
	public string $pauseOn = '';
	public array $reads = [];
	public function executeQuery(string $sql, array $params = [], $types = [], ?Doctrine\DBAL\Cache\QueryCacheProfile $qcp = null): Doctrine\DBAL\Result {
		$this->reads[] = $sql;
		return parent::executeQuery($sql, $params, $types, $qcp);
	}
	public function executeStatement($sql, array $params = [], array $types = []): int {
		if ($this->failIn > 0 && preg_match('/^\s*(insert|update|delete)\b/i', $sql) && str_contains($sql, $this->failOn) && --$this->failIn === 0) {
			throw new RuntimeException('test: the database failed here');
		}
		if ($this->pause !== null && str_contains($sql, $this->pauseOn)) {
			[$f, $this->pause] = [$this->pause, null];
			$f();
		}
		return parent::executeStatement($sql, $params, $types);
	}
}

final class DbWorld {
	public array $made = [];
	public array $sess = [];
	public array $conf = [];     // what the config of the current request has read
	public string $uid = 'alice';
	public string $browser = 'browser-aaaaaaaa';
	public array $params = [];
	public array $groups = [];
	public $db;
	public FailingConnection $conn;
	private object $server;

	public function __construct(bool $fresh = true, public string $name = '') {
		$this->name = $name !== '' ? $name : (getenv('RB_TEST_DB_NAME') ?: 'regibase_test');
		$w = $this;
		$cfg = stub(OCP\IConfig::class, [
			'getUserValue' => static function ($u, $a, $k, $d = '') use ($w) {
				$w->conf[$u] ??= array_column($w->q('select configkey, configvalue from oc_preferences where userid = ? and appid = ?', [$u, $a]), 'configvalue', 'configkey');
				return $w->conf[$u][$k] ?? $d;
			},
			'setUserValue' => static function ($u, $a, $k, $v) use ($w) {
				$w->conn->executeStatement('replace into oc_preferences (userid, appid, configkey, configvalue) values (?, ?, ?, ?)', [$u, $a, $k, (string)$v]);
				if (isset($w->conf[$u])) { $w->conf[$u][$k] = (string)$v; }
			},
			'deleteUserValue' => static function ($u, $a, $k) use ($w) {
				$w->conn->executeStatement('delete from oc_preferences where userid = ? and appid = ? and configkey = ?', [$u, $a, $k]);
				unset($w->conf[$u][$k]);
			},
			'getSystemValueString' => static fn ($k, $d = '') => $d,
			'getSystemValue' => static fn ($k, $d = '') => $d,
			'getAppValue' => static fn ($a, $k, $d = '') => $d,
		]);
		$sys = new class extends OC\SystemConfig {
			public function __construct() {}
			public function getValue($k, $d = '') { return $d; }
		};
		$this->server = new class($w, $cfg, $sys) {
			public function __construct(public $w, public $cfg, public $sys) {}
			public function get(string $n) {
				return $this->w->made[$n] ??= match (true) {
					$n === OCP\IConfig::class => $this->cfg,
					$n === OC\SystemConfig::class => $this->sys,
					$n === OCP\IDBConnection::class => $this->w->db,
					$n === Psr\Log\LoggerInterface::class => new class extends Psr\Log\AbstractLogger {
						public function log($level, string|\Stringable $message, array $context = []): void {
							if (getenv('RB_TEST_LOG')) { fwrite(STDERR, $message . ' ' . ($context['exception'] ?? '') . "\n"); }
						}
					},
					$n === OCP\IRequestId::class => stub($n, ['getId' => static fn () => 'x']),
					$n === Psr\Clock\ClockInterface::class || $n === OCP\AppFramework\Utility\ITimeFactory::class => new class implements Psr\Clock\ClockInterface {
						public function now(): DateTimeImmutable { return new DateTimeImmutable(); }
					},
					str_starts_with($n, 'OCA\\RegiBase\\') => $this->w->make($n),
					default => $this->w->outside($n) ?? stub($n),
				};
			}
			public function query($n) { return $this->get($n); }
			public function getSystemConfig() { return $this->sys; }   // Nextcloud 30
			public function getConfig() { return $this->cfg; }
		};
		OC::$server = $this->server;
		$p = ['adapter' => OC\DB\AdapterMySQL::class, 'charset' => 'utf8mb4', 'driver' => 'pdo_mysql', 'wrapperClass' => FailingConnection::class, 'tablePrefix' => 'oc_',
			'user' => 'root', 'password' => '', 'dbname' => $this->name, 'unix_socket' => (string)getenv('RB_TEST_DB_SOCKET'), 'driverOptions' => [PDO::MYSQL_ATTR_FOUND_ROWS => true]];
		$p['primary'] = $p['replica'][] = array_diff_key($p, ['wrapperClass' => 1, 'adapter' => 1]);
		if ($fresh) {
			$pdo = new PDO('mysql:unix_socket=' . getenv('RB_TEST_DB_SOCKET'), 'root', '');
			$pdo->exec('create database if not exists `' . $this->name . '` character set utf8mb4 collate utf8mb4_bin');
		}
		$this->conn = Doctrine\DBAL\DriverManager::getConnection($p, new Doctrine\DBAL\Configuration());
		$this->conn->executeStatement('set session transaction isolation level read committed');   // as Nextcloud sets it
		$this->db = new OC\DB\ConnectionAdapter($this->conn);
		if ($fresh) {
			foreach ($this->conn->executeQuery('show tables')->fetchFirstColumn() as $t) {
				$this->conn->executeStatement('drop table `' . $t . '`');
			}
			$this->conn->executeStatement('create table oc_preferences (userid varchar(64) not null, appid varchar(32) not null, configkey varchar(64) not null, configvalue longtext, primary key (userid, appid, configkey))');
			$this->migrate();
		}
	}

	/** Run the migrations of $lib (all of them, or up to $last). */
	public function migrate(string $lib = RB_LIB, string $last = '~'): void {
		foreach (glob($lib . '/Migration/*.php') as $f) {
			$c = 'OCA\\RegiBase\\Migration\\' . basename($f, '.php');
			if (strcmp(basename($f, '.php'), $last) > 0) {
				continue;
			}
			if (!class_exists($c)) {
				require_once $f;
			}
			$m = build($c, ['db' => $this->db, 'config' => $this->server->get(OCP\IConfig::class)]);
			$s = new OC\DB\SchemaWrapper($this->conn);
			$out = stub(OCP\Migration\IOutput::class);
			$m->preSchemaChange($out, fn () => $s, []);
			if ($m->changeSchema($out, fn () => $s, [])) {
				$this->conn->migrateToSchema($s->getWrappedSchema());
			}
			$m->postSchemaChange($out, fn () => $s, []);
		}
	}

	public function outside(string $t): ?object {
		$w = $this;
		$l = static fn () => stub(OCP\IL10N::class, ['t' => static fn ($s, $p = []) => vsprintf($s, (array)$p), 'getLanguageCode' => static fn () => 'en']);
		return match ($t) {
			OCP\ISession::class => stub($t, ['get' => static fn ($k) => $w->sess[$w->uid . $w->browser][$k] ?? null,
				'set' => static function ($k, $v) use ($w) { $w->sess[$w->uid . $w->browser][$k] = $v; },
				'exists' => static fn ($k) => isset($w->sess[$w->uid . $w->browser][$k]),
				'remove' => static function ($k) use ($w) { unset($w->sess[$w->uid . $w->browser][$k]); }]),
			OCP\IUserSession::class => stub($t, ['getUser' => static fn () => user($w->uid)]),
			OCP\IRequest::class => stub($t, ['getHeader' => static fn ($h) => $h === 'X-RegiBase-Session' ? $w->browser : '',
				'getParam' => static fn ($k, $d = null) => $w->params[$k] ?? $d, 'getParams' => static fn () => $w->params]),
			OCP\IL10N::class => $l(),
			OCP\L10N\IFactory::class => stub($t, ['get' => $l]),
			OCP\IUserManager::class => stub($t, ['get' => static fn ($u) => user((string)$u), 'userExists' => static fn () => true, 'checkPassword' => static fn ($u, $p) => user((string)$u)]),
			OCP\ITempManager::class => stub($t, ['getTemporaryFile' => static fn ($x = '') => tempnam(sys_get_temp_dir(), 'rbtest')]),
			OCP\IGroupManager::class => stub($t, ['getUserGroupIds' => static fn ($u) => $w->groups[$u->getUID()] ?? []]),
			OCP\Share\IManager::class => stub($t, ['shareApiEnabled' => static fn () => true, 'allowGroupSharing' => static fn () => true]),
			default => null,
		};
	}

	public function make(string $c): object {
		$args = [];
		foreach ((new ReflectionClass($c))->getConstructor()?->getParameters() ?? [] as $p) {
			$t = $p->getType();
			$n = $t instanceof ReflectionNamedType ? $t->getName() : '';
			$args[] = match (true) {
				$n === 'string' => $p->getName() === 'appName' ? 'regibase' : $this->uid,
				$n === S\ImageService::class => $this->files(),
				$p->getType()?->isBuiltin() && $p->isDefaultValueAvailable() => $p->getDefaultValue(),
				default => OC::$server->get($n),
			};
		}
		return $this->made[$c] = new $c(...$args);
	}

	/** The Files side: nothing on disk, or a FileTree (filetree.php) with the app's own ImageService on it. */
	public ?object $tree = null;
	public function files(): S\ImageService {
		if ($this->tree !== null) {
			return $this->made[S\ImageService::class] ??= new S\ImageService($this->tree->root(), OC::$server->get(OCP\IConfig::class));
		}
		return $this->made[S\ImageService::class] ??= new class extends S\ImageService {
			public function __construct() {}
			public function getBaseFolder(string $u): string { return 'RegiBase'; }
			public function setBaseFolder(string $u, string $f): string { return $f; }
			public function normalizePath(string $p): string { return trim($p, '/'); }
			public function ensureFolderExists(string $u, string $f): void {}
			public function folderExists(string $u, string $f): bool { return false; }
			public function heldIds(string $u, string $f): array { return []; }
			public function isInFolder(string $u, string $i, string $f): bool { return false; }
			public function moveInto(string $u, string $i, string $f): bool { return false; }
			public function copyInto(string $u, string $i, string $f): ?string { return null; }
			public function trashIfOwned(string $u, string $i, string $f): bool { return false; }
			public function holdIfOwned(string $u, string $i, string $f): bool { return false; }
			public function unholdIfHeld(string $u, string $i, string $f): bool { return false; }
			public function canRead(string $u, string $i): bool { return false; }
		};
	}

	/** A new request. '' as $browser: a script or another app, without the page's header. */
	public function req(?string $browser = null, array $params = [], ?string $uid = null): static {
		OC::$server = $this->server;
		$this->browser = $browser ?? $this->browser;
		$this->uid = $uid ?? $this->uid;
		$this->params = $params;
		$this->conf = [];
		$this->made = array_intersect_key($this->made, [OCP\IConfig::class => 1, OC\SystemConfig::class => 1, OCP\IDBConnection::class => 1]);
		return $this;
	}

	public function svc(): S\RegiBaseService { return OC::$server->get(S\RegiBaseService::class); }
	public function api(): OCA\RegiBase\Controller\ApiController { return OC::$server->get(OCA\RegiBase\Controller\ApiController::class); }
	public function get(string $class): object { return OC::$server->get($class); }

	/** @return array{0: int, 1: mixed} */
	public function call(string $verb, string $path, array $params = [], ?string $browser = null, ?string $uid = null): array {
		static $routes = null;
		$routes ??= (require dirname(RB_LIB) . '/appinfo/routes.php')['routes'];
		[$path, $qs] = explode('?', $path, 2) + [1 => ''];
		parse_str($qs, $query);
		foreach ($routes as $r) {
			if ($r['verb'] !== $verb || !str_starts_with($r['name'], 'api#')) {
				continue;
			}
			$re = '~^' . preg_replace('~\\\\\{(\w+)\\\\\}~', '(?<$1>[^/]+)', preg_quote($r['url'], '~')) . '$~';
			if (!preg_match($re, '/api/' . $path, $m)) {
				continue;
			}
			$url = array_filter($m, 'is_string', ARRAY_FILTER_USE_KEY);
			$this->req($browser, $params + $query + $url, $uid);
			$api = $this->api();
			$args = [];
			foreach ((new ReflectionMethod($api, substr($r['name'], 4)))->getParameters() as $p) {
				$v = $this->params[$p->getName()] ?? ($p->isDefaultValueAvailable() ? $p->getDefaultValue() : null);
				$args[] = $p->getType()?->getName() === 'int' ? (int)$v : rawurldecode((string)$v);
			}
			try {
				$res = $api->{substr($r['name'], 4)}(...$args);
			} catch (\Throwable $e) {
				return [500, ['error' => get_class($e) . ': ' . $e->getMessage()]];   // as Nextcloud answers it
			}
			return [$res->getStatus(), $res instanceof OCP\AppFramework\Http\JSONResponse ? json_decode(json_encode($res->getData()), true)
				: ($res instanceof OCP\AppFramework\Http\StreamResponse ? $this->stream($res) : $res->render())];
		}
		return [404, ['error' => 'no route: ' . $verb . ' ' . $path]];
	}

	/** What a streamed answer (the backup) would send. */
	private function stream(object $res): string {
		$f = (new ReflectionProperty(OCP\AppFramework\Http\StreamResponse::class, 'filePath'))->getValue($res);
		$s = is_resource($f) ? (string)stream_get_contents($f) : (string)file_get_contents($f);
		if (is_resource($f)) {
			$name = stream_get_meta_data($f)['uri'] ?? '';
			fclose($f);
			if (is_file($name)) {
				unlink($name);
			}
		}
		return 'base64,' . base64_encode($s);
	}

	public function q(string $sql, array $a = []): array { return $this->conn->executeQuery($sql, $a)->fetchAllAssociative(); }

	public function failAfter(int $n, string $table = ''): void {
		$this->conn->failIn = $n;
		$this->conn->failOn = $table;
	}

	/** Everything stored, unpacked, as one text: for "is it left anywhere". @return array<string,string> table => text */
	public function dump(): array {
		$out = [];
		foreach (['regibase_records', 'regibase_rec_vers', 'regibase_version_items', 'regibase_versions', 'regibase_history', 'regibase_collections', 'regibase_shares'] as $t) {
			$out[$t] = '';
			foreach ($this->q('select * from oc_' . $t) as $row) {
				if (isset($row['undo_data'])) {
					$row['undo_data'] = json_encode(S\HistoryService::unpack((string)$row['undo_data']), JSON_UNESCAPED_UNICODE);
				}
				$out[$t] .= stripslashes(stripslashes(implode("\n", array_map('strval', $row)))) . "\n";
			}
		}
		return $out;
	}

	/** The tables that hold $text. */
	public function where(string $text): string {
		return implode(', ', array_keys(array_filter($this->dump(), static fn ($s) => str_contains(mb_strtolower($s), mb_strtolower($text)))));
	}
}

/** Encryption as the page does it (AES-256-GCM, "rbenc1:<iv>:<data>"). */
function seal(string $key, string $plain): string {
	$iv = random_bytes(12);
	$ct = openssl_encrypt($plain, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag, '', 16);
	return 'rbenc1:' . base64_encode($iv) . ':' . base64_encode($ct . $tag);
}

function unseal(string $key, string $v): ?string {
	if (!str_starts_with($v, 'rbenc1:')) {
		return null;
	}
	[, $iv, $b] = explode(':', $v);
	$b = base64_decode($b);
	$p = openssl_decrypt(substr($b, 0, -16), 'aes-256-gcm', $key, OPENSSL_RAW_DATA, base64_decode($iv), substr($b, -16));
	return $p === false ? null : $p;
}

/** The key settings for a new master key. */
function keySettings(string $key): array {
	return ['enc_enabled' => true, 'enc_salt' => base64_encode(random_bytes(16)), 'enc_verifier' => seal($key, 'regibase-ok'), 'enc_kdf_iter' => 600000];
}

/** What a page does for a key change: every value through $tf, then all of it at once. @return array{0: int, 1: mixed} */
function rekey(DbWorld $w, callable $tf, array $settings, ?array $got = null, array $more = []): array {
	$got ??= $w->call('GET', 'secrets/owned')[1];
	$m = static fn (array $rows, string $id): array => array_map(static fn ($i) => [$id => $i[$id], 'data' => array_map($tf, $i['data'])], $rows);
	return $w->call('POST', 'secrets/rekey', $more + ['items' => $m($got['items'], 'id'), 'vers' => $m($got['vers'], 'ref'), 'hist' => $m($got['hist'], 'ref'),
		'settings' => $settings, 'stamp' => $got['stamp'] ?? null]);
}

/** The world on the test database; without one the test ends here, saying why. */
function dbWorld(bool $fresh = true, string $name = ''): DbWorld {
	$why = !getenv('RB_TEST_DB_SOCKET') ? 'RB_TEST_DB_SOCKET is not set (the socket of a MariaDB kept for tests)'
		: (!extension_loaded('pdo_mysql') ? 'PHP has no pdo_mysql' : (!file_exists((string)getenv('RB_TEST_DB_SOCKET')) ? 'no such socket: ' . getenv('RB_TEST_DB_SOCKET') : ''));
	if ($why !== '') {
		echo "SKIPPED: this test needs a database. $why\n";
		exit(0);
	}
	return new DbWorld($fresh, $name);
}
