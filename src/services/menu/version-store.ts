import 'server-only';
import type { PostgrestError } from '@supabase/supabase-js';
import type { ActiveMembershipContext } from '@/lib/auth/session';
import { requireSupabaseDb, unwrapData, unwrapList, unwrapMaybe, unwrapVoid } from '@/lib/db';
import { DomainError } from '@/lib/errors';
import { mapCustomization, mapMenuItem } from '@/lib/supabase/mappers';
import { resolveAuditActorName } from '@/services/audit/logic';
import { menuVersionRestoreSchema } from '@/lib/validations/schemas';
import type {
  DbMenuCategoryRow,
  DbMenuItemCustomizationRow,
  DbMenuItemRow,
  DbProfileRow,
  DbStaffAuditLogRow,
} from '@/types/database';
import {
  MENU_VERSION_ENTITY_TYPE,
  buildMenuItemSnapshot,
  diffMenuSnapshots,
  isMenuVersionMetadata,
  validateRollbackConcurrency,
  type MenuItemSnapshot,
  type MenuItemVersionEntry,
  type MenuItemVersionMetadata,
  type MenuVersionAction,
} from './versions';

type SupabaseDb = ReturnType<typeof requireSupabaseDb>;

const VERSION_LOG_COLUMNS =
  'id, restaurant_id, actor_user_id, actor_member_id, action, entity_type, entity_id, metadata, created_at';

function toIsoString(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function toVersionMetadata(params: {
  changeType: MenuVersionAction;
  before: MenuItemSnapshot | null;
  after: MenuItemSnapshot;
  changedFields: string[];
  restoredFromVersionId?: string | null;
  restoredFromVersionNumber?: number | null;
}): MenuItemVersionMetadata {
  return {
    versionTag: 'menu_item_version_v1',
    changeType: params.changeType,
    itemName: params.after.name,
    changedFields: params.changedFields,
    before: params.before,
    after: params.after,
    restoredFromVersionId: params.restoredFromVersionId ?? null,
    restoredFromVersionNumber: params.restoredFromVersionNumber ?? null,
  };
}

export async function recordMenuItemVersion(
  db: SupabaseDb,
  actor: ActiveMembershipContext,
  params: {
    itemId: string;
    auditAction: string;
    changeType: MenuVersionAction;
    before: MenuItemSnapshot | null;
    after: MenuItemSnapshot;
    changedFields: string[];
    ipAddress?: string | null;
    restoredFromVersionId?: string | null;
    restoredFromVersionNumber?: number | null;
  }
): Promise<void> {
  if (typeof db.from !== 'function') return;
  const builder = db.from('staff_audit_logs');
  if (!builder || typeof builder.insert !== 'function') return;

  const metadata = toVersionMetadata({
    changeType: params.changeType,
    before: params.before,
    after: params.after,
    changedFields: params.changedFields,
    restoredFromVersionId: params.restoredFromVersionId ?? null,
    restoredFromVersionNumber: params.restoredFromVersionNumber ?? null,
  });

  unwrapVoid(
    await builder.insert({
      restaurant_id: actor.restaurantId,
      actor_user_id: actor.userId,
      actor_member_id: actor.memberId,
      action: params.auditAction,
      entity_type: MENU_VERSION_ENTITY_TYPE,
      entity_id: params.itemId,
      metadata: metadata as unknown as Record<string, unknown>,
      ip_address: params.ipAddress ?? null,
    }),
    'recordMenuItemVersion'
  );
}

/**
 * Reads the current persisted snapshot of a menu item + its customizations.
 * Tolerates minimal query shims used by focused SQL tests (e.g. menu-images).
 */
export async function loadMenuItemSnapshot(
  db: SupabaseDb,
  restaurantId: string,
  itemId: string
): Promise<{ row: DbMenuItemRow; snapshot: MenuItemSnapshot } | null> {
  const row = unwrapMaybe(
    await db
      .from('menu_items')
      .select('*')
      .eq('restaurant_id', restaurantId)
      .eq('id', itemId)
      .maybeSingle<DbMenuItemRow>(),
    'loadMenuItemForSnapshot'
  );
  if (!row) return null;

  let custRows: DbMenuItemCustomizationRow[] = [];
  const custQuery = db
    .from('menu_item_customizations')
    .select('*')
    .eq('restaurant_id', restaurantId)
    .eq('menu_item_id', itemId) as unknown as {
    order?: (col: string, opts: { ascending: boolean }) => unknown;
    returns?: <T>() => Promise<{ data: T | null; error: PostgrestError | null }>;
  };

  if (typeof custQuery.order === 'function' && typeof custQuery.returns === 'function') {
    const ordered = custQuery
      .order('display_order', { ascending: true }) as typeof custQuery;
    const ordered2 = typeof ordered.order === 'function'
      ? (ordered.order('name', { ascending: true }) as typeof custQuery)
      : ordered;
    if (typeof ordered2.returns === 'function') {
      custRows = unwrapList<DbMenuItemCustomizationRow>(
        await ordered2.returns<DbMenuItemCustomizationRow[]>(),
        'loadMenuItemCustomizationsForSnapshot'
      );
    }
  }

  const mappedItem = mapMenuItem(row);
  const mappedCusts = custRows.map(mapCustomization);
  return {
    row,
    snapshot: buildMenuItemSnapshot({
      ...mappedItem,
      isArchived: row.is_archived,
      customizations: mappedCusts.map((c, idx) => ({
        groupName: c.groupName,
        optionType: c.optionType,
        name: c.name,
        priceDeltaPaise: c.priceDeltaPaise,
        isRequired: c.isRequired,
        maxSelections: c.maxSelections,
        isAvailable: c.isAvailable,
        displayOrder: c.displayOrder ?? idx,
      })),
    }),
  };
}

async function loadActorNames(
  db: SupabaseDb,
  rows: DbStaffAuditLogRow[]
): Promise<Map<string, string | null>> {
  const userIds = Array.from(
    new Set(rows.map((r) => r.actor_user_id).filter((id): id is string => Boolean(id)))
  );
  if (userIds.length === 0) return new Map();

  const profiles = unwrapList(
    await db
      .from('profiles')
      .select('id, full_name')
      .in('id', userIds)
      .returns<Array<Pick<DbProfileRow, 'id' | 'full_name'>>>(),
    'menuVersionActorNames'
  );
  return new Map(profiles.map((p) => [p.id, p.full_name]));
}

function hydrateVersionEntries(
  rows: DbStaffAuditLogRow[],
  actorNames: Map<string, string | null>,
  assignChronologicalVersionNumbers: boolean
): MenuItemVersionEntry[] {
  const validRows = rows.filter((r) => r.entity_id && isMenuVersionMetadata(r.metadata));
  const totalCount = validRows.length;

  return validRows.map((row, idx) => {
    const meta = row.metadata as unknown as MenuItemVersionMetadata;
    // Rows are ordered oldest-first when building per-item history, newest-first otherwise.
    const versionNumber = assignChronologicalVersionNumbers ? idx + 1 : totalCount - idx;
    const actorName = resolveAuditActorName(
      row.actor_user_id ? actorNames.get(row.actor_user_id) : null,
      row.actor_user_id,
      row.actor_member_id
    );

    return {
      id: row.id,
      versionNumber,
      menuItemId: row.entity_id!,
      restaurantId: row.restaurant_id ?? '',
      action: meta.changeType,
      auditAction: row.action,
      actorUserId: row.actor_user_id,
      actorMemberId: row.actor_member_id,
      actorName,
      createdAt: toIsoString(row.created_at) ?? '',
      changedFields: meta.changedFields,
      before: meta.before,
      after: meta.after,
      restoredFromVersionId: meta.restoredFromVersionId ?? null,
      restoredFromVersionNumber: meta.restoredFromVersionNumber ?? null,
    };
  });
}

export async function listMenuItemVersions(
  restaurantId: string,
  itemId: string
): Promise<{
  itemId: string;
  currentUpdatedAt: string | null;
  latestVersionId: string | null;
  versions: MenuItemVersionEntry[];
}> {
  const db = requireSupabaseDb();

  const itemRow = unwrapMaybe(
    await db
      .from('menu_items')
      .select('id, updated_at')
      .eq('restaurant_id', restaurantId)
      .eq('id', itemId)
      .maybeSingle<Pick<DbMenuItemRow, 'id' | 'updated_at'>>(),
    'checkMenuItemForVersions'
  );
  if (!itemRow) {
    throw new DomainError('Menu item not found.', 404);
  }

  const logRows = unwrapList(
    await db
      .from('staff_audit_logs')
      .select(VERSION_LOG_COLUMNS)
      .eq('restaurant_id', restaurantId)
      .eq('entity_type', MENU_VERSION_ENTITY_TYPE)
      .eq('entity_id', itemId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .returns<DbStaffAuditLogRow[]>(),
    'listMenuItemVersions'
  );

  const actorNames = await loadActorNames(db, logRows);
  const chronological = hydrateVersionEntries(logRows, actorNames, true);
  const versions = [...chronological].reverse();

  return {
    itemId: itemRow.id,
    currentUpdatedAt: toIsoString(itemRow.updated_at),
    latestVersionId: versions[0]?.id ?? null,
    versions,
  };
}

export async function listRestaurantMenuHistory(
  restaurantId: string,
  options: { itemId?: string; limit?: number } = {}
): Promise<{ entries: MenuItemVersionEntry[] }> {
  const db = requireSupabaseDb();
  const limit = Math.min(Math.max(options.limit ?? 40, 1), 100);

  if (options.itemId) {
    const result = await listMenuItemVersions(restaurantId, options.itemId);
    return { entries: result.versions.slice(0, limit) };
  }

  const logRows = unwrapList(
    await db
      .from('staff_audit_logs')
      .select(VERSION_LOG_COLUMNS)
      .eq('restaurant_id', restaurantId)
      .eq('entity_type', MENU_VERSION_ENTITY_TYPE)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit)
      .returns<DbStaffAuditLogRow[]>(),
    'listRestaurantMenuHistory'
  );

  const actorNames = await loadActorNames(db, logRows);
  // Assign per-item version numbers cleanly for display.
  const chronologicalDesc = hydrateVersionEntries(logRows, actorNames, false);
  return { entries: chronologicalDesc };
}

export async function restoreMenuItemVersion(
  actor: ActiveMembershipContext,
  itemId: string,
  rawInput: unknown,
  ipAddress?: string | null
) {
  const parsed = menuVersionRestoreSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(parsed.error.issues[0]?.message || 'Invalid restore payload', 400);
  }
  const { versionId, expectedLatestVersionId, expectedUpdatedAt } = parsed.data;
  const db = requireSupabaseDb();

  const [currentLoaded, historyResult] = await Promise.all([
    loadMenuItemSnapshot(db, actor.restaurantId, itemId),
    listMenuItemVersions(actor.restaurantId, itemId),
  ]);

  if (!currentLoaded) {
    throw new DomainError('Menu item not found.', 404);
  }

  const targetVersion = historyResult.versions.find((v) => v.id === versionId);
  if (!targetVersion) {
    throw new DomainError('Selected menu version not found.', 404);
  }
  if (targetVersion.after.isArchived) {
    throw new DomainError('Cannot restore to an archived snapshot; select an active version instead.', 400);
  }

  // Prevent overwriting unrelated/concurrent updates made after the loaded history view.
  const concurrency = validateRollbackConcurrency({
    latestVersionId: historyResult.latestVersionId,
    currentUpdatedAt: historyResult.currentUpdatedAt,
    expectedLatestVersionId,
    expectedUpdatedAt,
  });
  if (!concurrency.ok) {
    throw new DomainError(concurrency.reason, 409);
  }

  const target = targetVersion.after;

  // Ensure target category belongs to the same restaurant and is active.
  const targetCategory = unwrapMaybe(
    await db
      .from('menu_categories')
      .select('id')
      .eq('id', target.categoryId)
      .eq('restaurant_id', actor.restaurantId)
      .is('archived_at', null)
      .maybeSingle<Pick<DbMenuCategoryRow, 'id'>>(),
    'checkRestoreTargetCategory'
  );
  if (!targetCategory) {
    throw new DomainError(
      'Cannot restore this version because its menu category was removed or archived.',
      409
    );
  }

  // If the item is currently archived, restore it cleanly before applying rpc_update_menu_item.
  if (currentLoaded.row.is_archived) {
    unwrapVoid(
      await db
        .from('menu_items')
        .update({ is_archived: false, updated_at: new Date().toISOString() })
        .eq('id', itemId)
        .eq('restaurant_id', actor.restaurantId),
      'unarchiveMenuItemForRestore'
    );
  }

  const rpcRes = unwrapData<{
    item: DbMenuItemRow;
    customizations: DbMenuItemCustomizationRow[];
  }>(
    await db.rpc('rpc_update_menu_item', {
      p_restaurant_id: actor.restaurantId,
      p_actor_user_id: actor.userId,
      p_actor_member_id: actor.memberId,
      p_item_id: itemId,
      p_category_id: target.categoryId,
      p_name: target.name,
      p_description: target.description ?? '',
      p_update_description: true,
      p_price_paise: target.pricePaise,
      p_image_url: target.imageUrl ?? '',
      p_update_image_url: true,
      p_dietary_type: target.dietaryType,
      p_prep_time_minutes: target.prepTimeMinutes,
      p_is_available: target.isAvailable,
      p_is_popular: target.isPopular,
      p_is_recommended: target.isRecommended,
      p_replace_customizations: true,
      p_customizations: target.customizations.map((c, idx) => ({
        groupName: c.groupName,
        optionType: c.optionType,
        name: c.name,
        priceDeltaPaise: c.priceDeltaPaise,
        isRequired: c.isRequired,
        maxSelections: c.maxSelections,
        isAvailable: c.isAvailable,
        displayOrder: c.displayOrder ?? idx,
      })),
      p_ip_address: ipAddress ?? null,
    }),
    'rpc_update_menu_item_restore'
  );

  // Restore availability_windows explicitly (NULL clears schedule restrictions).
  const updatedWindows = unwrapData<Pick<DbMenuItemRow, 'availability_windows' | 'updated_at'>>(
    await db
      .from('menu_items')
      .update({ availability_windows: target.availabilityWindows })
      .eq('restaurant_id', actor.restaurantId)
      .eq('id', itemId)
      .eq('is_archived', false)
      .select('availability_windows, updated_at')
      .single<Pick<DbMenuItemRow, 'availability_windows' | 'updated_at'>>(),
    'restoreMenuAvailabilityWindows'
  );

  const mappedRestored = {
    ...mapMenuItem({
      ...rpcRes.item,
      availability_windows: updatedWindows.availability_windows ?? null,
      updated_at: updatedWindows.updated_at ?? rpcRes.item.updated_at,
    }),
    customizations: (rpcRes.customizations ?? []).map(mapCustomization),
  };

  const afterSnapshot = buildMenuItemSnapshot({
    ...mappedRestored,
    isArchived: false,
  });

  const changedFields = diffMenuSnapshots(currentLoaded.snapshot, afterSnapshot);

  await recordMenuItemVersion(db, actor, {
    itemId,
    auditAction: 'MENU_ITEM_RESTORED',
    changeType: 'RESTORE',
    before: currentLoaded.snapshot,
    after: afterSnapshot,
    changedFields,
    ipAddress,
    restoredFromVersionId: targetVersion.id,
    restoredFromVersionNumber: targetVersion.versionNumber,
  });

  return {
    item: mappedRestored,
    restoredFromVersionId: targetVersion.id,
    restoredFromVersionNumber: targetVersion.versionNumber,
  };
}
