<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

/** A move would lose secret values that have no field to go to. Nothing was moved. */
class SecretsLeftException extends \RuntimeException {
	public int $values = 0;

	public static function count(int $n): self {
		$e = new self('Secret values without a secret field to go to would be lost.');
		$e->values = $n;
		return $e;
	}
}
