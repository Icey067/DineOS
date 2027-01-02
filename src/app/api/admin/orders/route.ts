import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { requireSupabaseDb, unwrapList } from '@/lib/db';
import { jsonError } from '@/lib/http/responses';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import { mapOrder, mapOrderItem } from '@/lib/supabase/mappers';
import { getRestaurantDateBounds } from '@/services/analytics';
import type {
  DbOrderItemRow,
  DbOrderRow,
  DbReceiptRow,
  DbRestaurantTableRow,
  OrderItemModel,
} from '@/types/database';

export async function GET(request: Request) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.ORDERS_VIEW);
    const url = new URL(request.url);
    const status = url.searchParams.get('status') || 'ALL';
    const paymentStatus = url.searchParams.get('paymentStatus') || 'ALL';
    const search = url.searchParams.get('search')?.trim().toLowerCase() || '';
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    const page = Math.max(1, Number(url.searchParams.get('page') || 1));
    const pageSize = Math.min(100, Math.max(10, Number(url.searchParams.get('pageSize') || 25)));

    const db = requireSupabaseDb();
    let query = db.from('orders').select('*').eq('restaurant_id', actor.restaurantId);

    if (status !== 'ALL') {
      query = query.eq('status', status);
    }
    if (paymentStatus !== 'ALL') {
      query = query.eq('payment_status', paymentStatus);
    }
    const bounds = await getRestaurantDateBounds(actor.restaurantId, from, to);
    if (bounds.fromIso) query = query.gte('created_at', bounds.fromIso);
    if (bounds.toExclusiveIso) query = query.lt('created_at', bounds.toExclusiveIso);

    const orderRowsRaw = unwrapList(
      await query.order('created_at', { ascending: false }).limit(250).returns<DbOrderRow[]>(),
      'adminOrdersList'
    );
    const orderRows = orderRowsRaw.map(mapOrder);

    const allOrderIds = orderRows.map((o) => o.id);
    const tableIds = Array.from(
      new Set(orderRows.map((o) => o.tableId).filter((id): id is string => Boolean(id)))
    );

    const [tableRows, receiptRows] = await Promise.all([
      tableIds.length > 0
        ? unwrapList(
            await db
              .from('restaurant_tables')
              .select('id, table_number')
              .in('id', tableIds)
              .returns<Array<Pick<DbRestaurantTableRow, 'id' | 'table_number'>>>(),
            'adminOrdersTables'
          )
        : [],
      allOrderIds.length > 0
        ? unwrapList(
            await db
              .from('receipts')
              .select('id, order_id, receipt_number')
              .in('order_id', allOrderIds)
              .returns<Array<Pick<DbReceiptRow, 'id' | 'order_id' | 'receipt_number'>>>(),
            'adminOrdersReceipts'
          )
        : [],
    ]);

    const tableMap = new Map(tableRows.map((t) => [t.id, t.table_number]));
    const receiptMap = new Map(receiptRows.map((r) => [r.order_id, r]));

    const combined = orderRows.map((o) => {
      const rcp = receiptMap.get(o.id);
      return {
        id: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        subtotalPaise: o.subtotalPaise,
        taxAmountPaise: o.taxAmountPaise,
        serviceChargePaise: o.serviceChargePaise,
        discountAmountPaise: o.discountAmountPaise,
        totalAmountPaise: o.totalAmountPaise,
        pricingSnapshot: o.pricingSnapshot ?? {},
        paymentStatus: o.paymentStatus,
        preferredPaymentMethod: o.preferredPaymentMethod,
        specialInstructions: o.specialInstructions,
        createdAt: o.createdAt,
        tableNumber: o.tableId ? (tableMap.get(o.tableId) ?? null) : null,
        receiptId: rcp?.id ?? null,
        receiptNumber: rcp?.receipt_number ?? null,
      };
    });

    const filtered = search
      ? combined.filter(
          (r) =>
            String(r.orderNumber).includes(search) ||
            (r.tableNumber || '').toLowerCase().includes(search)
        )
      : combined;

    const total = filtered.length;
    const paged = filtered.slice((page - 1) * pageSize, page * pageSize);

    const pagedIds = paged.map((o) => o.id);
    const [itemRows, voidRowsRes] =
      pagedIds.length > 0
        ? await Promise.all([
            db
              .from('order_items')
              .select('*')
              .in('order_id', pagedIds)
              .returns<DbOrderItemRow[]>(),
            db
              .from('order_item_voids')
              .select('order_item_id, reason')
              .eq('restaurant_id', actor.restaurantId)
              .in('order_id', pagedIds),
          ])
        : [{ data: [], error: null }, { data: [], error: null }];

    const items = unwrapList(itemRows, 'adminOrdersItems') as DbOrderItemRow[];
    const voidReasonsByItem = new Map<string, string[]>();
    if (!voidRowsRes.error && Array.isArray(voidRowsRes.data)) {
      for (const row of voidRowsRes.data as Array<{ order_item_id: string; reason: string }>) {
        const list = voidReasonsByItem.get(row.order_item_id) ?? [];
        if (!list.includes(row.reason)) list.push(row.reason);
        voidReasonsByItem.set(row.order_item_id, list);
      }
    }

    const itemsByOrder = new Map<string, OrderItemModel[]>();
    for (const item of items) {
      const mapped = mapOrderItem(item);
      const voidReasons = voidReasonsByItem.get(mapped.id);
      const enriched = voidReasons?.length ? { ...mapped, voidReasons } : mapped;
      const arr = itemsByOrder.get(mapped.orderId) ?? [];
      arr.push(enriched);
      itemsByOrder.set(mapped.orderId, arr);
    }

    return NextResponse.json({
      orders: paged.map((o) => ({
        ...o,
        items: itemsByOrder.get(o.id) ?? [],
      })),
      total,
      page,
      pageSize,
    });
  } catch (err) {
    return jsonError(err);
  }
}
