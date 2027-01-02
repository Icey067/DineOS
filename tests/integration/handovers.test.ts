import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/staff/handovers/route';
import { PATCH } from '@/app/api/staff/handovers/[noteId]/route';
import { signPayload } from '@/lib/security/crypto';
import { customer, kitchen, manager, other, owner, setupHandovers, suspended, waiter } from '../sql/handovers';
import { one, rows } from '../sql/setup';

const db = new PGlite({ extensions: { pgcrypto } });
let actor: typeof owner | null;
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => actor && { value: signPayload({ rawToken: 'test-pin' }) } }),
}));
vi.mock('@/lib/supabase/server', () => ({ createServerClient: async () => null }));

// Exercise the real PIN role guard with synthetic session lookups. All handover
// operations go through the migrated SQL functions, including named arguments.
vi.mock('@/lib/db', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/db')>(),
  getSupabaseDb: () => ({
    from(table: string) {
      return {
        select() { return this; }, eq() { return this; }, gt() { return this; }, is() { return this; },
        maybeSingle() {
          if (table === 'staff_pin_sessions') return { data: { member_id: actor!.id, restaurant_id: actor!.restaurant_id } };
          if (table === 'restaurant_members') return { data: actor };
          return { data: {} };
        },
      };
    },
  }),
  requireSupabaseDb: () => ({
    async rpc(name: string, args: Record<string, unknown>) {
      const params = Object.keys(args).map((key, i) => `${key} => $${i + 1}`).join(',');
      try {
        return await one(db, `SELECT public.${name}(${params}) AS data`, Object.values(args));
      } catch (error) {
        return { error };
      }
    },
  }),
}));

const url = 'http://localhost/api/staff/handovers';
const list = (search = '') => GET(new Request(url + search));
const post = (body: unknown, headers?: HeadersInit) => POST(new Request(url, {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers,
}));
const patch = (noteId: string, action: string, extra = {}) => PATCH(new Request(url + '/' + noteId, {
  method: 'PATCH', body: JSON.stringify({ action, ...extra }),
}), { params: Promise.resolve({ noteId }) });
async function create(content = 'Check the cooler', area = 'GENERAL') {
  const res = await post({ content, area });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
}

beforeAll(async () => {
  await setupHandovers(db);
  await db.exec('SET ROLE service_role');
}, 60000);
beforeEach(async () => {
  actor = waiter;
  await db.exec('RESET ROLE; DELETE FROM staff_handover_notes; SET ROLE service_role');
});
afterAll(async () => db.close());

it('requires active staff for reads and creation, even with a stale session', async () => {
  for (const member of [null, customer, suspended]) {
    actor = member;
    expect((await list()).status).toBe(member ? 403 : 401);
    expect((await post({ content: 'test' })).status).toBe(member ? 403 : 401);
  }
});

it('trims plain text, defaults to general and shares only display information with kitchen staff', async () => {
  const id = await create('  <b>Ice</b>  ');
  actor = kitchen;
  const response = await list();
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect((await response.json()).notes).toEqual([{
    id, author: 'Test WAITER', content: '<b>Ice</b>', status: 'OPEN', area: 'GENERAL',
    createdAt: expect.any(String), shiftStart: null, acknowledgedBy: null, acknowledgedAt: null,
    resolvedBy: null, resolvedAt: null,
  }]);
  expect((await post({ content: 'x'.repeat(1000) })).status).toBe(201);
});

it('rejects malformed, empty, oversized and forged requests before writing', async () => {
  for (const body of ['{', {}, { content: '' }, { content: ' \t\n' }, { content: 'x'.repeat(1001) },
    ...[{ area: 'BAR' }, { shiftId: 'bad' }, { authorId: owner.id }, { restaurantId: other.restaurant_id },
      { status: 'RESOLVED' }, { acknowledgedBy: manager.id }].map(fields => ({ content: 'test', ...fields }))]) {
    expect((await post(body)).status).toBe(400);
  }
  expect((await (await list()).json()).notes).toEqual([]);
  actor = manager;
  expect((await patch('bad', 'ACKNOWLEDGE')).status).toBe(400);
  expect((await patch(owner.id, 'REOPEN')).status).toBe(400);
  expect((await patch(owner.id, 'RESOLVE', { resolvedBy: waiter.id })).status).toBe(400);
});

it('only links the author’s own published shifts, including across tenant boundaries', async () => {
  await db.exec('RESET ROLE');
  const ids: string[] = [];
  for (const m of [waiter, manager, other, waiter]) {
    const shift = await one(db, `INSERT INTO staff_shifts(restaurant_id,member_id,shift_role,status,starts_at,ends_at)
      VALUES ($1,$2,$3,$4,now()-interval '1 hour',now()) RETURNING id`,
    [m.restaurant_id, m.id, m.role, ids.length === 3 ? 'DRAFT' : 'PUBLISHED']);
    ids.push(shift.id);
  }
  await db.exec('SET ROLE service_role');
  for (const [i, shiftId] of ids.entries()) {
    expect((await post({ content: 'Restock', shiftId })).status).toBe(i === 0 ? 201 : 400);
  }
  const log = await (await list()).json();
  expect(log.shifts).toEqual([expect.objectContaining({ id: ids[0] })]);
  expect(log.notes[0].shiftStart).toBe(log.shifts[0].startsAt);
});

it('scopes reads and both writes to the selected restaurant and rejects a stale tab', async () => {
  actor = other;
  const id = await create();
  actor = owner;
  expect((await (await list()).json()).notes).toEqual([]);
  expect((await list('?restaurantId=' + other.restaurant_id)).status).toBe(400);
  expect((await post({ content: 'wrong tab' }, { 'X-Handover-Member': other.id })).status).toBe(409);
  for (const action of ['ACKNOWLEDGE', 'RESOLVE']) expect((await patch(id, action)).status).toBe(404);
  actor = other;
  expect((await (await list()).json()).notes[0]).toMatchObject({ id, status: 'OPEN' });
});

it('denies staff transitions and filters, including direct database calls', async () => {
  const id = await create();
  for (actor of [waiter, kitchen]) {
    for (const action of ['ACKNOWLEDGE', 'RESOLVE']) {
      expect((await patch(id, action)).status).toBe(403);
      await expect(rows(db, 'SELECT rpc_write_handover($1,$2,$3,$4)', [actor.restaurant_id, actor.id, action, id]))
        .rejects.toThrow('RESTRO_ERR:403');
    }
    expect((await list('?status=OPEN')).status).toBe(403);
  }
});

it('requires acknowledgement, keeps both actors and rejects repeated or terminal actions', async () => {
  const id = await create();
  actor = manager;
  expect((await patch(id, 'RESOLVE')).status).toBe(409);
  expect(await (await patch(id, 'ACKNOWLEDGE')).json()).toEqual({ id, status: 'ACKNOWLEDGED' });
  const [ack] = (await (await list()).json()).notes;
  expect(ack).toMatchObject({ acknowledgedBy: 'Test MANAGER', acknowledgedAt: expect.any(String) });
  actor = owner;
  expect((await patch(id, 'ACKNOWLEDGE')).status).toBe(409);
  expect(await (await patch(id, 'RESOLVE')).json()).toEqual({ id, status: 'RESOLVED' });
  const [resolved] = (await (await list()).json()).notes;
  expect(resolved).toEqual({ ...ack, status: 'RESOLVED', resolvedBy: 'Test OWNER', resolvedAt: expect.any(String) });
  actor = manager;
  for (const action of ['RESOLVE', 'ACKNOWLEDGE']) expect((await patch(id, action)).status).toBe(409);
  expect((await (await list()).json()).notes).toEqual([resolved]);
});

it('combines filters using local midnights across DST and paginates tied timestamps deterministically', async () => {
  actor = manager;
  const ids = [];
  for (const area of ['FLOOR','FLOOR','FLOOR','KITCHEN','FLOOR','FLOOR']) ids.push(await create(area, area));
  await patch(ids[4], 'ACKNOWLEDGE');
  await db.exec('RESET ROLE');
  const times = ['04:59:59.999999Z','05:00Z','05:00Z','08:00Z','09:00Z','04:00Z'];
  for (const [i, id] of ids.entries()) {
    await rows(db, 'UPDATE staff_handover_notes SET created_at=$1 WHERE id=$2',
      [(i === 5 ? '2026-03-09T' : '2026-03-08T') + times[i], id]);
  }
  await db.exec('SET ROLE service_role');
  const query = '?from=2026-03-08&to=2026-03-08';
  const log = await (await list(query)).json();
  const tied = ids.slice(1, 3).sort().reverse();
  expect(log.notes.map((n: { id: string }) => n.id)).toEqual([ids[4], ids[3], ...tied]);
  for (const page of [1, 2]) {
    const result = await (await list(query + '&area=FLOOR&status=OPEN&limit=1&page=' + page)).json();
    expect(result).toMatchObject({ notes: [{ id: tied[page - 1] }], hasMore: page === 1 });
  }
  expect((await (await list('?status=RESOLVED')).json()).notes).toEqual([]);
});

it('rejects invalid dates, reversed ranges, unknown filters and out-of-bounds pages', async () => {
  actor = owner;
  for (const filter of ['from=2026-02-29','from=2026-01-02&to=2026-01-01','status=DONE','area=BAR','area=BAR&area=FLOOR','limit=51','page=0']) {
    expect((await list('?' + filter)).status).toBe(400);
  }
});

it('prevents browser roles from accessing the table or invoking privileged functions', async () => {
  for (const role of ['anon', 'authenticated']) {
    await db.exec('RESET ROLE; SET ROLE ' + role);
    await expect(db.query('SELECT * FROM staff_handover_notes')).rejects.toThrow('permission denied');
    await expect(db.query("SELECT rpc_write_handover(NULL,NULL,'CREATE')")).rejects.toThrow('permission denied');
    await expect(db.query('SELECT rpc_list_handovers(NULL,NULL,NULL,NULL,NULL,NULL,1,20)')).rejects.toThrow('permission denied');
  }
});

it('returns a generic error if the database cannot execute the handover query', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await db.exec(`BEGIN; RESET ROLE;
      REVOKE EXECUTE ON FUNCTION rpc_list_handovers(uuid,uuid,text,text,date,date,integer,integer) FROM service_role;
      SET ROLE service_role`);
    const response = await list();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'An unexpected server error occurred. Please try again.' });
  } finally {
    log.mockRestore();
    await db.exec('ROLLBACK');
  }
});
