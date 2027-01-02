import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { bookingInputSchema, dateQueryBounds, localDateSchema, restaurantDate, restaurantLocalInput } from '@/services/reservations/logic';

const restaurant = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const table = '33333333-3333-4333-8333-333333333333';
const otherTable = '44444444-4444-4444-8444-444444444444';
const db = new PGlite();

vi.mock('@/lib/auth/session', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/auth/session')>(),
  requireRestaurantAccess: async () => ({ restaurantId: other, role: 'MANAGER' }),
}));
vi.mock('@/lib/db', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/db')>(),
  requireSupabaseDb: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      const { p_restaurant_id, p_id, p_action, p_data, p_table_id, p_date, p_minutes, p_edit_id } = args;
      const sql = name === 'rpc_floor_booking'
        ? 'SELECT rpc_floor_booking($1,$2,$3,$4) AS data'
        : 'SELECT rpc_floor_booking_slots($1,$2,$3,$4,$5) AS data';
      const params = name === 'rpc_floor_booking'
        ? [p_restaurant_id, p_id, p_action, JSON.stringify(p_data)]
        : [p_restaurant_id, p_table_id, p_date, p_minutes, p_edit_id];
      try {
        const result = await db.query<{ data: unknown }>(sql, params);
        return { data: result.rows[0].data, error: null };
      } catch (error) {
        return { data: null, error };
      }
    },
  }),
}));
const hours = Object.fromEntries(['mon','tue','wed','thu','fri','sat','sun'].map(d => [d, '09:00-23:00']));
const input = {
  kind: 'RESERVATION', guestName: 'Example Guest', contact: 'example@example.test', notes: '',
  partySize: 3, durationMinutes: 90, tableId: table, localStart: '2035-06-01T12:00',
};
async function call(restaurantId: string, id: string | null, action: string, data: unknown) {
  const result = await db.query<{ booking: { id: string; status: string; starts_at: string; table_session_id: string | null } }>(
    'SELECT rpc_floor_booking($1::uuid, $2::uuid, $3, $4::jsonb) AS booking',
    [restaurantId, id, action, JSON.stringify(data)]
  );
  return result.rows[0].booking;
}
beforeAll(async () => {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE restaurants(id uuid PRIMARY KEY, timezone text, opening_hours jsonb, updated_at timestamptz);
    CREATE TABLE restaurant_members(id uuid PRIMARY KEY, user_id uuid, restaurant_id uuid, role text, status text);
    CREATE TABLE staff_audit_logs(restaurant_id uuid, actor_user_id uuid, actor_member_id uuid,
      action text, entity_type text, entity_id text, metadata jsonb, ip_address text);
    CREATE TABLE restaurant_tables(id uuid PRIMARY KEY, restaurant_id uuid, capacity int, is_active boolean);
    CREATE TABLE table_sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), restaurant_id uuid, table_id uuid, status text, opened_at timestamptz DEFAULT now(), closed_at timestamptz);
    CREATE UNIQUE INDEX one_session ON table_sessions(table_id) WHERE status = 'ACTIVE';
  `);
  await db.exec(await readFile('supabase/migrations/00008_reservations_waitlist.sql', 'utf8'));
  await db.exec(await readFile('supabase/migrations/00024_waitlist_seating_guidance.sql', 'utf8'));
  await db.exec(await readFile('supabase/migrations/00045_opening_exceptions.sql', 'utf8'));
  await db.query('INSERT INTO restaurants (id, timezone, opening_hours) VALUES ($1, $2, $3), ($4, $2, $3)',
    [restaurant, 'Asia/Kolkata', JSON.stringify(hours), other]);
  await db.query('INSERT INTO restaurant_tables VALUES ($1, $2, 4, true), ($3, $4, 8, true)',
    [table, restaurant, otherTable, other]);
}, 30000);
afterAll(async () => { await db.close(); });

describe('booking transactions', () => {
  it('checks capacity, tenant ownership, hours and overlapping windows', async () => {
    await expect(call(restaurant, null, 'CREATE', { ...input, partySize: 5 })).rejects.toThrow('Party exceeds');
    await expect(call(restaurant, null, 'CREATE', { ...input, tableId: otherTable })).rejects.toThrow('Active table not found');
    await expect(call(restaurant, null, 'CREATE', { ...input, localStart: '2035-06-01T22:00' })).rejects.toThrow('opening hours');
    const booking = await call(restaurant, null, 'CREATE', input);
    expect(booking.status).toBe('PENDING');
    expect(new Date(booking.starts_at).toISOString()).toBe('2035-06-01T06:30:00.000Z');
    await expect(call(restaurant, null, 'CREATE', { ...input, localStart: '2035-06-01T13:00' })).rejects.toThrow('reserved');
    const adjacent = await call(restaurant, null, 'CREATE', { ...input, localStart: '2035-06-01T13:30' });
    expect(adjacent.status).toBe('PENDING');
    await expect(call(other, booking.id, 'CANCEL', {})).rejects.toThrow('Booking not found');
    await call(restaurant, booking.id, 'CANCEL', {});
    expect((await call(restaurant, null, 'CREATE', input)).status).toBe('PENDING');
  });
  it('enforces transitions and edits without changing booking kind', async () => {
    const booking = await call(restaurant, null, 'CREATE', { ...input, localStart: '2035-06-02T12:00' });
    await expect(call(restaurant, booking.id, 'SEAT', {})).rejects.toThrow('Confirm');
    await expect(call(restaurant, booking.id, 'EDIT', { kind: 'WAITLIST' })).rejects.toThrow('kind');
    expect((await call(restaurant, booking.id, 'CONFIRM', {})).status).toBe('CONFIRMED');
    expect((await call(restaurant, booking.id, 'NO_SHOW', {})).status).toBe('NO_SHOW');
    await expect(call(restaurant, booking.id, 'CONFIRM', {})).rejects.toThrow('transition');
  });
  it('opens one dining session when seating a waitlisted party', async () => {
    await db.query('UPDATE restaurants SET opening_hours = $1 WHERE id = $2',
      [JSON.stringify(Object.fromEntries(Object.keys(hours).map(d => [d, '00:00-23:59']))), restaurant]);
    const booking = await call(restaurant, null, 'CREATE', { kind: 'WAITLIST', guestName: 'Walk-in', partySize: 2, durationMinutes: 30 });
    expect(booking.status).toBe('WAITING');
    const seated = await call(restaurant, booking.id, 'SEAT', { tableId: table });
    expect(seated.status).toBe('SEATED');
    expect(seated.table_session_id).toBeTruthy();
    await expect(call(restaurant, booking.id, 'SEAT', { tableId: table })).rejects.toThrow('Confirm');
    const second = await call(restaurant, null, 'CREATE', { kind: 'WAITLIST', guestName: 'Second', partySize: 2, durationMinutes: 30 });
    await expect(call(restaurant, second.id, 'SEAT', { tableId: table })).rejects.toThrow('active dining session');
  });
  it('handles overnight hours and DST gaps', async () => {
    const result = await db.query<{ ok: boolean }>(
      "SELECT floor_within_hours('2035-06-02 01:00+00', 30, 'UTC', '{\"fri\":\"22:00-03:00\"}') AS ok"
    );
    expect(result.rows[0].ok).toBe(true);
    await db.query('UPDATE restaurants SET timezone = $1, opening_hours = $2 WHERE id = $3',
      ['America/New_York', JSON.stringify(hours), restaurant]);
    await expect(call(restaurant, null, 'CREATE', { ...input, localStart: '2035-03-11T02:30' })).rejects.toThrow('does not exist');
  });
});

describe('date-specific hours', () => {
  const member = '55555555-5555-4555-8555-555555555555';
  const user = '66666666-6666-4666-8666-666666666666';
  const date = '2035-06-15';
  const change = (window: string | null, previous: string | null, tenant = other) =>
    db.query<{ hours: Record<string, string> }>(
      'SELECT rpc_update_opening_exception($1,$2,$3,$4,$5,$6,$7,NULL) AS hours',
      [tenant, member, user, date, 'Asia/Kolkata', previous, window]
    );
  const slots = async () => (await db.query<{ times: string[] }>(
    'SELECT rpc_floor_booking_slots($1,$2,$3,90,NULL) AS times', [other, otherTable, date]
  )).rows[0].times;

  it('scopes writes, rejects overlaps and restores the weekly schedule after removal', async () => {
    await db.query("INSERT INTO restaurant_members VALUES ($1,$2,$3,'MANAGER','ACTIVE')", [member, user, other]);
    await expect(change('closed', null, restaurant)).rejects.toThrow('403');
    await expect(change('14:00-12:00', null)).rejects.toThrow('400');
    expect((await change('closed', null)).rows[0].hours).toEqual({ ...hours, [date]: 'closed' });
    await expect(change('08:00-10:00', null)).rejects.toThrow('409');
    expect(await slots()).toEqual([]);
    const request = { ...input, tableId: otherTable, localStart: date + 'T12:00' };
    const { POST } = await import('@/app/api/staff/bookings/route');
    const create = (body: unknown) => POST(new Request('http://localhost/api/staff/bookings', {
      method: 'POST', body: JSON.stringify(body),
    }));
    const response = await create(request);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('opening hours');

    await change('08:00-10:00', 'closed');
    expect(await slots()).toEqual(['08:00', '08:15', '08:30']);
    expect((await create({ ...request, localStart: date + 'T08:31' })).status).toBe(400);
    const { GET } = await import('@/app/api/staff/bookings/slots/route');
    const query = new URLSearchParams({ date, tableId: otherTable, durationMinutes: '90' });
    const responseSlots = await GET(new Request('http://localhost/api/staff/bookings/slots?' + query));
    expect(await responseSlots.json()).toEqual({ slots: ['08:00', '08:15', '08:30'] });
    const booking = await call(other, null, 'CREATE', { ...request, localStart: date + 'T08:30' });
    expect(await slots()).toEqual([]);
    await expect(call(other, booking.id, 'EDIT', request)).rejects.toThrow('opening hours');
    await expect(change(null, 'closed')).rejects.toThrow('409');
    expect((await change(null, '08:00-10:00')).rows[0].hours).toEqual(hours);
    expect(await slots()).toContain('12:00');
    expect((await db.query('SELECT * FROM staff_audit_logs')).rows).toHaveLength(3);
    await change('closed', null);
    await expect(call(other, booking.id, 'CONFIRM', {})).rejects.toThrow('no longer fits');
    expect((await call(other, booking.id, 'CANCEL', {})).status).toBe('CANCELLED');
  });

  it('clips the previous night at local midnight, including reservations spanning midnight', async () => {
    const schedule = { fri: '18:00-03:00', '2035-06-02': 'closed' };
    const fits = async (minutes: number) => (await db.query<{ ok: boolean }>(
      "SELECT floor_within_hours('2035-06-01 23:30+05:30', $1, 'Asia/Kolkata', $2) AS ok",
      [minutes, JSON.stringify(schedule)]
    )).rows[0].ok;
    expect(await fits(30)).toBe(true);
    expect(await fits(31)).toBe(false);
  });
});

describe('booking input and local dates', () => {
  it('validates party sizes, duration, dates and required table selection', () => {
    expect(bookingInputSchema.safeParse(input).success).toBe(true);
    for (const change of [{ partySize: 0 }, { durationMinutes: 10 }, { tableId: '' }, { localStart: '2035-02-30T12:00' }]) {
      expect(bookingInputSchema.safeParse({ ...input, ...change }).success).toBe(false);
    }
    expect(localDateSchema.safeParse('2035-02-30').success).toBe(false);
  });
  it('groups instants by restaurant date across midnight and DST', () => {
    expect(restaurantDate('2035-06-01T20:00:00Z', 'Asia/Kolkata')).toBe('2035-06-02');
    expect(restaurantLocalInput('2035-03-11T07:30:00Z', 'America/New_York')).toBe('2035-03-11T03:30');
    expect(dateQueryBounds('2035-06-01').from).toBe('2035-05-31T00:00:00.000Z');
  });
});


describe('waitlist notifications remain tenant-scoped and preserve arrival', () => {
  it('marks active parties notified exactly once; EDIT and status changes do not reset arrival', async () => {
    const booking = await call(restaurant, null, 'CREATE', {
      kind: 'WAITLIST', guestName: 'Notification Guest', partySize: 2, durationMinutes: 60,
    });
    const original = (await db.query<{ starts_at: string }>(
      'SELECT starts_at FROM floor_bookings WHERE id=$1', [booking.id]
    )).rows[0].starts_at;
    const first = await db.query<{ booking: { starts_at: string; notified_at: string } }>(
      'SELECT rpc_mark_waitlist_notified($1::uuid,$2::uuid) booking', [restaurant,booking.id]
    );
    const firstNotification = first.rows[0].booking.notified_at;
    expect(firstNotification).toBeTruthy();
    const second = await db.query<{ booking: { starts_at: string; notified_at: string } }>(
      'SELECT rpc_mark_waitlist_notified($1::uuid,$2::uuid) booking', [restaurant,booking.id]
    );
    expect(second.rows[0].booking.notified_at).toBe(firstNotification);
    expect(new Date(second.rows[0].booking.starts_at).getTime()).toBe(new Date(original).getTime());
    const edited = await call(restaurant, booking.id, 'EDIT', {
      kind: 'WAITLIST', guestName: 'Updated Guest', partySize: 3, durationMinutes: 70,
      contact: 'private@example.test', notes: '',
    });
    expect(new Date(edited.starts_at).getTime()).toBe(new Date(original).getTime());
    await expect(db.query('SELECT rpc_mark_waitlist_notified($1::uuid,$2::uuid)', [
      other,booking.id,
    ])).rejects.toThrow(/404/);
    await call(restaurant, booking.id, 'NO_SHOW', {});
    await expect(db.query('SELECT rpc_mark_waitlist_notified($1::uuid,$2::uuid)', [
      restaurant,booking.id,
    ])).rejects.toThrow(/409/);
    const final = await db.query<{ starts_at:string; notified_at:string; status:string }>(
      'SELECT starts_at,notified_at,status FROM floor_bookings WHERE id=$1', [booking.id]
    );
    expect(new Date(final.rows[0].starts_at).getTime()).toBe(new Date(original).getTime());
    expect(new Date(final.rows[0].notified_at).getTime()).toBe(new Date(firstNotification).getTime());
    expect(final.rows[0].status).toBe('NO_SHOW');
  });
});
