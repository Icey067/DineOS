import 'server-only';
import type { z } from 'zod';
import { requireRestaurantAccess, type ActiveMembershipContext } from '@/lib/auth/session';
import { requireSupabaseDb, unwrapData } from '@/lib/db';
import { DomainError } from '@/lib/errors';
import type { createHandoverSchema, handoverActionSchema, handoverQuerySchema } from '@/lib/validations/schemas';
import type { HandoverLog, HandoverNote } from './logic';

export async function requireHandoverAccess(request: Request, managerOnly = false) {
  const actor = await requireRestaurantAccess(managerOnly
    ? ['OWNER', 'MANAGER']
    : ['OWNER', 'MANAGER', 'WAITER', 'KITCHEN']);
  // A page in another tab may still be displaying the previous restaurant.
  // This header can veto a stale request, never select a membership.
  const expectedMember = request.headers.get('X-Handover-Member');
  if (expectedMember !== null && expectedMember !== actor.memberId) {
    throw new DomainError('Your active restaurant changed. Reload this page.', 409);
  }
  return actor;
}

function scope(actor: ActiveMembershipContext) {
  return { p_restaurant_id: actor.restaurantId, p_member_id: actor.memberId };
}

export async function listHandovers(actor: ActiveMembershipContext, query: z.infer<typeof handoverQuerySchema>) {
  return unwrapData<HandoverLog>(await requireSupabaseDb().rpc('rpc_list_handovers', {
    ...scope(actor),
    p_status: query.status ?? null,
    p_area: query.area ?? null,
    p_from: query.from ?? null,
    p_to: query.to ?? null,
    p_page: query.page,
    p_limit: query.limit,
  }), 'listHandovers');
}

type WriteResult = Pick<HandoverNote, 'id' | 'status'>;

export async function createHandover(actor: ActiveMembershipContext, note: z.infer<typeof createHandoverSchema>) {
  return unwrapData<WriteResult>(await requireSupabaseDb().rpc('rpc_write_handover', {
    ...scope(actor),
    p_action: 'CREATE',
    p_area: note.area,
    p_content: note.content,
    p_shift_id: note.shiftId ?? null,
  }), 'createHandover');
}

export async function transitionHandover(
  actor: ActiveMembershipContext, noteId: string, action: z.infer<typeof handoverActionSchema>['action']
) {
  return unwrapData<WriteResult>(await requireSupabaseDb().rpc('rpc_write_handover', {
    ...scope(actor), p_note_id: noteId, p_action: action,
  }), 'transitionHandover');
}
