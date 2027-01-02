import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one, rows, rpc, type Db } from './setup';

const BOOTSTRAP = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
END $$;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id UUID PRIMARY KEY, email TEXT, raw_user_meta_data JSONB);
CREATE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql
  AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
CREATE SCHEMA storage;
CREATE TABLE storage.buckets (id TEXT PRIMARY KEY, name TEXT, public BOOLEAN,
  file_size_limit BIGINT, allowed_mime_types TEXT[]);
CREATE TABLE storage.objects (id UUID, bucket_id TEXT, name TEXT, owner UUID);
`;

const MIGRATIONS = [
  '00002_restroos_production_schema_and_rls.sql',
  '00003_supabase_rpc_functions.sql',
  '00008_reservations_waitlist.sql',
  '00015_staff_audit_logs_owner_read.sql',
  '00034_table_qr_lifecycle.sql',
  '00037_table_availability.sql',
  // Re-run to verify migration idempotency.
  '00037_table_availability.sql',
];

interface TenantSeed {
  restaurantId: string;
  slug: string;
  managerUserId: string;
  managerMemberId: string;
  waiterUserId: string;
  waiterMemberId: string;
  tableId: string;
  qrToken: string;
}

async function seedTenant(targetDb: Db, label: string): Promise<TenantSeed> {
  const slug = `avail-test-${label}-${randomUUID().slice(0, 8)}`;
  const restaurantId = (
    await one(
      targetDb,
      `INSERT INTO public.restaurants (slug, name, address, phone, is_active)
       VALUES ($1, $2, '123 Test St', '9999999999', true) RETURNING id`,
      [slug, `Restaurant ${label}`]
    )
  ).id as string;

  const createMember = async (role: 'MANAGER' | 'WAITER', permissions: string[] = []) => {
    const userId = randomUUID();
    await rows(targetDb, 'INSERT INTO auth.users (id) VALUES ($1)', [userId]);
    await rows(targetDb, 'INSERT INTO public.profiles (id, full_name) VALUES ($1, $2)', [
      userId,
      `${label} ${role}`,
    ]);
    const memberId = (
      await one(
        targetDb,
        `INSERT INTO public.restaurant_members (restaurant_id, user_id, role, status, permissions)
         VALUES ($1, $2, $3::member_role, 'ACTIVE', $4::jsonb) RETURNING id`,
        [restaurantId, userId, role, JSON.stringify(permissions)]
      )
    ).id as string;
    return { userId, memberId };
  };

  const manager = await createMember('MANAGER');
  const waiter = await createMember('WAITER');
  const qrToken = `tok_${label}_${randomUUID().replaceAll('-', '')}`;
  const tableId = (
    await one(
      targetDb,
      `INSERT INTO public.restaurant_tables (restaurant_id, table_number, section, capacity, qr_token, is_active)
       VALUES ($1, $2, 'Main', 4, $3, true) RETURNING id`,
      [restaurantId, `T-${label}`, qrToken]
    )
  ).id as string;

  return {
    restaurantId,
    slug,
    managerUserId: manager.userId,
    managerMemberId: manager.memberId,
    waiterUserId: waiter.userId,
    waiterMemberId: waiter.memberId,
    tableId,
    qrToken,
  };
}

const db = new PGlite({ extensions: { pgcrypto } });
let tenantA: TenantSeed;
let tenantB: TenantSeed;

beforeAll(async () => {
  await db.exec(BOOTSTRAP);
  for (const file of MIGRATIONS) {
    await db.exec(readFileSync(path.resolve(__dirname, '../../supabase/migrations', file), 'utf8'));
  }
  tenantA = await seedTenant(db, 'a');
  tenantB = await seedTenant(db, 'b');
}, 60_000);

afterAll(async () => {
  await db.close();
});

function setAvailability(
  tenant: TenantSeed,
  status: string,
  reason: string | null,
  actor: { userId: string; memberId: string } = {
    userId: tenant.managerUserId,
    memberId: tenant.managerMemberId,
  },
  restaurantId = tenant.restaurantId,
  tableId = tenant.tableId
) {
  return rpc(db, 'rpc_set_table_availability', [
    restaurantId,
    actor.userId,
    actor.memberId,
    tableId,
    status,
    reason,
    null,
  ]);
}

describe('00037_table_availability (PGlite)', () => {
  it('defaults existing tables to in service', async () => {
    const table = await one(
      db,
      'SELECT availability_status, out_of_service_reason FROM public.restaurant_tables WHERE id = $1',
      [tenantA.tableId]
    );
    expect(table.availability_status).toBe('IN_SERVICE');
    expect(table.out_of_service_reason).toBeNull();
  });

  it('requires a reason and an authorised role', async () => {
    await expect(setAvailability(tenantA, 'OUT_OF_SERVICE', '  ')).rejects.toThrow(
      /reason is required/
    );
    await expect(
      setAvailability(tenantA, 'OUT_OF_SERVICE', 'Cleaning', {
        userId: tenantA.waiterUserId,
        memberId: tenantA.waiterMemberId,
      })
    ).rejects.toThrow(/Not authorized/);
  });

  it('records who changed the state, when and why, with an audit row', async () => {
    const updated = await setAvailability(tenantA, 'OUT_OF_SERVICE', 'Broken chair leg');
    expect(updated.availability_status).toBe('OUT_OF_SERVICE');
    expect(updated.out_of_service_reason).toBe('Broken chair leg');
    expect(updated.availability_changed_by).toBe(tenantA.managerUserId);
    expect(updated.availability_changed_by_member_id).toBe(tenantA.managerMemberId);
    expect(updated.availability_changed_at).toBeTruthy();

    const audit = await one(
      db,
      `SELECT action, actor_user_id, metadata FROM public.staff_audit_logs
       WHERE restaurant_id = $1 AND entity_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [tenantA.restaurantId, tenantA.tableId]
    );
    expect(audit.action).toBe('TABLE_OUT_OF_SERVICE');
    expect(audit.actor_user_id).toBe(tenantA.managerUserId);
    expect(audit.metadata.reason).toBe('Broken chair leg');
  });

  it('blocks new sessions, QR starts and booking assignment while out of service', async () => {
    await expect(
      rows(
        db,
        `INSERT INTO public.table_sessions (restaurant_id, table_id, status)
         VALUES ($1, $2, 'ACTIVE')`,
        [tenantA.restaurantId, tenantA.tableId]
      )
    ).rejects.toThrow(/temporarily out of service/);

    await expect(
      rpc(db, 'rpc_resolve_table_qr_session', [tenantA.slug, tenantA.qrToken, null, 'guest-1', 'Diner'])
    ).rejects.toThrow(/temporarily out of service/);

    await expect(
      rows(
        db,
        `INSERT INTO public.floor_bookings
           (restaurant_id, kind, status, guest_name, party_size, table_id, starts_at, duration_minutes)
         VALUES ($1, 'RESERVATION', 'PENDING', 'Guest', 2, $2, now() + interval '1 day', 60)`,
        [tenantA.restaurantId, tenantA.tableId]
      )
    ).rejects.toThrow(/temporarily out of service/);
  });

  it('refuses cross tenant changes', async () => {
    await expect(
      setAvailability(
        tenantB,
        'OUT_OF_SERVICE',
        'Cleaning',
        { userId: tenantB.managerUserId, memberId: tenantB.managerMemberId },
        tenantB.restaurantId,
        tenantA.tableId
      )
    ).rejects.toThrow(/Table not found/);
  });

  it('restores the table to service and allows sessions again', async () => {
    const updated = await setAvailability(tenantA, 'IN_SERVICE', null);
    expect(updated.availability_status).toBe('IN_SERVICE');
    expect(updated.out_of_service_reason).toBeNull();
    expect(updated.availability_changed_by).toBe(tenantA.managerUserId);

    const session = await one(
      db,
      `INSERT INTO public.table_sessions (restaurant_id, table_id, status)
       VALUES ($1, $2, 'ACTIVE') RETURNING id, status`,
      [tenantA.restaurantId, tenantA.tableId]
    );
    expect(session.status).toBe('ACTIVE');
  });

  it('does not alter an active session when marking out of service is attempted', async () => {
    await expect(setAvailability(tenantA, 'OUT_OF_SERVICE', 'Cleaning')).rejects.toThrow(
      /Close or transfer the active dining session/
    );

    const table = await one(
      db,
      'SELECT availability_status FROM public.restaurant_tables WHERE id = $1',
      [tenantA.tableId]
    );
    expect(table.availability_status).toBe('IN_SERVICE');

    const sessions = await rows(
      db,
      `SELECT status FROM public.table_sessions
       WHERE table_id = $1 AND restaurant_id = $2`,
      [tenantA.tableId, tenantA.restaurantId]
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0].status).toBe('ACTIVE');
  });

  it('blocks activating an existing session by changing only its status', async () => {
    await setAvailability(tenantB, 'OUT_OF_SERVICE', 'Deep cleaning');

    const session = await one(
      db,
      `INSERT INTO public.table_sessions (restaurant_id, table_id, status)
       VALUES ($1, $2, 'CLOSED') RETURNING id, status`,
      [tenantB.restaurantId, tenantB.tableId]
    );
    expect(session.status).toBe('CLOSED');

    await expect(
      rows(db, `UPDATE public.table_sessions SET status = 'ACTIVE' WHERE id = $1`, [session.id])
    ).rejects.toThrow(/temporarily out of service/);

    const after = await one(db, 'SELECT status FROM public.table_sessions WHERE id = $1', [
      session.id,
    ]);
    expect(after.status).toBe('CLOSED');

    await setAvailability(tenantB, 'IN_SERVICE', null);
  });

    it('blocks moving an active session onto an out of service table', async () => {
      const spareTable = await one(
        db,
        `INSERT INTO public.restaurant_tables
           (restaurant_id, table_number, section, capacity, qr_token, is_active)
         VALUES ($1, 'T-b-spare', 'Main', 4, $2, true)
         RETURNING id`,
        [tenantB.restaurantId, `tok_b_spare_${randomUUID().replaceAll('-', '')}`]
      );
      const session = await one(
        db,
        `INSERT INTO public.table_sessions (restaurant_id, table_id, status)
         VALUES ($1, $2, 'ACTIVE') RETURNING id, table_id`,
        [tenantB.restaurantId, spareTable.id]
      );
      expect(session.table_id).toBe(spareTable.id);
  
      await setAvailability(tenantB, 'OUT_OF_SERVICE', 'Deep cleaning');
  
      await expect(
        rows(db, `UPDATE public.table_sessions SET table_id = $1 WHERE id = $2`, [
          tenantB.tableId,
          session.id,
        ])
      ).rejects.toThrow(/temporarily out of service/);
  
      const after = await one(db, 'SELECT table_id FROM public.table_sessions WHERE id = $1', [
        session.id,
      ]);
      expect(after.table_id).toBe(spareTable.id);
  
      await setAvailability(tenantB, 'IN_SERVICE', null);
    });
  
  it('blocks reactivating a booking by changing only its status', async () => {
    await setAvailability(tenantB, 'OUT_OF_SERVICE', 'Deep cleaning');
    const booking = await one(
      db,
      `INSERT INTO public.floor_bookings
         (restaurant_id, kind, status, guest_name, party_size, table_id, starts_at, duration_minutes)
        VALUES ($1, 'RESERVATION', 'CANCELLED', 'Guest B', 2, $2, now() + interval '1 day', 60)
       RETURNING id, status`,
      [tenantB.restaurantId, tenantB.tableId]
    );
    expect(booking.status).toBe('CANCELLED');

    await expect(
      rows(db, `UPDATE public.floor_bookings SET status = 'PENDING' WHERE id = $1`, [booking.id])
    ).rejects.toThrow(/temporarily out of service/);

    const after = await one(db, 'SELECT status FROM public.floor_bookings WHERE id = $1', [
      booking.id,
    ]);
    expect(after.status).toBe('CANCELLED');

    await setAvailability(tenantB, 'IN_SERVICE', null);
  });

it('blocks confirming an existing booking by changing only its status', async () => {
  const booking = await one(
    db,
    `INSERT INTO public.floor_bookings
      (restaurant_id, kind, status, guest_name, party_size, table_id, starts_at, duration_minutes)
     VALUES ($1, 'RESERVATION', 'PENDING', 'Guest', 2, $2, now() + interval '1 day', 90)
     RETURNING id, status`,
    [tenantB.restaurantId, tenantB.tableId]
  );
  expect(booking.status).toBe('PENDING');

  await setAvailability(tenantB, 'OUT_OF_SERVICE', 'Maintenance');

  await expect(
    rows(db, `UPDATE public.floor_bookings SET status = 'CONFIRMED' WHERE id = $1`, [booking.id])
  ).rejects.toThrow(/temporarily out of service/);

  const after = await one(db, 'SELECT status FROM public.floor_bookings WHERE id = $1', [
    booking.id,
  ]);
  expect(after.status).toBe('PENDING');

  await setAvailability(tenantB, 'IN_SERVICE', null);
});

it('keeps availability history when the actor is cleared', async () => {
  await setAvailability(tenantB, 'OUT_OF_SERVICE', 'Maintenance');

  const updated = await one(
    db,
    `UPDATE public.restaurant_tables
     SET availability_changed_by = NULL
     WHERE id = $1
     RETURNING availability_status, out_of_service_reason, availability_changed_at, availability_changed_by`,
    [tenantB.tableId]
  );
  expect(updated.availability_status).toBe('OUT_OF_SERVICE');
  expect(updated.out_of_service_reason).toBe('Maintenance');
  expect(updated.availability_changed_at).not.toBeNull();
  expect(updated.availability_changed_by).toBeNull();

  await setAvailability(tenantB, 'IN_SERVICE', null);
});
});
