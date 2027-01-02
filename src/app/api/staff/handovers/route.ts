import { NextResponse } from 'next/server';
import { DomainError } from '@/lib/errors';
import { jsonError } from '@/lib/http/responses';
import { createHandoverSchema, handoverQuerySchema } from '@/lib/validations/schemas';
import { createHandover, listHandovers, requireHandoverAccess } from '@/services/handovers';

export async function GET(request: Request) {
  try {
    const actor = await requireHandoverAccess(request);
    const params = new URL(request.url).searchParams;
    const query = handoverQuerySchema.safeParse(Object.fromEntries(params));
    if (!query.success || new Set(params.keys()).size !== params.size) throw new DomainError('Invalid handover filters or pagination.');
    return NextResponse.json(await listHandovers(actor, query.data), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireHandoverAccess(request);
    const parsed = createHandoverSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) throw new DomainError('Check the note, area and optional shift.');
    return NextResponse.json(await createHandover(actor, parsed.data), { status: 201 });
  } catch (error) {
    return jsonError(error);
  }
}
