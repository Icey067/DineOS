import 'server-only';
import { requireSupabaseDb, throwSupabaseError, unwrapList } from '@/lib/db';
import { DomainError } from '@/lib/errors';
import { mapOrder, mapOrderItem, mapPayment } from '@/lib/supabase/mappers';
import {
  aggregateRestaurantAnalytics,
  aggregateAdminOverviewMetrics,
  isValidTimeZone,
  resolveAnalyticsRange,
  isValidDateOnly,
  localDateBounds,
  type LocalDateBounds,
} from '@/services/analytics/logic';
import type {
  DbInventoryRow,
  DbMenuCategoryRow,
  DbMenuItemRow,
  DbOrderItemRow,
  DbOrderRow,
  DbPaymentRow,
} from '@/types/database';

export async function getRestaurantAnalytics(
  restaurantId: string,
  range: { from: Date; to: Date; timeZone?: string }
) {
  const db = requireSupabaseDb();
  const fromIso = range.from.toISOString();
  const toIso = range.to.toISOString();

  const loadOrders = async () => {
    const rows: DbOrderRow[] = [];
    for (let offset = 0; ; offset += 1000) {
      const page = unwrapList(await db.from('orders').select('*')
        .eq('restaurant_id', restaurantId).gte('created_at', fromIso).lte('created_at', toIso)
        .order('id').range(offset, offset + 999).returns<DbOrderRow[]>(), 'analyticsOrders');
      rows.push(...page);
      if (page.length < 1000) return rows;
    }
  };
  const loadPayments = async () => {
    const rows: DbPaymentRow[] = [];
    for (let offset = 0; ; offset += 1000) {
      const page = unwrapList(await db.from('payments').select('*')
        .eq('restaurant_id', restaurantId)
        .or(`and(confirmed_at.gte.${fromIso},confirmed_at.lte.${toIso}),and(confirmed_at.is.null,created_at.gte.${fromIso},created_at.lte.${toIso})`)
        .order('id').range(offset, offset + 999).returns<DbPaymentRow[]>(), 'analyticsPayments');
      rows.push(...page);
      if (page.length < 1000) return rows;
    }
  };
  const [orderRowsRaw, paymentRowsRaw, inventoryRows, feedbackRows] = await Promise.all([
    loadOrders(),
    loadPayments(),
    unwrapList(
      await db
        .from('inventory')
        .select('current_quantity, low_stock_threshold')
        .eq('restaurant_id', restaurantId)
        .returns<Array<Pick<DbInventoryRow, 'current_quantity' | 'low_stock_threshold'>>>(),
      'analyticsInventory'
    ),
    unwrapList(
      await db
        .from('feedback')
        .select('overall_rating')
        .eq('restaurant_id', restaurantId)
        .gte('created_at', fromIso)
        .lte('created_at', toIso)
        .returns<Array<{ overall_rating: number }>>(),
      'analyticsFeedback'
    ),
  ]);

  const orderRows = orderRowsRaw.map(mapOrder);
  const paymentRows = paymentRowsRaw.map(mapPayment);
  const lowStockCount = inventoryRows.filter(
    (r) => Number(r.current_quantity) <= Number(r.low_stock_threshold)
  ).length;

  const orderIds = orderRows.map((o) => o.id);
  const itemRowsRaw: DbOrderItemRow[] = [];
  for (let i = 0; i < orderIds.length; i += 100) {
    for (let offset = 0; ; offset += 1000) {
      const page = unwrapList(await db.from('order_items').select('*')
        .eq('restaurant_id', restaurantId).in('order_id', orderIds.slice(i, i + 100))
        .order('id').range(offset, offset + 999).returns<DbOrderItemRow[]>(), 'analyticsOrderItems');
      itemRowsRaw.push(...page);
      if (page.length < 1000) break;
    }
  }
  const menuItemIds = Array.from(
    new Set(itemRowsRaw.map((i) => i.menu_item_id).filter((id): id is string => Boolean(id)))
  );
  const menuRows: Array<Pick<DbMenuItemRow, 'id' | 'category_id'>> = [];
  for (let i = 0; i < menuItemIds.length; i += 100) {
    menuRows.push(...unwrapList(await db.from('menu_items').select('id, category_id')
      .eq('restaurant_id', restaurantId).in('id', menuItemIds.slice(i, i + 100))
      .returns<Array<Pick<DbMenuItemRow, 'id' | 'category_id'>>>(), 'analyticsMenuItems'));
  }
  const categoryIds = Array.from(new Set(menuRows.map((m) => m.category_id)));
  const categoryRows: Array<Pick<DbMenuCategoryRow, 'id' | 'name'>> = [];
  for (let i = 0; i < categoryIds.length; i += 100) {
    categoryRows.push(...unwrapList(await db.from('menu_categories').select('id, name')
      .eq('restaurant_id', restaurantId).in('id', categoryIds.slice(i, i + 100))
      .returns<Array<Pick<DbMenuCategoryRow, 'id' | 'name'>>>(), 'analyticsCategories'));
  }

  const catNameById = new Map(categoryRows.map((c) => [c.id, c.name]));
  const catNameByMenuItemId = new Map(
    menuRows.map((m) => [m.id, catNameById.get(m.category_id) ?? null])
  );

  const itemRows = itemRowsRaw.map((raw) => {
    const it = mapOrderItem(raw);
    return {
      orderId: it.orderId,
      menuItemId: it.menuItemId,
      itemNameSnapshot: it.itemNameSnapshot,
      categoryName: it.menuItemId ? (catNameByMenuItemId.get(it.menuItemId) ?? null) : null,
      quantity: it.quantity,
      totalPricePaise: it.totalPricePaise,
    };
  });

  return aggregateRestaurantAnalytics({
    orders: orderRows,
    range: { from: range.from, to: range.to },
    orderItems: itemRows,
    payments: paymentRows,
    lowStockCount,
    feedbackRatings: feedbackRows.map((f) => Number(f.overall_rating)),
    // Same timezone the range boundaries were resolved in, so daily
    // buckets / peak hours line up with the selected local days.
    // Callers that don't resolve a range (overview) get the
    // restaurant's configured zone fetched here.
    timeZone: range.timeZone ?? (await getRestaurantTimeZone(restaurantId)),
  });
}

export async function getAdminOverviewMetrics(restaurantId: string, configuredTimeZone?: string) {
  const db = requireSupabaseDb();
  const timeZone =
    configuredTimeZone && isValidTimeZone(configuredTimeZone)
      ? configuredTimeZone
      : await getRestaurantTimeZone(restaurantId);
  const today = resolveAnalyticsRange({ range: 'today' }, { timeZone });
  if (!today.ok) throw new Error(today.error); // 'today' preset cannot fail
  const { from, to } = today.range;
  const fromIso = from.toISOString();
  const toIso = to.toISOString();

  const loadOrders = async () => {
    const rows: Array<{ status: string; payment_status: string; total_amount_paise: number }> = [];
    for (let offset = 0; ; offset += 1000) {
      const page = unwrapList(
        await db
          .from('orders')
          .select('status,payment_status,total_amount_paise')
          .eq('restaurant_id', restaurantId)
          .gte('created_at', fromIso)
          .lte('created_at', toIso)
          .order('id')
          .range(offset, offset + 999),
        'overviewOrders'
      );
      rows.push(...page);
      if (page.length < 1000) return rows;
    }
  };

  const loadPayments = async () => {
    const rows: Array<{ amount_paise: number; refunded_amount_paise: number; status: string }> = [];
    for (let offset = 0; ; offset += 1000) {
      const page = unwrapList(
        await db
          .from('payments')
          .select('amount_paise,refunded_amount_paise,status')
          .eq('restaurant_id', restaurantId)
          .or(
            `and(confirmed_at.gte.${fromIso},confirmed_at.lte.${toIso}),and(confirmed_at.is.null,created_at.gte.${fromIso},created_at.lte.${toIso})`
          )
          .order('id')
          .range(offset, offset + 999),
        'overviewPayments'
      );
      rows.push(...page);
      if (page.length < 1000) return rows;
    }
  };

  const [
    orderRows,
    paymentRows,
    inventoryRows,
    feedbackRows,
    activeSessionsRes,
    activeTablesRes,
  ] = await Promise.all([
    loadOrders(),
    loadPayments(),
    unwrapList(
      await db
        .from('inventory')
        .select('current_quantity,low_stock_threshold')
        .eq('restaurant_id', restaurantId),
      'overviewInventory'
    ),
    unwrapList(
      await db
        .from('feedback')
        .select('overall_rating')
        .eq('restaurant_id', restaurantId)
        .gte('created_at', fromIso)
        .lte('created_at', toIso),
      'overviewFeedback'
    ),
    db
      .from('table_sessions')
      .select('id', { count: 'exact', head: true })
      .eq('restaurant_id', restaurantId)
      .eq('status', 'ACTIVE'),
    db
      .from('restaurant_tables')
      .select('id', { count: 'exact', head: true })
      .eq('restaurant_id', restaurantId)
      .eq('is_active', true),
  ]);

  if (activeSessionsRes.error) throwSupabaseError(activeSessionsRes.error, 'overviewActiveSessions');
  if (activeTablesRes.error) throwSupabaseError(activeTablesRes.error, 'overviewActiveTables');

  const overview = aggregateAdminOverviewMetrics({
    orders: orderRows.map((row) => ({
      status: row.status,
      paymentStatus: row.payment_status,
      totalAmountPaise: Number(row.total_amount_paise),
    })),
    payments: paymentRows.map((row) => ({
      amountPaise: Number(row.amount_paise),
      refundedAmountPaise: Number(row.refunded_amount_paise),
      status: row.status,
    })),
    lowStockCount: inventoryRows.filter(
      (row) =>
        Number(row.current_quantity) <= Number(row.low_stock_threshold)
    ).length,
    feedbackRatings: feedbackRows.map((row) => Number(row.overall_rating)),
  });

  return {
    ...overview,
    activeTablesCount: activeSessionsRes.count ?? 0,
    totalTablesCount: activeTablesRes.count ?? 0,
  };
}

/** Restaurant-configured timezone for analytics day boundaries (#7). */
export async function getRestaurantTimeZone(restaurantId: string): Promise<string> {
  const db = requireSupabaseDb();
  const { data, error } = await db
    .from('restaurants')
    .select('timezone')
    .eq('id', restaurantId)
    .maybeSingle<{ timezone: string | null }>();
  if (error) throwSupabaseError(error, 'analyticsRestaurantTimeZone');
  const timeZone = data?.timezone?.trim();
  return timeZone && isValidTimeZone(timeZone) ? timeZone : 'Asia/Kolkata';
}

/** Throws a 400 error when a given `from` or `to` date is not a real YYYY-MM-DD date. */
export function assertValidDateFilters(from?: string | null, to?: string | null): void {
  if ((from && !isValidDateOnly(from)) || (to && !isValidDateOnly(to))) {
    throw new DomainError('Dates must be valid and use YYYY-MM-DD format.', 400);
  }
}

/**
 * Query bounds for optional `from` and `to` dates (YYYY-MM-DD, both inclusive)
 * in the restaurant's own time zone.
 */
export async function getRestaurantDateBounds(
  restaurantId: string,
  from?: string | null,
  to?: string | null
): Promise<LocalDateBounds> {
  if (!from && !to) return { fromIso: null, toExclusiveIso: null };
  assertValidDateFilters(from, to);
  return localDateBounds(from, to, await getRestaurantTimeZone(restaurantId));
}
