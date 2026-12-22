<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

/**
 * The reading stored beside a record: its title, in hiragana and lower case.
 *
 * It is stored in plain text and nobody encrypts it, so a secret field never goes into it.
 * It was made from the title as it was, and for a secret title the value stayed readable
 * there after the field itself was encrypted.
 */
final class Reading {
	public static function norm(string $title): string {
		$s = trim($title);
		if ($s === '') {
			return '';
		}
		if (function_exists('mb_convert_kana')) {
			$s = mb_convert_kana($s, 'c'); // katakana -> hiragana
		}
		return function_exists('mb_strtolower') ? mb_strtolower($s) : strtolower($s);
	}

	/** $data without its secret fields, and without anything encrypted. */
	public static function open(array $fieldsJson, array $data): array {
		foreach ($fieldsJson as $f) {
			if (!empty($f['secret'])) {
				unset($data[$f['key']]);
			}
		}
		return array_filter($data, static fn ($v) => !is_string($v) || !str_starts_with($v, 'rbenc1:'));
	}

	/** '' when nothing that may be shown names the record. */
	public static function of(array $fieldsJson, array $data): string {
		$data = self::open($fieldsJson, $data);
		$parts = [];
		foreach ($fieldsJson as $f) {
			$v = $data[$f['key']] ?? null;
			if (!empty($f['is_title']) && !empty($v) && is_scalar($v)) {
				$parts[] = (string)$v;
			}
		}
		if (!$parts) {
			foreach ($fieldsJson as $f) {
				$v = $data[$f['key']] ?? null;
				if (!empty($v) && is_scalar($v)) {
					$parts[] = (string)$v;
					break;
				}
			}
		}
		return self::norm(implode(' ', $parts));
	}
}
