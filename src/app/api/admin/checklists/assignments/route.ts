import { NextResponse } from 'next/server';
import { DomainError } from '@/lib/errors';
import { jsonError } from '@/lib/http/responses';
import { assignChecklistSchema, checklistAssignmentQuerySchema } from '@/lib/validations/schemas';
import {
  assignChecklist,
  listChecklistAssignments,
  requireChecklistManagerAccess,
} from '@/services/checklists';

export async function GET(request: Request) {
  try {
    const actor = await requireChecklistManagerAccess(request);
    const params = new URL(request.url).searchParams;
    const query = checklistAssignmentQuerySchema.safeParse({
      ...Object.fromEntries(params),
      scope: 'ALL',
    });
    if (!query.success) {
      throw new DomainError('Invalid checklist assignment filters.');
    }
    return NextResponse.json(await listChecklistAssignments(actor, query.data), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireChecklistManagerAccess(request);
    const parsed = assignChecklistSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      throw new DomainError(parsed.error.issues[0]?.message || 'Invalid checklist assignment payload.');
    }
    return NextResponse.json(await assignChecklist(actor, parsed.data), { status: 201 });
  } catch (error) {
    return jsonError(error);
  }
}
