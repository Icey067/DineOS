import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { getClientIp, jsonError } from '@/lib/http/responses';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import { setTableAvailability } from '@/services/tables';

export async function POST(
  request: Request,
  context: { params: Promise<{ tableId: string }> }
) {
  try {
    const actor = await requireRestaurantAccess(
      ['OWNER', 'MANAGER', 'WAITER'],
      PERMISSIONS.TABLES_MANAGE
    );
    const { tableId } = await context.params;
    const body = await request.json();
    const updated = await setTableAvailability(actor, tableId, body, getClientIp(request));
    return NextResponse.json({ table: updated });
  } catch (err) {
    return jsonError(err);
  }
}
