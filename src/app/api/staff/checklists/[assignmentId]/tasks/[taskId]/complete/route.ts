import { NextResponse } from 'next/server';
import { z } from 'zod';
import { DomainError } from '@/lib/errors';
import { jsonError } from '@/lib/http/responses';
import { toggleChecklistTaskSchema } from '@/lib/validations/schemas';
import { requireChecklistStaffAccess, toggleChecklistTask } from '@/services/checklists';

const uuidParam = z.string().uuid();

export async function POST(
  request: Request,
  context: { params: Promise<{ assignmentId: string; taskId: string }> }
) {
  try {
    const actor = await requireChecklistStaffAccess(request);
    const { assignmentId, taskId } = await context.params;
    if (!uuidParam.safeParse(assignmentId).success || !uuidParam.safeParse(taskId).success) {
      throw new DomainError('Invalid checklist or task ID.');
    }
    const parsed = toggleChecklistTaskSchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      throw new DomainError('Invalid task completion payload.');
    }
    return NextResponse.json(
      await toggleChecklistTask(actor, assignmentId, taskId, parsed.data)
    );
  } catch (error) {
    return jsonError(error);
  }
}
