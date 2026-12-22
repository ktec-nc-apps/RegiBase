<?php

declare(strict_types=1);

namespace OCA\RegiBase\Command;

use OCA\RegiBase\AppInfo\Application;
use OCA\RegiBase\Service\Kdf;
use OCA\RegiBase\Service\KeyChange;
use OCA\RegiBase\Service\KeyChangedException;
use OCA\RegiBase\Service\SecretSweep;
use Symfony\Component\Console\Input\InputArgument;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;
use Symfony\Component\Console\Question\Question;

/**
 * Manage a user's encryption master key from the CLI — the server-side mirror of
 * the app's Set / Change / Remove master-key actions. Secret fields are encrypted
 * client-side normally; these operations re-derive the key from a password given
 * on the command line (never stored) and re-write the affected records.
 *
 *   occ regibase:master status  --user=UID
 *   occ regibase:master set     --user=UID   (--new-password / REGIBASE_NEW_PASSWORD)
 *   occ regibase:master change  --user=UID   (--password + --new-password)
 *   occ regibase:master remove  --user=UID   (--password)   -> decrypt to plain text
 *   occ regibase:master check   --user=UID   [--password]   -> count what is not as it should be
 */
class MasterKey extends Base {
	private const PREFIX = 'rbenc1:';

	protected function configure(): void {
		$this->setName('regibase:master')
			->setDescription('Manage the encryption master key: status | set | change | remove | check')
			->addArgument('action', InputArgument::REQUIRED, 'status | set | change | remove | check')
			->addOption('user', 'u', InputOption::VALUE_REQUIRED, 'User id (required)')
			->addOption('password', null, InputOption::VALUE_REQUIRED, 'Current master key (or REGIBASE_PASSWORD env)')
			->addOption('new-password', null, InputOption::VALUE_REQUIRED, 'New master key (or REGIBASE_NEW_PASSWORD env)')
			->addOption('yes', 'y', InputOption::VALUE_NONE, 'Skip the confirmation prompt (for remove)');
	}

	protected function execute(InputInterface $input, OutputInterface $output): int {
		$uid = $input->getOption('user');
		if (!is_string($uid) || $uid === '') {
			$output->writeln('<error>--user is required.</error>');
			return 1;
		}
		$action = (string)$input->getArgument('action');
		$app = Application::APP_ID;
		$enabled = $this->config->getUserValue($uid, $app, 'enc_enabled', '0') === '1';
		$salt = $this->config->getUserValue($uid, $app, 'enc_salt', '');
		$verifier = $this->config->getUserValue($uid, $app, 'enc_verifier', '');
		$iter = Kdf::iterFor($this->config, $uid);

		switch ($action) {
			case 'status':
				$output->writeln('Encryption: ' . ($enabled ? '<info>enabled</info>' : '<comment>disabled</comment>'));
				$output->writeln('Salt set:    ' . ($salt !== '' ? 'yes' : 'no'));
				$output->writeln('Verifier:    ' . ($verifier !== '' ? 'yes' : 'no'));
				$output->writeln('KDF rounds:  ' . ($enabled ? number_format($iter) : '-'));
				return 0;

			case 'set':
				if ($enabled) {
					$output->writeln('<error>Encryption is already enabled. Use "change" to re-key, or "remove" first.</error>');
					return 1;
				}
				$new = $this->askPassword($input, $output, 'new-password', 'REGIBASE_NEW_PASSWORD', 'New master key');
				if (mb_strlen($new) < Kdf::MIN_KEY_LENGTH) {
					$output->writeln('<error>Master key must be at least ' . Kdf::MIN_KEY_LENGTH . ' characters.</error>');
					return 1;
				}
				$newSalt = base64_encode(random_bytes(16));
				$newKey = Kdf::derive($new, $newSalt, Kdf::CURRENT);
				$res = $this->rekey($uid, fn (string $v): string => $this->isEnc($v) ? $v : $this->enc($newKey, $v), null, null,
					['enc_enabled' => true, 'enc_salt' => $newSalt, 'enc_verifier' => $this->enc($newKey, 'regibase-ok'), 'enc_kdf_iter' => Kdf::CURRENT]);
				if ($res['failedIn'] !== []) {
					$output->writeln(sprintf('<error>%d value(s) failed to decrypt — encryption NOT enabled, nothing was written.</error> Records: %s', count($res['failedIn']), implode(', ', $res['failedIn'])));
					return 1;
				}
				$output->writeln(sprintf('<info>Encryption enabled.</info> Encrypted %d value(s) in %d record(s).', $res['values'], $res['records']));
				return 0;

			case 'change':
				if (!$enabled || $salt === '' || $verifier === '') {
					$output->writeln('<error>Encryption is not set up. Use "set".</error>');
					return 1;
				}
				$cur = $this->askPassword($input, $output, 'password', 'REGIBASE_PASSWORD', 'Current master key');
				$oldKey = Kdf::derive($cur, $salt, $iter);
				// a verifier that is not encrypted opens with any key (review K14)
				if (!$this->isEnc($verifier) || $this->dec($oldKey, $verifier) !== 'regibase-ok') {
					$output->writeln('<error>Wrong current master key.</error>');
					return 1;
				}
				$new = $this->askPassword($input, $output, 'new-password', 'REGIBASE_NEW_PASSWORD', 'New master key');
				if (mb_strlen($new) < Kdf::MIN_KEY_LENGTH) {
					$output->writeln('<error>Master key must be at least ' . Kdf::MIN_KEY_LENGTH . ' characters.</error>');
					return 1;
				}
				$newSalt = base64_encode(random_bytes(16));
				$newKey = Kdf::derive($new, $newSalt, Kdf::CURRENT);
				$res = $this->rekey($uid, function (string $v) use ($oldKey, $newKey): ?string {
					$p = $this->dec($oldKey, $v);   // plain text left over is encrypted too
					return $p === null ? null : $this->enc($newKey, $p);
				}, fn (string $v): ?string => $this->dec($oldKey, $v), fn (string $raw): string => $this->enc($newKey, $raw),
					['enc_salt' => $newSalt, 'enc_verifier' => $this->enc($newKey, 'regibase-ok'), 'enc_kdf_iter' => Kdf::CURRENT]);
				if ($res['failedIn'] !== []) {
					// Nothing has been written: every value is still under the current key.
					$output->writeln(sprintf('<error>%d value(s) failed to decrypt — master key NOT changed, nothing was written.</error> Records: %s', count($res['failedIn']), implode(', ', $res['failedIn'])));
					return 1;
				}
				$output->writeln(sprintf('<info>Master key changed.</info> Re-encrypted %d value(s) in %d record(s).', $res['values'], $res['records']));
				return 0;

			case 'remove':
				if (!$enabled || $salt === '' || $verifier === '') {
					$output->writeln('<error>Encryption is not set up.</error>');
					return 1;
				}
				$cur = $this->askPassword($input, $output, 'password', 'REGIBASE_PASSWORD', 'Current master key');
				$oldKey = Kdf::derive($cur, $salt, $iter);
				// a verifier that is not encrypted opens with any key (review K14)
				if (!$this->isEnc($verifier) || $this->dec($oldKey, $verifier) !== 'regibase-ok') {
					$output->writeln('<error>Wrong current master key.</error>');
					return 1;
				}
				if (!$input->getOption('yes')) {
					$q = new Question('This decrypts every secret field to PLAIN TEXT and turns encryption off. Continue? [y/N] ', 'n');
					$ans = strtolower((string)$this->getHelper('question')->ask($input, $output, $q));
					if ($ans !== 'y' && $ans !== 'yes') {
						$output->writeln('Aborted.');
						return 0;
					}
				}
				$res = $this->rekey($uid, fn (string $v): ?string => $this->dec($oldKey, $v), fn (string $v): ?string => $this->dec($oldKey, $v), null, ['clear' => true]);
				if ($res['failedIn'] !== []) {
					$output->writeln(sprintf('<error>%d value(s) failed to decrypt — encryption NOT removed, nothing was written.</error> Records: %s', count($res['failedIn']), implode(', ', $res['failedIn'])));
					return 1;
				}
				$output->writeln(sprintf('<info>Master key removed.</info> Decrypted %d value(s) in %d record(s); secret fields are now plain text.', $res['values'], $res['records']));
				return 0;

			case 'check':
				return $this->check($input, $output, $uid, $enabled, $salt, $verifier, $iter);

			default:
				$output->writeln('<error>Unknown action. Use: status | set | change | remove | check.</error>');
				return 1;
		}
	}

	/**
	 * Every secret value the user has, wherever it is kept, put through $value and written with
	 * the key settings in one go; one record value that does not come through, and nothing is
	 * (review P1/K4). A collection's own key is wrapped again with $wrap, its values staying as
	 * they are; without $wrap it is taken away and its values are opened.
	 *
	 * @param callable(string): ?string $value a value under the master key -> its new one, null: does not open
	 * @param ?callable(string): ?string $open opens a value under the current master key
	 * @return array{records: int, values: int, failedIn: list<string>}
	 */
	private function rekey(string $uid, callable $value, ?callable $open, ?callable $wrap, array $settings): array {
		$change = \OCP\Server::get(KeyChange::class);
		$owned = $change->read($uid);
		$failedIn = [];
		$wraps = [];
		$dek = [];
		foreach ($owned['wraps'] as $ref => $w) {
			$ref = (string)$ref;
			$raw = $open !== null ? $open($w) : null;
			$k = $raw === null ? false : base64_decode($raw, true);
			if ($k === false || strlen($k) !== 32) {
				if (!str_starts_with($ref, 'h')) {   // the key of a deleted collection: it was lost before
					$failedIn[] = 'collection #' . $ref . ' (its key)';
				}
				continue;
			}
			$dek[$ref] = $k;
			$wraps[$ref] = $wrap !== null ? $wrap($raw) : null;
		}
		$seen = [];   // the same value of the same record keeps the same ciphertext wherever it is
		$n = 0;
		$out = ['items' => [], 'vers' => [], 'hist' => []];
		foreach ($out as $kind => $_) {
			foreach ($owned[$kind] as $it) {
				$ref = (string)$it['collection'];
				$data = [];
				foreach ($it['data'] as $k => $v) {
					$id = json_encode([$ref, $it['rec'] ?: ($it['ref'] ?? 0), (string)$k, $v]);
					if (!array_key_exists($id, $seen)) {
						$seen[$id] = isset($owned['wraps'][$ref]) ? $this->underOwnKey($v, $dek[$ref] ?? null, $open, $wrap !== null) : $value($v);
					}
					$new = $seen[$id];
					if ($new === null) {
						// in a version or the undo history it was unreadable before: it stays as it is
						if ($kind === 'items' && isset($dek[$ref]) === isset($owned['wraps'][$ref])) {
							$failedIn[] = '#' . $it['id'] . ' (' . $k . ')';
						}
					} elseif ($new !== $v) {
						$data[$k] = $new;
						$n++;
					}
				}
				if ($data !== []) {
					$out[$kind][] = [$kind === 'items' ? 'id' : 'ref' => $it[$kind === 'items' ? 'id' : 'ref'], 'data' => $data];
				}
			}
		}
		if ($failedIn !== []) {
			return ['records' => 0, 'values' => 0, 'failedIn' => $failedIn];
		}
		try {
			$r = $change->write($uid, $out + ['wraps' => $wraps, 'settings' => $settings, 'stamp' => $owned['stamp']]);
		} catch (KeyChangedException $e) {
			throw new \RuntimeException('Something was saved while the values were worked out. Nothing was written; run it again.');
		}
		return ['records' => $r, 'values' => $n, 'failedIn' => []];
	}

	/**
	 * A value of a collection with a key of its own. In its versions and undo history it can
	 * still be under the master key, from before the collection got its key (review, second look).
	 */
	private function underOwnKey(string $v, ?string $dek, ?callable $open, bool $stays): ?string {
		if ($dek === null) {
			return null;
		}
		$plain = $this->dec($dek, $v);
		if ($plain !== null && $this->isEnc($v)) {
			return $stays ? $v : $plain;
		}
		$plain ??= $open !== null ? $open($v) : null;
		return $plain === null || !$stays ? $plain : $this->enc($dek, $plain);
	}

	/** Count what is not as it should be. Nothing is changed and no value is shown. */
	private function check(InputInterface $input, OutputInterface $output, string $uid, bool $enabled, string $salt, string $verifier, int $iter): int {
		$opens = null;
		$pw = (string)($input->getOption('password') ?? '');
		$pw = $pw !== '' ? $pw : (string)getenv('REGIBASE_PASSWORD');
		$sweep = \OCP\Server::get(SecretSweep::class);
		if ($pw !== '' && $enabled) {
			$key = Kdf::derive($pw, $salt, $iter);
			if (!$this->isEnc($verifier) || $this->dec($key, $verifier) !== 'regibase-ok') {
				$output->writeln('<error>Wrong current master key.</error>');
				return 1;
			}
			$wraps = $sweep->owned($uid)['wraps'];
			$opens = function (string $v, $cid) use ($key, $wraps): bool {
				$raw = isset($wraps[$cid]) ? $this->dec($key, $wraps[$cid]) : null;
				$k = isset($wraps[$cid]) ? base64_decode((string)$raw, true) : $key;
				return is_string($k) && strlen($k) === 32 && $this->dec($k, $v) !== null;
			};
		} elseif (!$enabled) {
			$opens = static fn (): bool => false;   // no key at all: nothing encrypted can be opened
		}
		$bad = 0;
		$output->writeln('Secret values of ' . $uid . ' (counts only; nothing is changed):');
		foreach ($sweep->inspect($uid, $enabled, $opens) as $where => $c) {
			$output->writeln(sprintf('  %-22s plain text: %d   not opened by the key: %s   secret in the reading: %d', $where, $c['plain'], $opens === null ? '?' : $c['unopened'], $c['reading']));
			$bad += $c['plain'] + $c['unopened'] + $c['reading'];
		}
		$output->writeln('Rows whose record or collection is gone (all users):');
		foreach ($sweep->orphans() as $where => $n) {
			$output->writeln(sprintf('  %-22s %d', $where, $n));
		}
		if ($opens === null) {
			$output->writeln('<comment>Give --password (or REGIBASE_PASSWORD) to count the values the key does not open.</comment>');
		}
		$output->writeln($bad === 0 ? '<info>Nothing found.</info>' : '<comment>' . $bad . ' found.</comment>');
		return 0;
	}

	private function askPassword(InputInterface $input, OutputInterface $output, string $opt, string $env, string $label): string {
		$v = $input->getOption($opt);
		if (is_string($v) && $v !== '') {
			$this->warnPasswordOption($output, $opt);
			return $v;
		}
		$e = getenv($env);
		if (is_string($e) && $e !== '') {
			return $e;
		}
		$q = new Question($label . ': ');
		$q->setHidden(true)->setHiddenFallback(false);
		$a = $this->getHelper('question')->ask($input, $output, $q);
		if (!is_string($a) || $a === '') {
			throw new \RuntimeException('No ' . $label . ' provided');
		}
		return $a;
	}

	private function enc(string $key, string $plain): string {
		$iv = random_bytes(12);
		$tag = '';
		$ct = openssl_encrypt($plain, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag, '', 16);
		return self::PREFIX . base64_encode($iv) . ':' . base64_encode($ct . $tag);
	}

	private function dec(string $key, string $val): ?string {
		if (strpos($val, self::PREFIX) !== 0) {
			return $val;
		}
		$parts = explode(':', substr($val, strlen(self::PREFIX)));
		if (count($parts) < 2) {
			return null;
		}
		$iv = base64_decode($parts[0], true);
		$blob = base64_decode($parts[1], true);
		if ($iv === false || $blob === false || strlen($blob) < 16) {
			return null;
		}
		$tag = substr($blob, -16);
		$c = substr($blob, 0, -16);
		$p = openssl_decrypt($c, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag);
		return $p === false ? null : $p;
	}

	private function isEnc(string $v): bool {
		return strpos($v, self::PREFIX) === 0;
	}
}
