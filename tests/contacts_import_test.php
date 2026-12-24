<?php
/** Birthdays of Nextcloud Contacts as they come in. */
require __DIR__ . '/boot.php';
use OCA\RegiBase\Service\ContactsImport;

foreach ([['1985-12-31', '1985-12-31', null], ['19851231', '1985-12-31', null], ['19851231T000000Z', '1985-12-31', null],
	['--12-31', null, 'BDAY: --12-31'], ['--1231', null, 'BDAY: --12-31'],
	// without a year, as iOS and macOS write it (X-APPLE-OMIT-YEAR=1604)
	['1604-12-31', null, 'BDAY: --12-31'], ['16041231', null, 'BDAY: --12-31']] as [$bday, $date, $memo]) {
	$r = ContactsImport::toRecord(['FN' => 'A', 'BDAY' => $bday]);
	check($bday, ($r['birthday'] ?? null) === $date && ($r['memo'] ?? null) === $memo, json_encode($r));
}
finish();
