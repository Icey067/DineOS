import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { expect, it } from 'vitest';
import { manager, owner, setupHandovers } from '../sql/handovers';
import { assertDisposablePinTestDatabaseUrl, assertPinTestResetAllowed } from './pin-test-database-guard';

// Use the CI PostgreSQL service, in a separate disposable database like alert assignment.
const url = process.env.PIN_TEST_DATABASE_URL;

it.skipIf(!url)('serializes competing acknowledgements and resolutions without losing either actor', async () => {
  const target = assertDisposablePinTestDatabaseUrl(url!);
  assertPinTestResetAllowed();
  const database = 'dineos_handover_' + randomUUID().replaceAll('-', '');
  const admin = new Client({ connectionString: target.connectionString });
  await admin.connect();
  const connection = new URL(target.connectionString);
  connection.pathname = '/' + database;
  const pool = new Pool({ connectionString: connection.href, statement_timeout: 10000 });
  try {
    await admin.query('CREATE DATABASE ' + database);
    await setupHandovers({ query: (sql, args) => pool.query(sql, args), exec: sql => pool.query(sql) });
    const { rows: [note] } = await pool.query(
      "SELECT rpc_write_handover($1,$2,'CREATE',NULL,'FLOOR','Check table') AS result",
      [owner.restaurant_id, owner.id]
    );
    const first = await pool.connect();
    try {
      for (const action of ['ACKNOWLEDGE', 'RESOLVE']) {
        const sql = 'SELECT rpc_write_handover($1,$2,$3,$4)';
        const args = (id: string) => [owner.restaurant_id, id, action, note.result.id];
        await first.query('BEGIN');
        await first.query(sql, args(action === 'ACKNOWLEDGE' ? manager.id : owner.id));
        const competing = pool.query(sql, args(action === 'ACKNOWLEDGE' ? owner.id : manager.id));
        const conflict = expect(competing).rejects.toThrow('RESTRO_ERR:409');
        await expect.poll(async () => {
          const result = await pool.query(`SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE 'SELECT rpc_write_handover%'`);
          return result.rowCount;
        }).toBe(1);
        await first.query('COMMIT');
        await conflict;
      }
      const { rows } = await first.query('SELECT acknowledged_by, resolved_by FROM staff_handover_notes');
      expect(rows).toEqual([{ acknowledged_by: manager.id, resolved_by: owner.id }]);
    } finally {
      await first.query('ROLLBACK');
      first.release();
    }
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + database);
    await admin.end();
  }
}, 30000);
