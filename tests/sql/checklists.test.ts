import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { describe, expect, it } from 'vitest';
import { buildRestaurant, buildStaffMember, fixtureId } from '../fixtures/factories';
import { rows, rpc, setupSchema, type Db } from './setup';

const owner = buildStaffMember();
const otherRestaurantOwner = buildStaffMember({}, 2);
const manager = buildStaffMember({
  role: 'MANAGER',
  id: fixtureId('member', 1, 2),
  user_id: fixtureId('profile', 1, 2),
});
const waiter = buildStaffMember({
  role: 'WAITER',
  id: fixtureId('member', 1, 3),
  user_id: fixtureId('profile', 1, 3),
});
const kitchen = buildStaffMember({
  role: 'KITCHEN',
  id: fixtureId('member', 1, 4),
  user_id: fixtureId('profile', 1, 4),
});
const suspended = buildStaffMember({
  role: 'WAITER',
  status: 'SUSPENDED',
  id: fixtureId('member', 1, 5),
  user_id: fixtureId('profile', 1, 5),
});

async function setupChecklists(db: Db) {
  await setupSchema(db);
  await db.exec(readFileSync('supabase/migrations/00049_staff_task_checklists.sql', 'utf8'));

  for (const r of [buildRestaurant({ timezone: 'Asia/Kolkata' }), buildRestaurant({}, 2)]) {
    await rows(
      db,
      'INSERT INTO restaurants(id, slug, name, address, phone, timezone) VALUES ($1,$2,$3,$4,$5,$6)',
      [r.id, r.slug, r.name, r.address, r.phone, r.timezone]
    );
  }

  for (const m of [owner, otherRestaurantOwner, manager, waiter, kitchen, suspended]) {
    await rows(db, 'INSERT INTO auth.users(id) VALUES ($1)', [m.user_id]);
    await rows(db, 'INSERT INTO profiles(id, full_name) VALUES ($1,$2)', [
      m.user_id,
      `Test ${m.role}`,
    ]);
    await rows(
      db,
      'INSERT INTO restaurant_members(id, restaurant_id, user_id, role, status) VALUES ($1,$2,$3,$4,$5)',
      [m.id, m.restaurant_id, m.user_id, m.role, m.status]
    );
  }
}

describe('staff task checklists SQL & RPCs', () => {
  it('supports template CRUD, assignment, task completion, and strict permission boundaries', async () => {
    const db = new PGlite({ extensions: { pgcrypto } });
    await setupChecklists(db);

    // Non-manager cannot create templates
    await expect(
      rpc(db, 'rpc_save_checklist_template', [
        waiter.restaurant_id,
        waiter.id,
        null,
        'Opening',
        '',
        'OPENING',
        true,
        JSON.stringify([{ title: 'Sweep floor', notes: '' }]),
      ])
    ).rejects.toThrow('Manager access required');

    // Manager creates template with two tasks
    const created = await rpc(db, 'rpc_save_checklist_template', [
      manager.restaurant_id,
      manager.id,
      null,
      'Morning Opening',
      'Before 9am',
      'OPENING',
      true,
      JSON.stringify([
        { title: 'Sanitize prep tables', notes: 'Use sanitizer A' },
        { title: 'Check fridge temps', notes: 'Below 4C' },
      ]),
    ]);
    expect(created.title).toBe('Morning Opening');
    expect(created.isActive).toBe(true);

    // Manager edits template
    const updated = await rpc(db, 'rpc_save_checklist_template', [
      manager.restaurant_id,
      manager.id,
      created.id,
      'Morning Opening v2',
      'Updated instructions',
      'OPENING',
      true,
      JSON.stringify([
        { title: 'Sanitize prep tables', notes: '' },
        { title: 'Check fridge temps', notes: '' },
      ]),
    ]);
    expect(updated.title).toBe('Morning Opening v2');

    // Cannot assign to suspended or cross-restaurant staff
    await expect(
      rpc(db, 'rpc_assign_checklist', [
        manager.restaurant_id,
        manager.id,
        created.id,
        suspended.id,
        '2027-01-01',
      ])
    ).rejects.toThrow('Active staff member not found');

    await expect(
      rpc(db, 'rpc_assign_checklist', [
        manager.restaurant_id,
        manager.id,
        created.id,
        otherRestaurantOwner.id,
        '2027-01-01',
      ])
    ).rejects.toThrow('Active staff member not found');

    // Assign to active waiter
    const assigned = await rpc(db, 'rpc_assign_checklist', [
      manager.restaurant_id,
      manager.id,
      created.id,
      waiter.id,
      '2027-01-01',
    ]);
    expect(assigned.status).toBe('PENDING');

    // Waiter sees their assignment; kitchen sees none
    const waiterList = await rpc(db, 'rpc_list_checklist_assignments', [
      waiter.restaurant_id,
      waiter.id,
      'MINE',
      null,
      null,
    ]);
    expect(waiterList.assignments).toHaveLength(1);
    const tasks = waiterList.assignments[0].tasks;
    expect(tasks).toHaveLength(2);

    const kitchenList = await rpc(db, 'rpc_list_checklist_assignments', [
      kitchen.restaurant_id,
      kitchen.id,
      'MINE',
      null,
      null,
    ]);
    expect(kitchenList.assignments).toHaveLength(0);

    // Kitchen cannot list all staff checklists
    await expect(
      rpc(db, 'rpc_list_checklist_assignments', [
        kitchen.restaurant_id,
        kitchen.id,
        'ALL',
        null,
        null,
      ])
    ).rejects.toThrow('Manager access required');

    // Kitchen cannot complete waiter's checklist task
    await expect(
      rpc(db, 'rpc_toggle_checklist_task', [
        kitchen.restaurant_id,
        kitchen.id,
        assigned.id,
        tasks[0].id,
        true,
      ])
    ).rejects.toThrow('only update tasks on checklists assigned to you');

    // Waiter completes task 1 -> assignment stays PENDING
    const t1 = await rpc(db, 'rpc_toggle_checklist_task', [
      waiter.restaurant_id,
      waiter.id,
      assigned.id,
      tasks[0].id,
      true,
    ]);
    expect(t1.isCompleted).toBe(true);
    expect(t1.completedAt).toBeTruthy();
    expect(t1.completedBy).toBe(waiter.id);
    expect(t1.assignmentStatus).toBe('PENDING');

    // Waiter completes task 2 -> assignment becomes COMPLETED
    const t2 = await rpc(db, 'rpc_toggle_checklist_task', [
      waiter.restaurant_id,
      waiter.id,
      assigned.id,
      tasks[1].id,
      true,
    ]);
    expect(t2.assignmentStatus).toBe('COMPLETED');
    expect(t2.assignmentCompletedAt).toBeTruthy();

    // Deactivated template cannot be assigned
    await rpc(db, 'rpc_save_checklist_template', [
      manager.restaurant_id,
      manager.id,
      created.id,
      null,
      null,
      null,
      false,
      null,
    ]);
    await expect(
      rpc(db, 'rpc_assign_checklist', [
        manager.restaurant_id,
        manager.id,
        created.id,
        waiter.id,
        '2027-01-02',
      ])
    ).rejects.toThrow('Deactivated checklist templates cannot be assigned');
  }, 15000);
});
