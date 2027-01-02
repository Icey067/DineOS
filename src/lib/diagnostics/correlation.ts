export const CORRELATION_ID_HEADER = 'x-correlation-id';
export const REQUEST_ID_HEADER = 'x-request-id';

const SAFE_CORRELATION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export type HeaderSource =
  | Headers
  | { get(name: string): string | null | undefined }
  | Record<string, string | string[] | undefined>
  | null
  | undefined;

export function sanitizeCorrelationId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_CORRELATION_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function generateCorrelationId(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `corr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readHeaderValue(headers: HeaderSource, targetName: string): string | null {
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get(name: string): string | null | undefined }).get(targetName) ?? null;
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const lower = targetName.toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() !== lower) continue;
    if (Array.isArray(value)) return value[0] ?? null;
    return value ?? null;
  }
  return null;
}

export function extractCorrelationId(headers: HeaderSource): string | null {
  return (
    sanitizeCorrelationId(readHeaderValue(headers, CORRELATION_ID_HEADER)) ??
    sanitizeCorrelationId(readHeaderValue(headers, REQUEST_ID_HEADER))
  );
}

export function resolveCorrelationId(
  headers?: HeaderSource,
  fallbackId?: string | null
): string {
  return (
    extractCorrelationId(headers) ??
    sanitizeCorrelationId(fallbackId) ??
    generateCorrelationId()
  );
}
