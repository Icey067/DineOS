import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { getClientIp, jsonError } from '@/lib/http/responses';
import { updateOpeningException } from '@/services/restaurants';

export async function PATCH(request: Request) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER']);
    const input = await request.json().catch(() => null);
    const openingHours = await updateOpeningException(actor, input, getClientIp(request));
    return NextResponse.json({ openingHours });
  } catch (err) {
    return jsonError(err);
  }
}
