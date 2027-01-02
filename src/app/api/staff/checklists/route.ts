import { NextResponse } from 'next/server';
import { DomainError } from '@/lib/errors';
import { jsonError } from '@/lib/http/responses';
import { checklistAssignmentQuerySchema } from '@/lib/validations/schemas';
import { listChecklistAssignments, requireChecklistStaffAccess } from '@/services/checklists';

export async function GET(request: Request) {
  try {
    const actor = await requireChecklistStaffAccess(request);
    const params = new URL(request.url).searchParams;
    const query = checklistAssignmentQuerySchema.safeParse(Object.fromEntries(params));
    if (!query.success || new Set(params.keys()).size !== params.size) {
      throw new DomainError('Invalid checklist filters.');
    }
    return NextResponse.json(await listChecklistAssignments(actor, query.data), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return jsonError(error);
  }
}
