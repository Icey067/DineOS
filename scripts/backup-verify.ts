import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';

export const REPORT_FILE = 'backup-reports/verifications.jsonl';
const DEFAULT_MAX_AGE_HOURS = 26;
const REQUEST_TIMEOUT_MS = 15_000;
const CLOCK_SKEW_MS = 5 * 60_000;
const DUMPS = ['roles', 'schema', 'data'] as const;

const KEY_TABLES = ['restaurants', 'restaurant_members', 'profiles', 'orders', 'order_items', 'payments'];
const KEY_FUNCTIONS = [
  'is_active_member',
  'has_restaurant_role',
  'rpc_place_customer_order',
  'rpc_confirm_cash_payment',
  'rpc_process_razorpay_webhook',
];

/** Exit 2: the run was set up wrongly or the target was refused. */
const CONFIG_ERRORS = {
  INVALID_ARGUMENTS: 'Usage: backup:verify -- availability | restore --roles F --schema F --data F [--roles-sha256 H] [--schema-sha256 H] [--data-sha256 H]',
  MISSING_TOKEN: 'SUPABASE_BACKUPS_READ_TOKEN is not set.',
  INVALID_PROJECT_REF: 'SUPABASE_BACKUPS_PROJECT_REF must be the 20-letter project ref.',
  INVALID_MAX_AGE: 'BACKUP_MAX_AGE_HOURS must be a positive number.',
  RESTORE_NOT_ALLOWED: 'Refused: BACKUP_RESTORE_ALLOW_LOAD is not "true".',
  INVALID_PORT: 'Refused: BACKUP_RESTORE_DB_PORT must be a port from 1 to 65535.',
  DUMP_UNREADABLE: 'A dump file could not be read.',
  PSQL_NOT_FOUND: 'psql is not installed or not on PATH.',
  PSQL_TOO_OLD: 'psql does not support \\restrict. Install a current minor release.',
  TARGET_NOT_EMPTY: 'Refused: the target already has public tables or auth users.',
} as const;

/** Exit 1: the check ran and did not pass. */
const CHECK_ERRORS = {
  API_UNAUTHORIZED: 'Supabase rejected the token (401).',
  API_FORBIDDEN: 'The token lacks the backups_read permission (403).',
  API_RATE_LIMITED: 'Supabase rate limit reached (429). Try again later.',
  API_SERVER_ERROR: 'Supabase returned a server error (5xx).',
  API_TIMEOUT: 'Supabase did not answer in time.',
  API_UNREACHABLE: 'Supabase could not be reached.',
  API_UNEXPECTED_RESPONSE: 'Supabase returned an unexpected response.',
  NO_BACKUP: 'No completed backup or recovery point was found.',
  NEWEST_BACKUP_FAILED: 'The newest backup attempt failed.',
  BACKUP_TOO_OLD: 'The newest backup or recovery point is older than the allowed age.',
  INVALID_BACKUP_DATE: 'A backup has an invalid date.',
  FUTURE_BACKUP_DATE: 'A backup has a date in the future.',
  CHECKSUM_MISMATCH: 'A dump file does not match its expected SHA-256.',
  TARGET_CHECK_FAILED: 'The local target could not be inspected, so nothing was loaded.',
  DUMP_HAS_PSQL_COMMAND: 'A dump file contains a psql command. Nothing was loaded.',
  RESTORE_FAILED: 'The dump did not load. The transaction was rolled back.',
  RESTORE_INCOMPLETE: 'The dump loaded, but a check on the restored data failed.',
  INTERNAL_ERROR: 'Unexpected internal error.',
  REPORT_NOT_WRITTEN: 'The report could not be written, so this run does not count as passed.',
} as const;

const MESSAGES = { ...CONFIG_ERRORS, ...CHECK_ERRORS };
type ErrorCode = keyof typeof MESSAGES;

class VerifyError extends Error {
  constructor(readonly code: ErrorCode, readonly sqlstate?: string) {
    super(code);
  }
}

type Check = { name: string; passed: boolean; value?: number };
type ProcessResult = { code: number | null; stdout: string; stderr: string };
type Env = Record<string, string | undefined>;
type Run = { checks: Check[]; sha256: Partial<Record<(typeof DUMPS)[number], string>> };

export type Deps = {
  fetch: typeof fetch;
  now: () => Date;
  runProcess: (command: string, args: string[], env: Record<string, string>) => Promise<ProcessResult>;
  hashFile: (file: string) => Promise<string>;
  appendReport: (line: string) => Promise<void>;
  print: (line: string) => void;
};

function check(run: Run, name: string, passed: boolean, code: ErrorCode, value?: number) {
  run.checks.push({ name, passed, ...(value === undefined ? {} : { value }) });
  if (!passed) throw new VerifyError(code);
}

// Spec: https://api.supabase.com/api/v1-json, operation v1-list-all-backups.
const backupsSchema = z.object({
  pitr_enabled: z.boolean(),
  backups: z.array(
    z.object({
      status: z.enum(['COMPLETED', 'FAILED', 'PENDING', 'REMOVED', 'ARCHIVED', 'CANCELLED']),
      inserted_at: z.string(),
      is_physical_backup: z.boolean(),
    })
  ),
  physical_backup_data: z.object({
    earliest_physical_backup_date_unix: z.number().int().optional(),
    latest_physical_backup_date_unix: z.number().int().optional(),
  }),
});

async function fetchBackups(deps: Deps, ref: string, token: string) {
  let body: unknown;
  try {
    const res = await deps.fetch(`https://api.supabase.com/v1/projects/${ref}/database/backups`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 401) throw new VerifyError('API_UNAUTHORIZED');
    if (res.status === 403) throw new VerifyError('API_FORBIDDEN');
    if (res.status === 429) throw new VerifyError('API_RATE_LIMITED');
    if (res.status >= 500) throw new VerifyError('API_SERVER_ERROR');
    if (res.status !== 200) throw new VerifyError('API_UNEXPECTED_RESPONSE');
    body = await res.json();
  } catch (error) {
    if (error instanceof VerifyError) throw error;
    if (error instanceof SyntaxError) throw new VerifyError('API_UNEXPECTED_RESPONSE');
    if (error instanceof Error && error.name === 'TimeoutError') throw new VerifyError('API_TIMEOUT');
    throw new VerifyError('API_UNREACHABLE');
  }
  const parsed = backupsSchema.safeParse(body);
  if (!parsed.success) throw new VerifyError('API_UNEXPECTED_RESPONSE');
  return parsed.data;
}

function backupTime(value: string): number {
  const valid = z.iso.datetime({ offset: true, local: true }).safeParse(value).success;
  // The API spec names no timezone; read a date without one as UTC, not as this machine's zone.
  const time = valid ? Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`) : NaN;
  if (Number.isNaN(time)) throw new VerifyError('INVALID_BACKUP_DATE');
  return time;
}

async function verifyAvailability(args: string[], env: Env, deps: Deps, run: Run) {
  if (args.length) throw new VerifyError('INVALID_ARGUMENTS');
  const token = env.SUPABASE_BACKUPS_READ_TOKEN?.trim();
  if (!token) throw new VerifyError('MISSING_TOKEN');
  const ref = env.SUPABASE_BACKUPS_PROJECT_REF?.trim() ?? '';
  if (!/^[a-z]{20}$/.test(ref)) throw new VerifyError('INVALID_PROJECT_REF');
  const maxAgeHours = Number(env.BACKUP_MAX_AGE_HOURS?.trim() || DEFAULT_MAX_AGE_HOURS);
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) throw new VerifyError('INVALID_MAX_AGE');

  const data = await fetchBackups(deps, ref, token);
  const times = (status: string) =>
    data.backups.filter((backup) => backup.status === status).map((backup) => backupTime(backup.inserted_at));
  const good = times('COMPLETED');
  const failed = times('FAILED');
  const latestPitr = data.physical_backup_data.latest_physical_backup_date_unix;
  if (data.pitr_enabled && latestPitr !== undefined) good.push(latestPitr * 1000);

  const now = deps.now().getTime();
  if ([...good, ...failed].some((time) => time > now + CLOCK_SKEW_MS)) throw new VerifyError('FUTURE_BACKUP_DATE');
  const newestGood = Math.max(...good);
  check(run, 'newest_backup_not_failed', Math.max(...failed) <= newestGood, 'NEWEST_BACKUP_FAILED');
  check(run, 'backup_found', good.length > 0, 'NO_BACKUP', good.length);
  const ageHours = (now - newestGood) / 3_600_000;
  check(run, 'backup_age_hours', ageHours <= maxAgeHours, 'BACKUP_TOO_OLD', Math.round(ageHours * 100) / 100);
}

const targetSchema = z.object({ tables: z.number(), users: z.number() });
const TARGET_SQL = `SELECT json_build_object(
  'tables', (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')),
  'users', (SELECT count(*) FROM auth.users))`;

const sqlList = (names: string[]) => names.map((name) => `'${name}'`).join(', ');
const structureSchema = z.object({ tables: z.number(), rls: z.number(), functions: z.number() });
const STRUCTURE_SQL = `SELECT json_build_object(
  'tables', count(*), 'rls', count(*) FILTER (WHERE relrowsecurity),
  'functions', (SELECT count(DISTINCT proname) FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND proname IN (${sqlList(KEY_FUNCTIONS)})))
  FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND relname IN (${sqlList(KEY_TABLES)})`;

const orphans = (child: string, column: string, parent: string) =>
  `(SELECT count(*) FROM public.${child} c WHERE NOT EXISTS (SELECT 1 FROM public.${parent} p WHERE p.id = c.${column}))`;
const rowsSchema = z.object({
  restaurants: z.number(),
  orphan_orders_restaurant: z.number(),
  orphan_order_items_order: z.number(),
  orphan_order_items_restaurant: z.number(),
  orphan_payments_order: z.number(),
  orphan_payments_restaurant: z.number(),
});
const ROWS_SQL = `SELECT json_build_object(
  'restaurants', (SELECT count(*) FROM public.restaurants),
  'orphan_orders_restaurant', ${orphans('orders', 'restaurant_id', 'restaurants')},
  'orphan_order_items_order', ${orphans('order_items', 'order_id', 'orders')},
  'orphan_order_items_restaurant', ${orphans('order_items', 'restaurant_id', 'restaurants')},
  'orphan_payments_order', ${orphans('payments', 'order_id', 'orders')},
  'orphan_payments_restaurant', ${orphans('payments', 'restaurant_id', 'restaurants')})`;

async function psql(deps: Deps, env: Env, port: string, args: string[], failure: ErrorCode): Promise<string> {
  const base = ['-X', '-q', '-w', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=sqlstate'];
  const target = ['-h', '127.0.0.1', '-p', port, '-U', 'postgres', '-d', 'postgres'];
  let result: ProcessResult;
  try {
    // A fresh environment, so inherited PG* settings cannot redirect the connection.
    result = await deps.runProcess('psql', [...base, ...target, ...args], {
      PATH: env.PATH ?? '',
      PGPASSWORD: 'postgres',
      PGCONNECT_TIMEOUT: '5',
    });
  } catch (error) {
    throw new VerifyError((error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'PSQL_NOT_FOUND' : failure);
  }
  if (result.code === 0) return result.stdout;
  // stderr can hold customer data: only these fixed phrases and the SQLSTATE are read from it.
  if (/invalid command \\restrict/.test(result.stderr)) throw new VerifyError('PSQL_TOO_OLD');
  if (/backslash commands are restricted/.test(result.stderr)) throw new VerifyError('DUMP_HAS_PSQL_COMMAND');
  throw new VerifyError(failure, /(?:ERROR|FATAL): {1,2}([0-9A-Z]{5})\s*$/m.exec(result.stderr)?.[1]);
}

async function queryCounts<T>(schema: z.ZodType<T>, sql: string, failure: ErrorCode, deps: Deps, env: Env, port: string) {
  const stdout = await psql(deps, env, port, ['-c', sql], failure);
  try {
    return schema.parse(JSON.parse(stdout));
  } catch {
    throw new VerifyError(failure);
  }
}

function parseRestoreArgs(args: string[]) {
  const option = { type: 'string' } as const;
  try {
    const { values } = parseArgs({
      args,
      options: {
        roles: option, schema: option, data: option,
        'roles-sha256': option, 'schema-sha256': option, 'data-sha256': option,
      },
    });
    return DUMPS.map((name) => {
      const file = values[name];
      const expected = values[`${name}-sha256`]?.toLowerCase();
      if (!file || (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected))) throw new Error();
      return { name, file: path.resolve(file), expected };
    });
  } catch {
    throw new VerifyError('INVALID_ARGUMENTS');
  }
}

async function verifyRestore(args: string[], env: Env, deps: Deps, run: Run) {
  const dumps = parseRestoreArgs(args);
  if (env.BACKUP_RESTORE_ALLOW_LOAD !== 'true') throw new VerifyError('RESTORE_NOT_ALLOWED');
  const port = env.BACKUP_RESTORE_DB_PORT?.trim() ?? '';
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new VerifyError('INVALID_PORT');

  for (const { name, file, expected } of dumps) {
    const actual = await deps.hashFile(file).catch(() => {
      throw new VerifyError('DUMP_UNREADABLE');
    });
    run.sha256[name] = actual;
    if (expected) check(run, `${name}_checksum`, actual === expected, 'CHECKSUM_MISMATCH');
  }

  // A tunnel can make production answer on 127.0.0.1, so the target must prove it is empty.
  const target = await queryCounts(targetSchema, TARGET_SQL, 'TARGET_CHECK_FAILED', deps, env, port);
  check(run, 'target_has_no_public_tables', target.tables === 0, 'TARGET_NOT_EMPTY', target.tables);
  check(run, 'target_has_no_auth_users', target.users === 0, 'TARGET_NOT_EMPTY', target.users);

  const [roles, schema, data] = dumps.map(({ file }) => file);
  await psql(deps, env, port, [
    '--single-transaction',
    // Blocks \connect, \! and every other psql command in the dumps. The key is random so a dump cannot lift it.
    '-c', `\\restrict ${randomBytes(16).toString('hex')}`,
    '-f', roles,
    '-f', schema,
    '-c', 'SET session_replication_role = replica',
    '-f', data,
  ], 'RESTORE_FAILED');
  run.checks.push({ name: 'dump_loaded', passed: true });

  const structure = await queryCounts(structureSchema, STRUCTURE_SQL, 'RESTORE_INCOMPLETE', deps, env, port);
  run.checks.push(
    { name: 'key_tables_exist', passed: structure.tables === KEY_TABLES.length, value: structure.tables },
    { name: 'key_tables_have_rls', passed: structure.rls === KEY_TABLES.length, value: structure.rls },
    { name: 'key_functions_exist', passed: structure.functions === KEY_FUNCTIONS.length, value: structure.functions }
  );
  if (structure.tables === KEY_TABLES.length) {
    const { restaurants, ...orphanCounts } = await queryCounts(rowsSchema, ROWS_SQL, 'RESTORE_INCOMPLETE', deps, env, port);
    run.checks.push({ name: 'restaurants_not_empty', passed: restaurants > 0, value: restaurants });
    for (const [name, value] of Object.entries(orphanCounts)) run.checks.push({ name, passed: value === 0, value });
  }
  if (run.checks.some(({ passed }) => !passed)) throw new VerifyError('RESTORE_INCOMPLETE');
}

export async function main(argv: string[], env: Env, deps: Deps): Promise<0 | 1 | 2> {
  const [name, ...args] = argv;
  const startedAt = deps.now().toISOString();
  const run: Run = { checks: [], sha256: {} };
  // Never echo an unknown command: it could be a pasted secret.
  const command = name === 'availability' || name === 'restore' ? name : 'unknown';
  let failure: VerifyError | undefined;
  try {
    if (command === 'availability') await verifyAvailability(args, env, deps, run);
    else if (command === 'restore') await verifyRestore(args, env, deps, run);
    else throw new VerifyError('INVALID_ARGUMENTS');
  } catch (error) {
    // Other errors can carry secrets in their message, so only a fixed code is kept.
    failure = error instanceof VerifyError ? error : new VerifyError('INTERNAL_ERROR');
  }

  const outcome = failure ? 'failed' : 'passed';
  const errorCode = failure?.code ?? null;
  const report = {
    startedAt,
    finishedAt: deps.now().toISOString(),
    command,
    outcome,
    errorCode,
    ...(failure?.sqlstate ? { sqlstate: failure.sqlstate } : {}),
    checks: run.checks,
    ...(command === 'restore' ? { sha256: run.sha256 } : {}),
  };
  let reported = true;
  try {
    await deps.appendReport(`${JSON.stringify(report)}\n`);
  } catch {
    reported = false;
  }

  for (const { name: checkName, passed, value } of run.checks) {
    deps.print(`${passed ? 'PASS' : 'FAIL'} ${checkName}${value === undefined ? '' : ` (${value})`}`);
  }
  if (failure) deps.print(`${failure.code}: ${MESSAGES[failure.code]}${failure.sqlstate ? ` SQLSTATE ${failure.sqlstate}` : ''}`);
  if (!reported) deps.print(`REPORT_NOT_WRITTEN: ${MESSAGES.REPORT_NOT_WRITTEN}`);
  deps.print(`${command}: ${reported ? outcome : 'failed'}`);

  if (failure && failure.code in CONFIG_ERRORS) return 2;
  return failure || !reported ? 1 : 0;
}

const realDeps: Deps = {
  fetch,
  now: () => new Date(),
  runProcess: (command, args, env) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, args, { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      // Errors come last, so a bounded tail is enough and a noisy load cannot fill memory.
      child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-65_536); });
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-65_536); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    }),
  hashFile: async (file) => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  },
  appendReport: async (line) => {
    await mkdir(path.dirname(REPORT_FILE), { recursive: true });
    await appendFile(REPORT_FILE, line, { mode: 0o600 });
  },
  print: (line) => console.log(line),
};

// Only run as a command, never when a test imports this file.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2), process.env, realDeps).then((code) => { process.exitCode = code; });
}
