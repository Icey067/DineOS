import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PATCH } from '@/app/api/restaurants/opening-exceptions/route';
import { AuthError } from '@/lib/auth/session';
import { buildRestaurant, buildStaffMember } from '../fixtures/factories';

const mocks = vi.hoisted(() => ({ access: vi.fn(), rpc: vi.fn() }));
vi.mock('@/lib/auth/session', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/auth/session')>(),
  requireRestaurantAccess: mocks.access,
}));
vi.mock('@/lib/db', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/db')>(),
  requireSupabaseDb: () => ({ rpc: mocks.rpc }),
}));

const restaurant = buildRestaurant();
const member = buildStaffMember({ role: 'MANAGER' });
const input = { date: '2035-06-01', timezone: restaurant.timezone, previous: null, window: 'closed' };
const patch = (payload: unknown) => PATCH(new Request('http://localhost/api/restaurants/opening-exceptions', {
  method: 'PATCH',
  body: JSON.stringify(payload),
}));

beforeEach(() => {
  mocks.access.mockResolvedValue({
    role: member.role, memberId: member.id, userId: member.user_id, restaurantId: member.restaurant_id,
  });
  mocks.rpc.mockResolvedValue({
    data: { ...restaurant.opening_hours, [input.date]: 'closed' }, error: null,
  });
});

describe('opening exception settings', () => {
  it('takes the actor and restaurant from the authenticated membership', async () => {
    const res = await patch(input);
    expect(res.status).toBe(200);
    expect(mocks.access).toHaveBeenCalledWith(['OWNER', 'MANAGER']);
    expect(mocks.rpc).toHaveBeenCalledWith('rpc_update_opening_exception', {
      p_restaurant_id: member.restaurant_id, p_actor_member_id: member.id, p_actor_user_id: member.user_id,
      p_date: input.date, p_zone: input.timezone, p_previous: null, p_window: 'closed', p_ip: null,
    });
    expect(await res.json()).toEqual({ openingHours: { ...restaurant.opening_hours, [input.date]: 'closed' } });
  });

  it('denies unauthorised users before accessing data', async () => {
    mocks.access.mockRejectedValue(new AuthError('Denied', 403));
    expect((await patch(input)).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { date: '2035-02-29' },
    { date: 'invalid', window: '10:00-14:00' },
    { timezone: 'Invalid/Timezone' },
    { timezone: '+05:30' },
    { window: '09:00-09:00' },
    { window: '22:00-03:00' },
    { window: '09:00-24:00' },
    { window: '9:00-12:00' },
    { window: null },
    { date: '2035-03-11', timezone: 'America/New_York', window: '02:30-04:00' },
    { restaurantId: buildRestaurant({}, 2).id },
  ])('rejects invalid or cross-tenant payloads %j', async change => {
    expect((await patch({ ...input, ...change })).status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('reports a competing exception as a conflict', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'RESTRO_ERR:409:Opening hours changed.' } });
    expect((await patch(input)).status).toBe(409);
  });
});
