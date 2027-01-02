import { NextResponse } from 'next/server';
import { AuthError } from '@/lib/auth/session';
import { CORRELATION_ID_HEADER } from '@/lib/diagnostics/correlation';
import {
  getActiveCorrelationId,
  reportApplicationError,
  runWithRequestContext,
  type ErrorDiagnosticContext,
} from '@/lib/diagnostics/error-reporter';
import { DomainError, ServiceUnavailableError } from '@/lib/errors';

function deriveEndpointFromRequest(request: Request): string {
  try {
    const url = new URL(request.url, 'http://localhost');
    return `${request.method.toUpperCase()} ${url.pathname}`;
  } catch {
    return request.method.toUpperCase();
  }
}

export function jsonError(err: unknown, context?: ErrorDiagnosticContext) {
  const correlationId =
    context?.correlationId ?? getActiveCorrelationId(context?.headers ?? context?.request?.headers);

  reportApplicationError(err, { ...context, correlationId });

  const headers = { [CORRELATION_ID_HEADER]: correlationId };

  if (err instanceof AuthError) {
    return NextResponse.json({ error: err.message }, { status: err.statusCode, headers });
  }
  if (err instanceof DomainError) {
    return NextResponse.json({ error: err.message }, { status: err.statusCode, headers });
  }
  if (err instanceof ServiceUnavailableError) {
    return NextResponse.json({ error: err.message }, { status: err.statusCode, headers });
  }
  return NextResponse.json(
    { error: 'An unexpected server error occurred. Please try again.' },
    { status: 500, headers }
  );
}

export async function withApiDiagnostics(
  request: Request,
  operation: string,
  handler: (correlationId: string) => Promise<Response>
): Promise<Response> {
  const endpoint = deriveEndpointFromRequest(request);
  const correlationId = getActiveCorrelationId(request.headers);

  return runWithRequestContext({ correlationId, endpoint, operation }, async () => {
    try {
      const response = await handler(correlationId);
      try {
        response.headers.set(CORRELATION_ID_HEADER, correlationId);
      } catch {
        // Ignore immutable response headers.
      }
      return response;
    } catch (err) {
      return jsonError(err, { correlationId, request, endpoint, operation });
    }
  });
}

export function getClientIp(request: Request): string | null {
  const fwd = request.headers.get('x-forwarded-for');
  if (fwd) return fwd.split(',')[0]?.trim() || null;
  return request.headers.get('x-real-ip') || null;
}
