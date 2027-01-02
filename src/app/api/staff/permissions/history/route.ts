import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { jsonError } from '@/lib/http/responses';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import { listRolePermissionHistory } from '@/services/staff';

export async function GET() {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.STAFF_MANAGE_FLOOR);
    const history = await listRolePermissionHistory(actor);
    return NextResponse.json(
      { history },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err) {
    return jsonError(err);
  }
}
