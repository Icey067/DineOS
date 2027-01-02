import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, type Deps } from '../../scripts/backup-verify';

const NOW = new Date('2026-12-31T12:00:00.000Z');
const TOKEN = 'sbp_fake_secret_token_123';
const CUSTOMER = 'canary-customer@example.invalid';
const HASH = 'a'.repeat(64);
const apiEnv = { SUPABASE_BACKUPS_READ_TOKEN: TOKEN, SUPABASE_BACKUPS_PROJECT_REF: 'abcdefghijklmnopqrst' };
const restoreEnv = { PATH: '/bin', BACKUP_RESTORE_ALLOW_LOAD: 'true', BACKUP_RESTORE_DB_PORT: '55555' };
const restoreArgs = ['restore', '--roles', 'roles.sql', '--schema', 'schema.sql', '--data', 'data.sql'];

const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const backup = (status: string, inserted_at: string) => ({ id: 1, status, inserted_at, is_physical_backup: true });
const body = (backups: unknown[], pitr?: number) => ({
  region: 'ap-south-1',
  walg_enabled: true,
  pitr_enabled: pitr !== undefined,
  backups,
  physical_backup_data: pitr === undefined ? {} : { latest_physical_backup_date_unix: pitr },
});
const unix = (hours: number) => Math.floor(Date.parse(hoursAgo(hours)) / 1000);
const ok = (stdout: unknown) => ({ code: 0, stdout: JSON.stringify(stdout), stderr: '' });
const psqlError = (stderr: string, code = 3) => ({ code, stdout: '', stderr });
const isLoad = (args: string[]) => args.includes('--single-transaction');

const GOOD_STRUCTURE = { tables: 6, rls: 6, functions: 5 };
const GOOD_ROWS = {
  restaurants: 1,
  orphan_orders_restaurant: 0,
  orphan_order_items_order: 0,
  orphan_order_items_restaurant: 0,
  orphan_payments_order: 0,
  orphan_payments_restaurant: 0,
};

/** Answers the tool's psql calls in order of purpose: target probe, load, structure, rows. */
function fakePsql(over: { target?: unknown; load?: unknown; structure?: unknown; rows?: unknown } = {}) {
  return vi.fn<Deps['runProcess']>(async (_command, args) => {
    const sql = args.at(-1) ?? '';
    const pick = (value: unknown, fallback: unknown) => {
      const chosen = value ?? fallback;
      return (chosen as { stderr?: string }).stderr === undefined ? ok(chosen) : (chosen as ReturnType<typeof ok>);
    };
    if (isLoad(args)) return pick(over.load, { code: 0, stdout: '', stderr: '' });
    if (sql.includes('auth.users')) return pick(over.target, { tables: 0, users: 0 });
    if (sql.includes('relrowsecurity')) return pick(over.structure, GOOD_STRUCTURE);
    return pick(over.rows, GOOD_ROWS);
  });
}

async function run(argv: string[], env: Record<string, string | undefined>, over: Partial<Deps> = {}) {
  const output: string[] = [];
  const reports: string[] = [];
  const runProcess = (over.runProcess ?? fakePsql()) as ReturnType<typeof fakePsql>;
  const exit = await main(argv, env, {
    fetch: vi.fn(async () => Response.json(body([]))) as unknown as typeof fetch,
    now: () => NOW,
    hashFile: async () => HASH,
    appendReport: async (line) => void reports.push(line),
    print: (line) => void output.push(line),
    ...over,
    runProcess,
  });
  return {
    exit,
    output: output.join('\n'),
    raw: reports.join(''),
    report: reports.length ? JSON.parse(reports[0]) : undefined,
    loads: runProcess.mock.calls.filter(([, args]) => isLoad(args)),
    runProcess,
  };
}
const availability = (response: () => Response | Promise<Response>, env = {}) =>
  run(['availability'], { ...apiEnv, ...env }, { fetch: vi.fn(async () => response()) as unknown as typeof fetch });

describe('availability', () => {
  it('passes for a recent completed backup and asks only the documented endpoint', async () => {
    const fetchMock = vi.fn(async () => Response.json(body([backup('FAILED', hoursAgo(30)), backup('COMPLETED', hoursAgo(5))])));
    const result = await run(['availability'], apiEnv, { fetch: fetchMock as unknown as typeof fetch });
    expect(result.exit).toBe(0);
    expect(result.report).toMatchObject({ outcome: 'passed', errorCode: null });
    expect(result.report.checks).toContainEqual({ name: 'backup_age_hours', passed: true, value: 5 });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://api.supabase.com/v1/projects/abcdefghijklmnopqrst/database/backups',
      expect.objectContaining({ headers: { Authorization: `Bearer ${TOKEN}` }, redirect: 'error' })
    );
  });

  it('passes for a recent PITR point, even with an older failed daily backup', async () => {
    const result = await availability(() => Response.json(body([backup('FAILED', hoursAgo(200))], unix(1))));
    expect(result.exit).toBe(0);
  });

  it('ignores a PITR point when PITR is off', async () => {
    const response = { ...body([], unix(1)), pitr_enabled: false };
    expect((await availability(() => Response.json(response))).report.errorCode).toBe('NO_BACKUP');
  });

  it('honours the configured maximum age, 26 hours by default', async () => {
    const response = () => Response.json(body([backup('COMPLETED', hoursAgo(27))]));
    expect((await availability(response)).report.errorCode).toBe('BACKUP_TOO_OLD');
    expect((await availability(response, { BACKUP_MAX_AGE_HOURS: '' })).exit).toBe(1);
    expect((await availability(response, { BACKUP_MAX_AGE_HOURS: '28' })).exit).toBe(0);
  });

  it('reads a date without a timezone as UTC', async () => {
    const result = await availability(() => Response.json(body([backup('COMPLETED', '2026-12-31T10:00:00')])));
    expect(result.report.checks).toContainEqual({ name: 'backup_age_hours', passed: true, value: 2 });
  });

  it.each([
    ['none found', body([]), 'NO_BACKUP'],
    ['only a pending backup', body([backup('PENDING', hoursAgo(1))]), 'NO_BACKUP'],
    ['too old', body([backup('COMPLETED', hoursAgo(26.1))]), 'BACKUP_TOO_OLD'],
    ['PITR point too old', body([], unix(48)), 'BACKUP_TOO_OLD'],
    ['newest failed', body([backup('COMPLETED', hoursAgo(20)), backup('FAILED', hoursAgo(1))]), 'NEWEST_BACKUP_FAILED'],
    ['only failed', body([backup('FAILED', hoursAgo(1))]), 'NEWEST_BACKUP_FAILED'],
    ['future date', body([backup('COMPLETED', hoursAgo(-2))]), 'FUTURE_BACKUP_DATE'],
    ['future PITR point', body([], unix(-2)), 'FUTURE_BACKUP_DATE'],
    ['invalid date', body([backup('COMPLETED', 'yesterday')]), 'INVALID_BACKUP_DATE'],
    ['unknown status', body([backup('EXPLODED', hoursAgo(1))]), 'API_UNEXPECTED_RESPONSE'],
    ['wrong shape', { message: CUSTOMER }, 'API_UNEXPECTED_RESPONSE'],
  ])('fails for %s', async (_name, response, code) => {
    const result = await availability(() => Response.json(response));
    expect(result.exit).toBe(1);
    expect(result.report).toMatchObject({ command: 'availability', outcome: 'failed', errorCode: code });
    expect(result.output).toContain(code);
  });

  it.each([
    [401, 'API_UNAUTHORIZED'],
    [403, 'API_FORBIDDEN'],
    [429, 'API_RATE_LIMITED'],
    [500, 'API_SERVER_ERROR'],
    [503, 'API_SERVER_ERROR'],
    [404, 'API_UNEXPECTED_RESPONSE'],
  ])('fails for HTTP %i', async (status, code) => {
    const result = await availability(() => new Response(`raw body ${CUSTOMER}`, { status }));
    expect([result.exit, result.report.errorCode]).toEqual([1, code]);
  });

  it.each([
    ['timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError')), 'API_TIMEOUT'],
    ['network error', () => Promise.reject(new TypeError(`failed ${TOKEN}`)), 'API_UNREACHABLE'],
    ['non-JSON answer', () => new Response('<html>'), 'API_UNEXPECTED_RESPONSE'],
  ])('fails for a %s', async (_name, response, code) => {
    const result = await availability(response);
    expect([result.exit, result.report.errorCode]).toEqual([1, code]);
  });

  it.each([
    [{ SUPABASE_BACKUPS_READ_TOKEN: '' }, 'MISSING_TOKEN'],
    [{ SUPABASE_BACKUPS_PROJECT_REF: '../other' }, 'INVALID_PROJECT_REF'],
    [{ BACKUP_MAX_AGE_HOURS: 'abc' }, 'INVALID_MAX_AGE'],
    [{ BACKUP_MAX_AGE_HOURS: '-1' }, 'INVALID_MAX_AGE'],
  ])('exits 2 without a request for %o', async (env, code) => {
    const fetchMock = vi.fn();
    const result = await run(['availability'], { ...apiEnv, ...env }, { fetch: fetchMock as unknown as typeof fetch });
    expect([result.exit, result.report.errorCode]).toEqual([2, code]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('restore', () => {
  it('loads into 127.0.0.1 in one restricted transaction and records the checksums', async () => {
    const env = { ...restoreEnv, PGHOST: 'db.evil.invalid', PGSERVICE: 'prod', PGOPTIONS: 'x', SUPABASE_BACKUPS_READ_TOKEN: TOKEN };
    const result = await run([...restoreArgs, '--data-sha256', HASH.toUpperCase()], env);
    expect(result.exit).toBe(0);
    expect(result.report.sha256).toEqual({ roles: HASH, schema: HASH, data: HASH });
    expect(result.report.checks).toContainEqual({ name: 'data_checksum', passed: true });
    expect(result.loads).toHaveLength(1);
    for (const [command, args, childEnv] of result.runProcess.mock.calls) {
      expect(command).toBe('psql');
      expect(args.slice(args.indexOf('-h'), args.indexOf('-h') + 4)).toEqual(['-h', '127.0.0.1', '-p', '55555']);
      expect(childEnv).toEqual({ PATH: '/bin', PGPASSWORD: 'postgres', PGCONNECT_TIMEOUT: '5' });
    }
    const load = result.loads[0][1];
    const restrict = load.findIndex((arg) => /^\\restrict [0-9a-f]{32}$/.test(arg));
    expect(restrict).toBeGreaterThan(-1);
    expect(restrict).toBeLessThan(load.indexOf('-f'));
  });

  it.each([
    ['no opt-in', { BACKUP_RESTORE_ALLOW_LOAD: undefined }, 'RESTORE_NOT_ALLOWED'],
    ['opt-in other than "true"', { BACKUP_RESTORE_ALLOW_LOAD: '1' }, 'RESTORE_NOT_ALLOWED'],
    ['no port', { BACKUP_RESTORE_DB_PORT: '' }, 'INVALID_PORT'],
    ['port 0', { BACKUP_RESTORE_DB_PORT: '0' }, 'INVALID_PORT'],
    ['port out of range', { BACKUP_RESTORE_DB_PORT: '65536' }, 'INVALID_PORT'],
    ['a host in the port', { BACKUP_RESTORE_DB_PORT: '5432 host=db.evil.invalid' }, 'INVALID_PORT'],
  ])('refuses %s before starting psql', async (_name, env, code) => {
    const result = await run(restoreArgs, { ...restoreEnv, ...env });
    expect([result.exit, result.report.errorCode]).toEqual([2, code]);
    expect(result.runProcess).not.toHaveBeenCalled();
  });

  it.each([
    ['public tables', { target: { tables: 1, users: 0 } }, 2, 'TARGET_NOT_EMPTY'],
    ['auth users', { target: { tables: 0, users: 1 } }, 2, 'TARGET_NOT_EMPTY'],
    ['an unreachable database', { target: psqlError('connection refused', 2) }, 1, 'TARGET_CHECK_FAILED'],
    ['no auth.users table', { target: psqlError('ERROR:  42P01', 1) }, 1, 'TARGET_CHECK_FAILED'],
    ['an unreadable answer', { target: { code: 0, stdout: 'nonsense', stderr: '' } }, 1, 'TARGET_CHECK_FAILED'],
  ])('refuses a target with %s before any write', async (_name, over, exit, code) => {
    const result = await run(restoreArgs, restoreEnv, { runProcess: fakePsql(over) });
    expect([result.exit, result.report.errorCode]).toEqual([exit, code]);
    expect(result.loads).toHaveLength(0);
  });

  it('reports a checksum mismatch and loads nothing', async () => {
    const result = await run([...restoreArgs, '--schema-sha256', 'b'.repeat(64)], restoreEnv);
    expect([result.exit, result.report.errorCode]).toEqual([1, 'CHECKSUM_MISMATCH']);
    expect(result.report.checks).toEqual([{ name: 'schema_checksum', passed: false }]);
    expect(result.report.sha256.schema).toBe(HASH);
    expect(result.runProcess).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing dump argument', restoreArgs.slice(0, 5)],
    ['an invalid expected checksum', [...restoreArgs, '--data-sha256', 'abc']],
    ['an unknown option', [...restoreArgs, `--host=${CUSTOMER}`]],
  ])('exits 2 for %s', async (_name, argv) => {
    const result = await run(argv, restoreEnv);
    expect([result.exit, result.report.errorCode]).toEqual([2, 'INVALID_ARGUMENTS']);
  });

  it('exits 2 for an unreadable dump or a missing psql', async () => {
    const unreadable = await run(restoreArgs, restoreEnv, { hashFile: () => Promise.reject(new Error('ENOENT')) });
    expect([unreadable.exit, unreadable.report.errorCode]).toEqual([2, 'DUMP_UNREADABLE']);
    const missing = vi.fn(() => Promise.reject(Object.assign(new Error('spawn'), { code: 'ENOENT' })));
    const noPsql = await run(restoreArgs, restoreEnv, { runProcess: missing });
    expect([noPsql.exit, noPsql.report.errorCode]).toEqual([2, 'PSQL_NOT_FOUND']);
  });

  // The messages are real psql 16 output for a dump containing \connect or \!, and for psql 16.4.
  it.each([
    ['\\connect', psqlError('psql:data.sql:1: error: backslash commands are restricted; only \\unrestrict is allowed'), 1, 'DUMP_HAS_PSQL_COMMAND'],
    ['\\!', psqlError('psql:roles.sql:9: error: backslash commands are restricted; only \\unrestrict is allowed'), 1, 'DUMP_HAS_PSQL_COMMAND'],
    ['an old psql', psqlError('invalid command \\restrict', 1), 2, 'PSQL_TOO_OLD'],
  ])('fails closed for %s', async (_name, load, exit, code) => {
    const result = await run(restoreArgs, restoreEnv, { runProcess: fakePsql({ load }) });
    expect([result.exit, result.report.errorCode]).toEqual([exit, code]);
  });

  it('keeps only the SQLSTATE of a failed load', async () => {
    const load = psqlError(`psql:data.sql:5: ERROR:  23505\nDETAIL: Key (email)=(${CUSTOMER}) already exists.`);
    const result = await run(restoreArgs, restoreEnv, { runProcess: fakePsql({ load }) });
    expect(result.report).toMatchObject({ errorCode: 'RESTORE_FAILED', sqlstate: '23505' });
    expect(result.output).toContain('SQLSTATE 23505');
  });

  it.each<[string, Parameters<typeof fakePsql>[0], string]>([
    ['a missing table', { structure: { ...GOOD_STRUCTURE, tables: 5 } }, 'key_tables_exist'],
    ['RLS off on one table', { structure: { ...GOOD_STRUCTURE, rls: 5 } }, 'key_tables_have_rls'],
    ['a missing function', { structure: { ...GOOD_STRUCTURE, functions: 4 } }, 'key_functions_exist'],
    ['no restaurants', { rows: { ...GOOD_ROWS, restaurants: 0 } }, 'restaurants_not_empty'],
    ...Object.keys(GOOD_ROWS).slice(1).map((name): [string, { rows: object }, string] => [name, { rows: { ...GOOD_ROWS, [name]: 2 } }, name]),
  ])('fails after the restore for %s', async (_name, over, failed) => {
    const result = await run(restoreArgs, restoreEnv, { runProcess: fakePsql(over) });
    expect([result.exit, result.report.errorCode]).toEqual([1, 'RESTORE_INCOMPLETE']);
    expect(result.report.checks.filter((check: { passed: boolean }) => !check.passed)).toEqual([
      expect.objectContaining({ name: failed }),
    ]);
  });
});

describe('restore SQL on a real PostgreSQL engine', () => {
  let db: PGlite;
  const REST = '11111111-1111-4111-8111-111111111111';
  const ORDER = '22222222-2222-4222-8222-222222222222';
  const MISSING = '33333333-3333-4333-8333-333333333333';
  const tables = ['restaurants', 'restaurant_members', 'profiles', 'orders', 'order_items', 'payments'];
  const SCHEMA = `
    ${tables.map((table) => `CREATE TABLE public.${table} (id uuid, restaurant_id uuid, order_id uuid);
      ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`).join('\n')}
    ${['is_active_member', 'has_restaurant_role', 'rpc_place_customer_order', 'rpc_confirm_cash_payment', 'rpc_process_razorpay_webhook']
      .map((name) => `CREATE FUNCTION public.${name}() RETURNS int LANGUAGE sql AS 'SELECT 1';`).join('\n')}
    INSERT INTO public.restaurants VALUES ('${REST}');
    INSERT INTO public.orders VALUES ('${ORDER}', '${REST}');
    INSERT INTO public.order_items VALUES (gen_random_uuid(), '${REST}', '${ORDER}');
    INSERT INTO public.payments VALUES (gen_random_uuid(), '${REST}', '${ORDER}');`;

  beforeAll(async () => { db = new PGlite(); await db.waitReady; }, 30_000);
  afterAll(() => db.close());
  beforeEach(async () => {
    await db.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;
      DROP SCHEMA IF EXISTS auth CASCADE; CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid);`);
  });

  const restoreWith = (dump: string) =>
    run(restoreArgs, restoreEnv, {
      runProcess: vi.fn<Deps['runProcess']>(async (_command, args) => {
        if (isLoad(args)) {
          await db.exec(dump);
          return { code: 0, stdout: '', stderr: '' };
        }
        const { rows } = await db.query<{ json_build_object: unknown }>(args.at(-1)!);
        return ok(rows[0].json_build_object);
      }),
    });

  it('passes a complete dump', async () => {
    expect((await restoreWith(SCHEMA)).exit).toBe(0);
  });

  it('refuses a database that already has a public table or an auth user', async () => {
    await db.exec('CREATE TABLE public.anything (id int)');
    const withTable = await restoreWith(SCHEMA);
    expect([withTable.exit, withTable.loads.length]).toEqual([2, 0]);
    await db.exec('DROP TABLE public.anything; INSERT INTO auth.users VALUES (gen_random_uuid())');
    const withUser = await restoreWith(SCHEMA);
    expect([withUser.exit, withUser.loads.length]).toEqual([2, 0]);
  });

  it.each([
    ['orphan_orders_restaurant', `INSERT INTO public.orders VALUES (gen_random_uuid(), '${MISSING}')`],
    ['orphan_order_items_order', `INSERT INTO public.order_items VALUES (gen_random_uuid(), '${REST}', '${MISSING}')`],
    ['orphan_order_items_restaurant', `INSERT INTO public.order_items VALUES (gen_random_uuid(), '${MISSING}', '${ORDER}')`],
    ['orphan_payments_order', `INSERT INTO public.payments VALUES (gen_random_uuid(), '${REST}', '${MISSING}')`],
    ['orphan_payments_restaurant', `INSERT INTO public.payments VALUES (gen_random_uuid(), '${MISSING}', '${ORDER}')`],
    ['key_tables_have_rls', 'ALTER TABLE public.payments DISABLE ROW LEVEL SECURITY'],
    ['key_functions_exist', 'DROP FUNCTION public.is_active_member()'],
    ['key_tables_exist', 'DROP TABLE public.profiles'],
  ])('detects %s', async (name, damage) => {
    const result = await restoreWith(`${SCHEMA};${damage}`);
    expect(result.exit).toBe(1);
    expect(result.report.checks).toContainEqual(expect.objectContaining({ name, passed: false }));
  });
});

describe('reporting', () => {
  it('writes one JSON line with UTC start and finish times', async () => {
    const times = [new Date('2026-12-31T12:00:00Z'), new Date('2026-12-31T12:00:09Z')];
    const result = await run(restoreArgs, restoreEnv, { now: () => times.shift()! });
    expect(result.raw).toMatch(/^[^\n]+\n$/);
    expect(result.report).toMatchObject({
      startedAt: '2026-12-31T12:00:00.000Z',
      finishedAt: '2026-12-31T12:00:09.000Z',
      command: 'restore',
      outcome: 'passed',
    });
  });

  it('never passes when the report cannot be written', async () => {
    const appendReport = () => Promise.reject(new Error(`EACCES ${TOKEN}`));
    const passed = await run(restoreArgs, restoreEnv, { appendReport });
    expect(passed.exit).toBe(1);
    expect(passed.output).toContain('REPORT_NOT_WRITTEN');
    expect(passed.output).toContain('restore: failed');
    expect(passed.output).not.toContain(TOKEN);
    expect((await run(restoreArgs, {}, { appendReport })).exit).toBe(2);
  });

  it('never puts secrets or customer data in the output or report', async () => {
    const leak = `${TOKEN} postgresql://postgres:hunter2@db.evil.invalid/postgres ${CUSTOMER}`;
    const env = { ...apiEnv, ...restoreEnv, PGPASSWORD: 'hunter2' };
    const results = await Promise.all([
      run([leak], env),
      run(['availability', leak], env),
      run([...restoreArgs, leak], env),
      availability(() => Response.json(body([backup('COMPLETED', leak)]))),
      availability(() => Response.json({ leak })),
      availability(() => new Response(leak, { status: 500 })),
      availability(() => Promise.reject(new Error(leak))),
      run(restoreArgs, env, { hashFile: () => Promise.reject(new Error(leak)) }),
      run(restoreArgs, env, { runProcess: vi.fn(() => Promise.reject(new Error(leak))) }),
      run(restoreArgs, env, { runProcess: fakePsql({ target: psqlError(leak) }) }),
      run(restoreArgs, env, { runProcess: fakePsql({ target: { code: 0, stdout: leak, stderr: leak } }) }),
      run(restoreArgs, env, { runProcess: fakePsql({ load: psqlError(`ERROR:  22P02\nCONTEXT: ${leak}`) }) }),
      run(restoreArgs, env, { runProcess: fakePsql({ load: { code: 0, stdout: leak, stderr: leak } }) }),
      run(restoreArgs, env, { runProcess: fakePsql({ rows: psqlError(leak) }) }),
    ]);
    for (const { output, raw } of results) {
      expect(raw).not.toBe('');
      for (const secret of [TOKEN, 'hunter2', 'evil.invalid', CUSTOMER]) expect(output + raw).not.toContain(secret);
    }
  });
});

describe('command line', () => {
  it('does not run when imported', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.resetModules();
    await import('../../scripts/backup-verify');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('writes the real report file, and fails when it cannot', () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'backup-verify-'));
    const cli = () =>
      spawnSync(process.execPath, [path.resolve('node_modules/tsx/dist/cli.mjs'), path.resolve('scripts/backup-verify.ts'), 'availability'], {
        cwd, encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'test' },
      });
    try {
      expect(cli().status).toBe(2);
      const file = path.join(cwd, 'backup-reports/verifications.jsonl');
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ outcome: 'failed', errorCode: 'MISSING_TOKEN' });
      rmSync(path.join(cwd, 'backup-reports'), { recursive: true });
      writeFileSync(path.join(cwd, 'backup-reports'), 'a file blocks the folder');
      const blocked = cli();
      expect(blocked.stdout).toContain('REPORT_NOT_WRITTEN');
      expect(blocked.status).toBe(2);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
