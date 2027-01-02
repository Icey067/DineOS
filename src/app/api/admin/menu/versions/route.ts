import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { jsonError } from '@/lib/http/responses';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import { menuHistoryQuerySchema } from '@/lib/validations/schemas';
import { listRestaurantMenuHistory } from '@/services/menu';

export async function GET(request: Request) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.MENU_MANAGE);
    const url = new URL(request.url);
    const parsed = menuHistoryQuerySchema.safeParse({
      itemId: url.searchParams.get('itemId') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
    });
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid menu history query.' },
        { status: 400 }
      );
    }
    const result = await listRestaurantMenuHistory(actor.restaurantId, parsed.data);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return jsonError(err);
  }
}
