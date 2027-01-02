import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActiveMembershipContext } from '@/lib/auth/session';
import { DomainError } from '@/lib/errors';
import { type Fixtures, type Json, one, rows, seed, setupSchema } from '../sql/setup';

const mocks = vi.hoisted(() => ({
  db: vi.fn(),
  requireRestaurantAccess: vi.fn(),
}));

vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  requireSupabaseDb: mocks.db,
  getSupabaseDb: mocks.db,
}));

vi.mock('@/lib/auth/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/session')>()),
  requireRestaurantAccess: mocks.requireRestaurantAccess,
}));

import {
  archiveMenuItem,
  createMenuItem,
  listMenuItemVersions,
  listRestaurantMenuHistory,
  restoreMenuItemVersion,
  updateMenuItem,
} from '@/services/menu';
import { GET as getMenuHistory } from '@/app/api/admin/menu/versions/route';
import {
  GET as getItemVersions,
  POST as restoreItemVersion,
} from '@/app/api/admin/menu/[itemId]/versions/route';

const pg = new PGlite({ extensions: { pgcrypto } });
let fx: Fixtures;
let categoryId: string;
let managerActor: ActiveMembershipContext;

function createPgliteSupabaseShim() {
  const settle = async (run: () => Promise<Json>) => {
    try {
      return { data: await run(), error: null };
    } catch (error) {
      return { data: null, error };
    }
  };

  return {
    from: (table: string) => {
      const state = {
        columns: '*',
        where: [] as string[],
        params: [] as unknown[],
        orderBy: [] as string[],
        limitVal: undefined as number | undefined,
      };
      const buildWhere = () => (state.where.length > 0 ? ` WHERE ${state.where.join(' AND ')}` : '');
      const buildOrder = () => (state.orderBy.length > 0 ? ` ORDER BY ${state.orderBy.join(', ')}` : '');
      const buildLimit = () => (state.limitVal !== undefined ? ` LIMIT ${state.limitVal}` : '');

      const query = {
        eq: (c: string, v: unknown) => (state.where.push(`${c} = $${state.params.push(v)}`), query),
        is: (c: string, v: null) => (state.where.push(`${c} IS ${v === null ? 'NULL' : 'NOT NULL'}`), query),
        in: (c: string, vals: unknown[]) => (state.where.push(`${c} = ANY($${state.params.push(vals)})`), query),
        order: (c: string, opts?: { ascending?: boolean }) => {
          state.orderBy.push(`${c} ${opts?.ascending === false ? 'DESC' : 'ASC'}`);
          return query;
        },
        limit: (n: number) => {
          state.limitVal = n;
          return query;
        },
        maybeSingle: () =>
          settle(async () => (await one(pg, `SELECT ${state.columns} FROM ${table}${buildWhere()}${buildOrder()} LIMIT 1`, state.params)) ?? null),
        single: () =>
          settle(async () => await one(pg, `SELECT ${state.columns} FROM ${table}${buildWhere()}${buildOrder()} LIMIT 1`, state.params)),
        returns: () =>
          settle(async () => await rows(pg, `SELECT ${state.columns} FROM ${table}${buildWhere()}${buildOrder()}${buildLimit()}`, state.params)),
      };

      return {
        select: (columns = '*') => {
          state.columns = columns;
          return query;
        },
        insert: (row: Record<string, unknown>) =>
          settle(() =>
            rows(
              pg,
              `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
              Object.values(row)
            )
          ),
        update: (patch: Record<string, unknown>) => {
          const updateWhere: string[] = [];
          const updateParams: unknown[] = Object.values(patch);
          const sets = Object.keys(patch)
            .map((k, i) => `${k} = $${i + 1}`)
            .join(', ');
          const updateChain = {
            eq: (c: string, v: unknown) => (updateWhere.push(`${c} = $${updateParams.push(v)}`), updateChain),
            select: (cols = '*') => ({
              single: () =>
                settle(async () =>
                  await one(
                    pg,
                    `UPDATE ${table} SET ${sets} WHERE ${updateWhere.join(' AND ')} RETURNING ${cols}`,
                    updateParams
                  )
                ),
            }),
            then: (resolve: (val: unknown) => void, reject: (err: unknown) => void) =>
              settle(() =>
                rows(pg, `UPDATE ${table} SET ${sets} WHERE ${updateWhere.join(' AND ')}`, updateParams)
              ).then(resolve, reject),
          };
          return updateChain;
        },
      };
    },
    rpc: (fn: string, params: Record<string, unknown>) =>
      settle(async () => {
        const args = Object.keys(params)
          .map((name, i) => `${name} => $${i + 1}`)
          .join(', ');
        const values = Object.entries(params).map(([name, v]) =>
          name === 'p_customizations' ? JSON.stringify(v) : v
        );
        return (await one(pg, `SELECT public.${fn}(${args}) AS result`, values)).result;
      }),
  };
}

beforeAll(async () => {
  await setupSchema(pg);
  await pg.exec(
    readFileSync(
      path.resolve(__dirname, '../../supabase/migrations/00017_scheduled_menu_availability.sql'),
      'utf8'
    )
  );
  fx = await seed(pg);
  await pg.query(
    "UPDATE profiles SET full_name = 'Aarav Manager' WHERE id = $1",
    [fx.userId]
  );
  categoryId = (
    await one(
      pg,
      "INSERT INTO menu_categories (restaurant_id, name, display_order) VALUES ($1, 'Mains', 1) RETURNING id",
      [fx.restaurantId]
    )
  ).id as string;

  mocks.db.mockImplementation(() => createPgliteSupabaseShim());
  managerActor = {
    memberId: fx.memberId,
    restaurantId: fx.restaurantId,
    restaurantSlug: 'spice-route',
    restaurantName: 'Spice Route',
    userId: fx.userId,
    fullName: 'Aarav Manager',
    email: 'owner@spiceroute.test',
    role: 'MANAGER',
    status: 'ACTIVE',
    permissions: ['MENU_MANAGE'],
    authMethod: 'SUPABASE',
  };
}, 60000);

afterAll(async () => {
  await pg.close();
});

describe('menu version history & rollback', () => {
  it('records versions across create, edit, availability toggle, and archive, restores cleanly, blocks concurrent overwrites, and preserves order snapshots', async () => {
    // 1. Create dish -> v1
    const created = await createMenuItem(managerActor, {
      categoryId,
      name: 'Butter Chicken',
      description: 'Classic tomato gravy',
      pricePaise: 32000,
      dietaryType: 'NON_VEG',
      prepTimeMinutes: 20,
      isAvailable: true,
      isPopular: false,
      isRecommended: false,
      customizations: [],
    });

    // Place a historical order capturing v1 price snapshot (32000 paise).
    const orderId = await fx.order();
    await pg.query(
      `INSERT INTO order_items (restaurant_id, order_id, menu_item_id, item_name_snapshot, quantity, unit_price_snapshot_paise, customization_snapshot, total_price_paise)
       VALUES ($1, $2, $3, 'Butter Chicken', 1, 32000, '[]'::jsonb, 32000)`,
      [fx.restaurantId, orderId, created.id]
    );

    // 2. Edit price -> v2
    await updateMenuItem(managerActor, created.id, { pricePaise: 45000, name: 'Butter Chicken Deluxe' });
    // 3. Availability change -> v3
    await updateMenuItem(managerActor, created.id, { isAvailable: false });
    // 4. Archive -> v4
    await archiveMenuItem(managerActor, created.id);

    const history = await listMenuItemVersions(fx.restaurantId, created.id);
    expect(history.versions.map((v) => v.action)).toEqual(['DELETE', 'AVAILABILITY', 'UPDATE', 'CREATE']);
    expect(history.versions[3].after.pricePaise).toBe(32000);
    expect(history.versions[2].before?.pricePaise).toBe(32000);
    expect(history.versions[2].after.pricePaise).toBe(45000);
    expect(history.versions[2].actorName).toBe('Aarav Manager');

    const v1 = history.versions[3];
    const v2 = history.versions[2];

    // Concurrent overwrite protection: reject stale expectedLatestVersionId
    await expect(
      restoreMenuItemVersion(managerActor, created.id, {
        versionId: v1.id,
        expectedLatestVersionId: v2.id,
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    // Restore archived item back to v1 using current latestVersionId & updatedAt
    const restored = await restoreMenuItemVersion(managerActor, created.id, {
      versionId: v1.id,
      expectedLatestVersionId: history.latestVersionId!,
      expectedUpdatedAt: history.currentUpdatedAt!,
    });
    expect(restored.item.name).toBe('Butter Chicken');
    expect(restored.item.pricePaise).toBe(32000);
    expect(restored.item.isAvailable).toBe(true);
    expect(restored.restoredFromVersionNumber).toBe(1);

    // Verify new RESTORE audit log entry + historical order_items pricing intact
    const afterHistory = await listMenuItemVersions(fx.restaurantId, created.id);
    expect(afterHistory.versions[0].action).toBe('RESTORE');
    expect(afterHistory.versions[0].restoredFromVersionNumber).toBe(1);

    const historicalOrderItem = await one(
      pg,
      'SELECT item_name_snapshot, unit_price_snapshot_paise FROM order_items WHERE order_id = $1',
      [orderId]
    );
    expect(historicalOrderItem).toEqual({
      item_name_snapshot: 'Butter Chicken',
      unit_price_snapshot_paise: 32000,
    });

    // Restaurant-level history endpoint returns entries scoped to actor restaurant
    mocks.requireRestaurantAccess.mockResolvedValue(managerActor);
    const listRes = await getMenuHistory(new Request('http://localhost/api/admin/menu/versions?limit=20'));
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.entries.length).toBeGreaterThanOrEqual(5);
    const directHistory = await listRestaurantMenuHistory(fx.restaurantId, { limit: 20 });
    expect(directHistory.entries.length).toBe(listJson.entries.length);

    const itemRes = await getItemVersions(
      new Request(`http://localhost/api/admin/menu/${created.id}/versions`),
      { params: Promise.resolve({ itemId: created.id }) }
    );
    expect(itemRes.status).toBe(200);

    // Cross-restaurant tenant isolation: outsider sees 404
    mocks.requireRestaurantAccess.mockResolvedValue({ ...managerActor, restaurantId: fx.otherRestaurantId });
    const outsiderRes = await getItemVersions(
      new Request(`http://localhost/api/admin/menu/${created.id}/versions`),
      { params: Promise.resolve({ itemId: created.id }) }
    );
    expect(outsiderRes.status).toBe(404);
  });

  it('enforces auth and manager/owner MENU_MANAGE permissions on version endpoints', async () => {
    mocks.requireRestaurantAccess.mockRejectedValueOnce(new DomainError('Authentication required.', 401));
    const unauth = await getMenuHistory(new Request('http://localhost/api/admin/menu/versions'));
    expect(unauth.status).toBe(401);

    mocks.requireRestaurantAccess.mockRejectedValueOnce(new DomainError('Insufficient permissions.', 403));
    const forbidden = await restoreItemVersion(
      new Request('http://localhost/api/admin/menu/00000000-0000-4000-8000-000000000001/versions', {
        method: 'POST',
        body: JSON.stringify({ versionId: '00000000-0000-4000-8000-000000000002' }),
      }),
      { params: Promise.resolve({ itemId: '00000000-0000-4000-8000-000000000001' }) }
    );
    expect(forbidden.status).toBe(403);
  });
});
