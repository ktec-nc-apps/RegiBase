<?php

declare(strict_types=1);

namespace OCA\RegiBase\Service;

/** The key of the secret values was changed after the page (or script) read it: nothing was written. */
class KeyChangedException extends \RuntimeException {
}
