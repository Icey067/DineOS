import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { jsonError } from '@/lib/http/responses';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import { listBookingSlots } from '@/services/reservations';

export async function GET(request: Request) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER', 'WAITER'], PERMISSIONS.ORDERS_WAITER_UPDATE);
    const slots = await listBookingSlots(actor.restaurantId, Object.fromEntries(new URL(request.url).searchParams));
    return NextResponse.json({ slots }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    return jsonError(err);
  }
}
