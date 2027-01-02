import { NextResponse } from 'next/server';
import { z } from 'zod';
import { DomainError } from '@/lib/errors';
import { jsonError } from '@/lib/http/responses';
import { handoverActionSchema } from '@/lib/validations/schemas';
import { requireHandoverAccess, transitionHandover } from '@/services/handovers';

export async function PATCH(request: Request, context: { params: Promise<{ noteId: string }> }) {
  try {
    const actor = await requireHandoverAccess(request, true);
    const { noteId } = await context.params;
    const parsed = handoverActionSchema.safeParse(await request.json().catch(() => null));
    if (!z.uuid().safeParse(noteId).success || !parsed.success) {
      throw new DomainError('Invalid handover ID or action.');
    }
    return NextResponse.json(await transitionHandover(actor, noteId, parsed.data.action));
  } catch (error) {
    return jsonError(error);
  }
}
