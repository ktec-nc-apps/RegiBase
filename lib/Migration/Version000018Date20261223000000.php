<?php

declare(strict_types=1);

namespace OCA\RegiBase\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\DB\Types;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * Which key the secret values are under (KeyStore). One row per user (collection_id 0: how
 * often the master key was set, changed or removed since this table exists; writes to the
 * user's data take turns on this row) and one per collection with a key of its own.
 *
 * Only a new table: no existing table or row is touched, a missing row reads as "never
 * changed", and an older version of the app runs beside it without noticing. It is made only
 * where it is not there yet, so an update that stopped half way can simply be run again.
 */
class Version000018Date20261223000000 extends SimpleMigrationStep {
	public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
		/** @var ISchemaWrapper $schema */
		$schema = $schemaClosure();
		if ($schema->hasTable('regibase_keys')) {
			return null;
		}
		$t = $schema->createTable('regibase_keys');
		$t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true]);
		$t->addColumn('user_id', Types::STRING, ['notnull' => true, 'length' => 64]);
		$t->addColumn('collection_id', Types::BIGINT, ['notnull' => true, 'default' => 0]);
		$t->addColumn('key_id', Types::STRING, ['notnull' => false, 'length' => 64]);
		$t->addColumn('gen', Types::BIGINT, ['notnull' => true, 'default' => 0]);
		$t->setPrimaryKey(['id']);
		$t->addUniqueIndex(['user_id', 'collection_id'], 'rb_keys_uniq');
		return $schema;
	}
}
