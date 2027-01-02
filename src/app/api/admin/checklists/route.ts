import { NextResponse } from 'next/server';
import { DomainError } from '@/lib/errors';
import { jsonError } from '@/lib/http/responses';
import { createChecklistTemplateSchema } from '@/lib/validations/schemas';
import {
  createChecklistTemplate,
  listChecklistTemplates,
  requireChecklistManagerAccess,
} from '@/services/checklists';

export async function GET(request: Request) {
  try {
    const actor = await requireChecklistManagerAccess(request);
    const includeInactive = new URL(request.url).searchParams.get('includeInactive') !== 'false';
    return NextResponse.json(await listChecklistTemplates(actor, includeInactive), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireChecklistManagerAccess(request);
    const parsed = createChecklistTemplateSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      throw new DomainError(parsed.error.issues[0]?.message || 'Invalid checklist template payload.');
    }
    return NextResponse.json(await createChecklistTemplate(actor, parsed.data), { status: 201 });
  } catch (error) {
    return jsonError(error);
  }
}
