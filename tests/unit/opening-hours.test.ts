import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbRestaurantRow } from '@/types/database';
import { getPublicRestaurantBySlug } from '@/services/restaurants';
import { isRestaurantOpen } from '@/services/restaurants/opening-hours';
import { getValidatedDiningContext } from '@/services/tables';
import { buildRestaurant, buildTable, buildTableSession } from '../fixtures/factories';

const mocks = vi.hoisted(() => ({ rows: {} as Record<string, unknown>, cookie: vi.fn() }));

vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  requireSupabaseDb: () => ({
    from: (table: string) => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({ data: mocks.rows[table], error: null }),
      };
      return query;
    },
  }),
}));
vi.mock('@/lib/auth/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/session')>()),
  getDiningContextCookie: mocks.cookie,
}));

const IST = 'Asia/Kolkata';
const NEW_YORK = 'America/New_York';
const at = (hours: unknown, zone: string, instant: string) =>
  isRestaurantOpen(hours, zone, new Date(instant));

describe('isRestaurantOpen', () => {
  // 2026-12-21 is a Monday.
  it.each([
    ['2026-12-21T08:59:59.999+05:30', false],
    ['2026-12-21T09:00:00+05:30', true],
    ['2026-12-21T22:59:59.999+05:30', true],
    ['2026-12-21T23:00:00+05:30', false],
  ])('includes the opening and excludes the closing time: %s', (instant, open) => {
    expect(at({ mon: '09:00-23:00' }, IST, instant)).toBe(open);
  });

  it.each([
    ['2026-12-25T17:59:00+05:30', false],
    ['2026-12-25T18:00:00+05:30', true],
    ['2026-12-26T00:00:00+05:30', true],
    ['2026-12-26T01:59:00+05:30', true],
    ['2026-12-26T02:00:00+05:30', false],
    ['2026-12-26T18:00:00+05:30', false],
    ['2026-12-25T01:00:00+05:30', false],
  ])('runs a Friday overnight window into Saturday only: %s', (instant, open) => {
    expect(at({ fri: '18:00-02:00' }, IST, instant)).toBe(open);
  });

  it('carries Sunday night into Monday, and past the end of the year', () => {
    expect(at({ sun: '18:00-02:00' }, IST, '2026-12-28T01:00:00+05:30')).toBe(true);
    expect(at({ thu: '18:00-02:00' }, IST, '2027-01-01T01:00:00+05:30')).toBe(true);
  });

  it('treats a closing time of 00:00 as the end of the day', () => {
    expect(at({ mon: '18:00-00:00' }, IST, '2026-12-21T23:59:59+05:30')).toBe(true);
    expect(at({ mon: '18:00-00:00' }, IST, '2026-12-22T00:00:00+05:30')).toBe(false);
  });

  it('uses the weekday and time of the restaurant, not of UTC', () => {
    const instant = '2026-12-21T20:00:00Z'; // Monday in New York, already Tuesday in India
    expect(at({ mon: '09:00-23:00' }, NEW_YORK, instant)).toBe(true);
    expect(at({ mon: '09:00-23:00' }, IST, instant)).toBe(false);
    expect(at({ tue: '01:00-02:00' }, IST, instant)).toBe(true);
  });

  it('follows daylight-saving changes', () => {
    const lunch = { sat: '12:00-14:00', sun: '12:00-14:00' };
    expect(at(lunch, NEW_YORK, '2026-03-07T17:00:00Z')).toBe(true); // EST
    expect(at(lunch, NEW_YORK, '2026-03-08T16:00:00Z')).toBe(true); // EDT
    expect(at(lunch, NEW_YORK, '2026-03-07T16:00:00Z')).toBe(false);

    // Clocks go from 02:00 EST to 03:00 EDT, so 22:00-04:00 lasts five hours.
    const spring = { sat: '22:00-04:00' };
    expect(at(spring, NEW_YORK, '2026-03-08T07:59:00Z')).toBe(true);
    expect(at(spring, NEW_YORK, '2026-03-08T08:00:00Z')).toBe(false);

    // 01:00-02:00 happens twice; closing at 01:30 means the second one, without a gap.
    const autumn = { sat: '22:00-01:30' };
    expect(at(autumn, NEW_YORK, '2026-11-01T05:45:00Z')).toBe(true);
    expect(at(autumn, NEW_YORK, '2026-11-01T06:29:00Z')).toBe(true);
    expect(at(autumn, NEW_YORK, '2026-11-01T06:30:00Z')).toBe(false);
  });

  it.each([
    undefined, null, '', 'closed', '09:00', '9:00-23:00', '09:00-24:00', '25:00-26:00', '09:60-23:00',
    '09:00 - 23:00', '09:00-23:00\n', '09:00-09:00', 900, ['09:00-23:00'], { open: '09:00' },
  ])('is closed for the day entry %j', (entry) => {
    expect(at({ mon: entry }, IST, '2026-12-21T12:00:00+05:30')).toBe(false);
  });

  it('ignores a malformed day while the previous night is still running', () => {
    expect(at({ mon: '18:00-02:00', tue: 'bad' }, IST, '2026-12-22T01:00:00+05:30')).toBe(true);
  });

  it.each([undefined, null, 'mon', 42, [], {}])('is closed for the configuration %j', (hours) => {
    expect(at(hours, IST, '2026-12-21T12:00:00+05:30')).toBe(false);
  });

  it('uses the restaurant-local date and suppresses a previous night on closed dates', () => {
    const hours = { mon: '18:00-02:00', tue: '09:00-23:00', '2026-12-22': 'closed' };
    expect(at(hours, IST, '2026-12-21T18:29:59Z')).toBe(true);
    expect(at(hours, IST, '2026-12-21T18:30:00Z')).toBe(false);
    expect(at(hours, IST, '2026-12-22T06:30:00Z')).toBe(false);
    expect(at(hours, NEW_YORK, '2026-12-22T03:30:00Z')).toBe(true);
  });

  it('replaces the whole day and restores the weekly schedule the next day', () => {
    const hours = { ...buildRestaurant().opening_hours, '2026-12-21': '06:00-11:00' };
    expect(at(hours, IST, '2026-12-21T06:00:00+05:30')).toBe(true);
    expect(at(hours, IST, '2026-12-21T11:00:00+05:30')).toBe(false);
    expect(at(hours, IST, '2026-12-22T12:00:00+05:30')).toBe(true);
  });

  it('is closed for an unusable timezone or clock', () => {
    const hours = buildRestaurant().opening_hours;
    for (const zone of ['', 'Mars/Olympus', undefined, null] as string[]) {
      expect(at(hours, zone, '2026-12-21T12:00:00+05:30')).toBe(false);
    }
    expect(isRestaurantOpen(hours, IST, new Date('invalid'))).toBe(false);
  });
});

describe('public open state', () => {
  const setRestaurant = (overrides: Partial<DbRestaurantRow> = {}) => {
    mocks.rows = {
      restaurants: buildRestaurant(overrides),
      restaurant_tables: buildTable(),
      table_sessions: buildTableSession(),
    };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-21T12:00:00+05:30') });
    mocks.cookie.mockResolvedValue({ tableSessionId: 'session' });
    return () => vi.useRealTimers();
  });

  it('shares only today’s exception with diners and public menu visitors', async () => {
    setRestaurant({ opening_hours: {
      ...buildRestaurant().opening_hours, '2026-12-21': 'closed', '2026-12-22': '07:00-18:00',
    } });
    const restaurant = await getPublicRestaurantBySlug('test-restaurant-1');
    expect(restaurant).toMatchObject({ isOpen: false, hoursException: 'closed' });
    expect(restaurant?.openingHours).toEqual(buildRestaurant().opening_hours);
    expect((await getValidatedDiningContext())?.restaurant)
      .toMatchObject({ isOpen: false, hoursException: 'closed' });
  });

  it.each([
    ['open', {}, true],
    ['closed', { opening_hours: {} as DbRestaurantRow['opening_hours'] }, false],
  ])('is the same for diners and public visitors when %s', async (_name, overrides, isOpen) => {
    setRestaurant(overrides);
    expect((await getPublicRestaurantBySlug('test-restaurant-1'))?.isOpen).toBe(isOpen);
    expect((await getValidatedDiningContext())?.restaurant.isOpen).toBe(isOpen);
  });
});
