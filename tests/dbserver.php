<?php
/**
 * RegiBase on the test database (dbworld.php) as a server for the page tests (page.mjs): one
 * request per line in JSON on standard input, one answer per line on standard output.
 *   {"verb","path","params","browser","uid"}      a request -> {"status","body"}
 *   {"fail": n, "table": "..."}                   the n-th write to that table fails
 *   {"sql": "...", "args": [...]}                 rows; undo_data comes unpacked
 */
declare(strict_types=1);
require __DIR__ . '/dbworld.php';

$w = dbWorld(in_array('--fresh', $argv, true));
if (in_array('--files', $argv, true)) {   // the users' Files, for attachments (filetree.php)
	require __DIR__ . '/filetree.php';
	$w->tree = new FileTree();
}
echo "ready\n";
while (($line = fgets(STDIN)) !== false) {
	$q = json_decode($line, true);
	try {
		if (isset($q['sql'])) {
			$rows = $w->q($q['sql'], $q['args'] ?? []);
			foreach ($rows as &$r) {
				if (isset($r['undo_data'])) {
					$r['undo_data'] = OCA\RegiBase\Service\HistoryService::unpack((string)$r['undo_data']);
				}
			}
			unset($r);
			$out = ['rows' => $rows];
		} elseif (isset($q['fail'])) {
			$w->failAfter((int)$q['fail'], (string)($q['table'] ?? ''));
			$out = ['ok' => true];
		} else {
			[$st, $body] = $w->call($q['verb'], $q['path'], $q['params'] ?? [], $q['browser'] ?? '', $q['uid'] ?? 'alice');
			$out = ['status' => $st, 'body' => $body];
		}
	} catch (\Throwable $e) {
		$out = ['status' => 500, 'body' => ['error' => get_class($e) . ': ' . $e->getMessage()]];
	}
	echo json_encode($out, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE), "\n";
}
