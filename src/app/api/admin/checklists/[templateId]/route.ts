import { NextResponse } from 'next/server';
import { z } from 'zod';
import { DomainError } from '@/lib/errors';
import { jsonError } from '@/lib/http/responses';
import { updateChecklistTemplateSchema } from '@/lib/validations/schemas';
import { requireChecklistManagerAccess, updateChecklistTemplate } from '@/services/checklists';

const uuidParam = z.string().uuid();

export async function PATCH(
  request: Request,
  context: { params: Promise<{ templateId: string }> }
) {
  try {
    const actor = await requireChecklistManagerAccess(request);
    const { templateId } = await context.params;
    if (!uuidParam.safeParse(templateId).success) {
      throw new DomainError('Invalid checklist template ID.');
    }
    const parsed = updateChecklistTemplateSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      throw new DomainError(parsed.error.issues[0]?.message || 'Invalid checklist update payload.');
    }
    return NextResponse.json(await updateChecklistTemplate(actor, templateId, parsed.data));
  } catch (error) {
    return jsonError(error);
  }
}
