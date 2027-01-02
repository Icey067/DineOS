import { readFileSync } from 'node:fs';
import { buildRestaurant, buildStaffMember, fixtureId } from '../fixtures/factories';
import { type Db, rows, setupSchema } from './setup';

export const owner = buildStaffMember();
export const other = buildStaffMember({}, 2);
export const staff = [owner, other, ...(['MANAGER', 'WAITER', 'KITCHEN', 'CUSTOMER', 'WAITER'] as const)
  .map((role, i) => buildStaffMember({
    role, id: fixtureId('member', 1, i + 2), user_id: fixtureId('profile', 1, i + 2),
    status: i === 4 ? 'SUSPENDED' : 'ACTIVE',
  }))];
export const [, , manager, waiter, kitchen, customer, suspended] = staff;

export async function setupHandovers(db: Db) {
  await setupSchema(db);
  for (const file of ['00010_staff_shift_scheduling', '00044_staff_handover_notes']) {
    await db.exec(readFileSync(`supabase/migrations/${file}.sql`, 'utf8'));
  }
  for (const r of [buildRestaurant({ timezone: 'America/New_York' }), buildRestaurant({}, 2)]) {
    await rows(db, 'INSERT INTO restaurants(id, slug, name, address, phone, timezone) VALUES ($1,$2,$3,$4,$5,$6)',
      [r.id, r.slug, r.name, r.address, r.phone, r.timezone]);
  }
  for (const m of staff) {
    await rows(db, 'INSERT INTO auth.users(id) VALUES ($1)', [m.user_id]);
    await rows(db, 'INSERT INTO profiles(id, full_name) VALUES ($1,$2)', [m.user_id, 'Test ' + m.role]);
    await rows(db, 'INSERT INTO restaurant_members(id,restaurant_id,user_id,role,status) VALUES ($1,$2,$3,$4,$5)',
      [m.id, m.restaurant_id, m.user_id, m.role, m.status]);
  }
}
