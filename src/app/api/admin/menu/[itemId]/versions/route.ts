import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { getClientIp, jsonError } from '@/lib/http/responses';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import { listMenuItemVersions, restoreMenuItemVersion } from '@/services/menu';

export async function GET(
  _request: Request,
  context: { params: Promise<{ itemId: string }> }
) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.MENU_MANAGE);
    const { itemId } = await context.params;
    const history = await listMenuItemVersions(actor.restaurantId, itemId);
    return NextResponse.json(history, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ itemId: string }> }
) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.MENU_MANAGE);
    const { itemId } = await context.params;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: 'Request body must be valid JSON.' },
        { status: 400 }
      );
    }
    const restored = await restoreMenuItemVersion(actor, itemId, body, getClientIp(request));
    return NextResponse.json(restored);
  } catch (err) {
    return jsonError(err);
  }
}
