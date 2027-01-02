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
  '00047_staff_role_permissions_guard.sql',
  // Re-run to verify idempotency.
  '00047_staff_role_permissions_guard.sql',
];

async function setupSchema(db: Db) {
  await db.exec(BOOTSTRAP);
  for (const file of MIGRATIONS) {
    await db.exec(readFileSync(path.resolve(__dirname, '../../supabase/migrations', file), 'utf8'));
  }
}

async function seedRestaurant(db: Db) {
  const restaurantId: string = (
    await one(
      db,
      "INSERT INTO restaurants (slug, name, address, phone) VALUES ($1, 'RBAC Bistro', 'Main St', '9999999999') RETURNING id",
      [randomUUID()]
    )
  ).id;

  const createMember = async (role: 'OWNER' | 'MANAGER' | 'WAITER' | 'KITCHEN') => {
    const userId = randomUUID();
    await rows(db, 'INSERT INTO auth.users (id) VALUES ($1)', [userId]);
    await rows(db, "INSERT INTO profiles (id, full_name) VALUES ($1, 'Staff')", [userId]);
    const memberId: string = (
      await one(
        db,
        `INSERT INTO restaurant_members (restaurant_id, user_id, role, status, permissions)
         VALUES ($1, $2, $3, 'ACTIVE', '[]'::jsonb) RETURNING id`,
        [restaurantId, userId, role]
      )
    ).id;
    return { userId, memberId };
  };

  return { restaurantId, createMember };
}

function updateMemberRpc(
  db: Db,
  params: {
    restaurantId: string;
    actorUserId: string;
    actorMemberId: string;
    targetMemberId: string;
    targetUserId: string;
    role?: string | null;
    permissions?: string[] | null;
    status?: string | null;
    expectedVersion?: number | null;
  }
) {
  return rpc(db, 'rpc_update_staff_member', [
    params.restaurantId,
    params.actorUserId,
    params.actorMemberId,
    params.targetMemberId,
    params.targetUserId,
    null,
    params.role ?? null,
    null,
    false,
    null,
    false,
    params.permissions ? JSON.stringify(params.permissions) : null,
    params.status ?? null,
    JSON.stringify({}),
    null,
    params.expectedVersion ?? null,
  ]);
}

const db = new PGlite({ extensions: { pgcrypto } });
let tenantA: Awaited<ReturnType<typeof seedRestaurant>>;
let tenantB: Awaited<ReturnType<typeof seedRestaurant>>;

beforeAll(async () => {
  await setupSchema(db);
  tenantA = await seedRestaurant(db);
  tenantB = await seedRestaurant(db);
}, 60_000);

afterAll(() => db.close());

describe('00047_staff_role_permissions_guard SQL integration', () => {
  it('protects the last active owner from demotion, suspension, or revocation', async () => {
    const owner1 = await tenantA.createMember('OWNER');

    await expect(
      updateMemberRpc(db, {
        restaurantId: tenantA.restaurantId,
        actorUserId: owner1.userId,
        actorMemberId: owner1.memberId,
        targetMemberId: owner1.memberId,
        targetUserId: owner1.userId,
        role: 'MANAGER',
      })
    ).rejects.toThrow('RESTRO_ERR:409:Cannot remove, suspend, or demote the last active owner');

    await expect(
      updateMemberRpc(db, {
        restaurantId: tenantA.restaurantId,
        actorUserId: owner1.userId,
        actorMemberId: owner1.memberId,
        targetMemberId: owner1.memberId,
        targetUserId: owner1.userId,
        status: 'SUSPENDED',
      })
    ).rejects.toThrow('RESTRO_ERR:409:Cannot remove, suspend, or demote the last active owner');

    // Adding a second active owner allows demoting the first.
    const owner2 = await tenantA.createMember('OWNER');
    const demoted = await updateMemberRpc(db, {
      restaurantId: tenantA.restaurantId,
      actorUserId: owner2.userId,
      actorMemberId: owner2.memberId,
      targetMemberId: owner1.memberId,
      targetUserId: owner1.userId,
      role: 'MANAGER',
      expectedVersion: 1,
    });
    expect(demoted.role).toBe('MANAGER');
    expect(demoted.permissions_version).toBe(2);
  });

  it('records versioned before/after audit events and enforces optimistic concurrency', async () => {
    const owner = await tenantA.createMember('OWNER');
    const waiter = await tenantA.createMember('WAITER');

    const updated = await updateMemberRpc(db, {
      restaurantId: tenantA.restaurantId,
      actorUserId: owner.userId,
      actorMemberId: owner.memberId,
      targetMemberId: waiter.memberId,
      targetUserId: waiter.userId,
      permissions: ['INVENTORY_VIEW', 'RECEIPTS_VIEW'],
      expectedVersion: 1,
    });
    expect(updated.permissions_version).toBe(2);

    // Stale expected version must fail with 409.
    await expect(
      updateMemberRpc(db, {
        restaurantId: tenantA.restaurantId,
        actorUserId: owner.userId,
        actorMemberId: owner.memberId,
        targetMemberId: waiter.memberId,
        targetUserId: waiter.userId,
        role: 'KITCHEN',
        expectedVersion: 1,
      })
    ).rejects.toThrow('RESTRO_ERR:409:');

    const audit = await one(
      db,
      `SELECT action, actor_user_id, entity_id, metadata
       FROM staff_audit_logs
       WHERE restaurant_id = $1 AND entity_id = $2
       ORDER BY created_at DESC LIMIT 1`,
      [tenantA.restaurantId, waiter.memberId]
    );
    expect(audit.action).toBe('STAFF_ROLE_PERMISSIONS_UPDATED');
    expect(audit.actor_user_id).toBe(owner.userId);
    expect(audit.metadata).toMatchObject({
      targetMemberId: waiter.memberId,
      previousRole: 'WAITER',
      role: 'WAITER',
      previousPermissions: [],
      permissions: ['INVENTORY_VIEW', 'RECEIPTS_VIEW'],
      previousVersion: 1,
      permissionsVersion: 2,
    });
  });

  it('isolates tenants and revokes RPC execution from anon and authenticated roles', async () => {
    const ownerB = await tenantB.createMember('OWNER');
    const waiterA = await tenantA.createMember('WAITER');

    await expect(
      updateMemberRpc(db, {
        restaurantId: tenantB.restaurantId,
        actorUserId: ownerB.userId,
        actorMemberId: ownerB.memberId,
        targetMemberId: waiterA.memberId,
        targetUserId: waiterA.userId,
        role: 'KITCHEN',
      })
    ).rejects.toThrow('RESTRO_ERR:404:Staff member not found.');

    await expect(
      db.exec(
        `SET ROLE authenticated; SELECT public.rpc_update_staff_member(
          '00000000-0000-0000-0000-000000000000'::uuid,
          '00000000-0000-0000-0000-000000000000'::uuid,
          '00000000-0000-0000-0000-000000000000'::uuid,
          '00000000-0000-0000-0000-000000000000'::uuid,
          '00000000-0000-0000-0000-000000000000'::uuid,
          NULL, 'OWNER'::member_role, NULL, false, NULL, false, '[]'::jsonb, NULL, '{}'::jsonb, NULL, NULL
        );`
      )
    ).rejects.toThrow(/permission denied/);
    await db.exec('RESET ROLE;');
  });
});
