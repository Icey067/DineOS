import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { isRestaurantOpen } from '@/services/restaurants/opening-hours';

// Orders (TypeScript) and reservations (SQL) read the same opening hours and must agree on them.
const db = new PGlite();

beforeAll(async () => {
  const migration = await readFile('supabase/migrations/00045_opening_exceptions.sql', 'utf8');
  const [definition] = /CREATE OR REPLACE FUNCTION public\.floor_within_hours[\s\S]*?\$\$;/.exec(migration)!;
  await db.exec(definition);
}, 30_000);

afterAll(() => db.close());

const everyDay = (hours: string) =>
  Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => [day, hours]));
const schedules = [
  everyDay('09:00-23:00'),
  everyDay('18:00-02:00'),
  everyDay('22:00-01:30'), // closes inside a repeated hour
  everyDay('02:30-10:00'), // opens inside a skipped hour
  everyDay('00:00-23:59'),
  { mon: '18:00-00:00', wed: 'closed', fri: '09:00-09:00', sat: '20:00-04:00', sun: '9:00-23:00' },
];

// Three days each; all but the first include a clock change.
it.each([
  ['Asia/Kolkata', '2027-01-01'],
  ['America/New_York', '2026-03-07'],
  ['America/New_York', '2026-10-31'],
  ['Europe/London', '2026-03-28'],
  ['Europe/London', '2026-10-24'],
  ['Australia/Lord_Howe', '2026-04-03'],
  ['Australia/Lord_Howe', '2026-10-02'],
])('agrees with floor_within_hours in %s from %s', async (zone, from) => {
  const nextDay = new Date(Date.parse(from) + 86400000).toISOString().slice(0, 10);
  const overrides = [
    { ...everyDay('18:00-03:00'), [nextDay]: 'closed' },
    { ...everyDay('18:00-03:00'), [nextDay]: '09:30-15:00' },
  ];
  for (const hours of [...schedules, ...overrides]) {
    const { rows } = await db.query<{ at: Date; open: boolean }>(
      `SELECT at, floor_within_hours(at, 1, $1, $2::jsonb) AS open
       FROM generate_series($3::timestamptz, $3::timestamptz + interval '3 days', interval '30 minutes') AS at`,
      [zone, JSON.stringify(hours), `${from}T00:00:00Z`]
    );
    expect(rows).toHaveLength(145);
    const different = rows.filter((row) => isRestaurantOpen(hours, zone, row.at) !== row.open);
    expect(different, JSON.stringify(hours)).toEqual([]);
  }
}, 30_000);
