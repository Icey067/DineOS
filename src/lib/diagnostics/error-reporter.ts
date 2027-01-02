import { AsyncLocalStorage } from 'node:async_hooks';
import { DomainError, ServiceUnavailableError } from '@/lib/errors';
import {
  extractCorrelationId,
  resolveCorrelationId,
  sanitizeCorrelationId,
  type HeaderSource,
} from './correlation';

export type ErrorCategory = 'validation' | 'authorization' | 'database' | 'unexpected';

export interface RequestDiagnosticContext {
  correlationId: string;
  endpoint?: string;
  operation?: string;
}

export interface ErrorDiagnosticContext {
  correlationId?: string;
  request?: { method?: string; url?: string; headers?: HeaderSource } | null;
  headers?: HeaderSource;
  endpoint?: string;
  operation?: string;
  metadata?: Record<string, unknown>;
}

export interface StructuredErrorRecord {
  timestamp: string;
  level: 'warn' | 'error';
  event: 'dineos.application_error';
  correlationId: string;
  category: ErrorCategory;
  statusCode: number;
  endpoint: string | null;
  operation: string | null;
  error: {
    name: string;
    message: string;
    code?: string;
  };
  metadata?: Record<string, unknown>;
}

export type DiagnosticLogSink = (record: StructuredErrorRecord) => void;

export class DatabaseDiagnosticError extends Error {
  readonly code?: string;
  readonly context: string;

  constructor(context: string, code?: string) {
    super(`Database operation failed (${context}).`);
    this.name = 'DatabaseDiagnosticError';
    this.context = context;
    this.code = code;
  }
}

const requestContextStorage = new AsyncLocalStorage<RequestDiagnosticContext>();

const REDACTED = '[REDACTED]';
const MAX_REDACTION_DEPTH = 6;
const SENSITIVE_KEY_RE =
  /(?:pass(?:word|code)?|pin(?:_?hash|_?salt)?|secret|token|auth(?:orization)?|cookie|session|api[-_]?key|signature|razorpay|webhook[-_]?secret|card|cvv|otp|email|phone|mobile|customer[-_]?(?:name|contact)|address|gstin)/i;

export function runWithRequestContext<T>(
  context: RequestDiagnosticContext,
  fn: () => T
): T {
  const correlationId = sanitizeCorrelationId(context.correlationId) ?? resolveCorrelationId();
  return requestContextStorage.run({ ...context, correlationId }, fn);
}

export function getRequestDiagnosticContext(): RequestDiagnosticContext | undefined {
  return requestContextStorage.getStore();
}

export function getActiveCorrelationId(headers?: HeaderSource): string {
  const store = requestContextStorage.getStore();
  return resolveCorrelationId(headers, store?.correlationId);
}

export function sanitizeDiagnosticText(text: string): string {
  let sanitized = text;
  // Redact Bearer / Basic authorization headers
  sanitized = sanitized.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`);
  sanitized = sanitized.replace(/\b(Basic\s+)[A-Za-z0-9+/=]+/gi, `$1${REDACTED}`);
  // Redact credentials embedded in URLs (e.g. postgresql://user:pass@host)
  sanitized = sanitized.replace(/([a-z][a-z0-9+.-]*:\/\/[^:/@\s]+):([^@\s]+)@/gi, `$1:${REDACTED}@`);
  // Redact JWTs
  sanitized = sanitized.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED);
  // Redact Razorpay keys/secrets
  sanitized = sanitized.replace(/\brzp_(?:live|test)_[A-Za-z0-9]+/gi, REDACTED);
  // Redact key=value / key: value secrets
  sanitized = sanitized.replace(
    /\b(password|passcode|pin|secret|token|api_?key|authorization|cookie|signature|cvv)\s*([=:])\s*([^\s,;'"}\]]+)/gi,
    (_m, key, sep) => `${key}${sep}${REDACTED}`
  );
  // Redact email addresses
  sanitized = sanitized.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, REDACTED);
  // Redact phone numbers (10-15 digits with optional +/separators)
  sanitized = sanitized.replace(/(?<!\d)(?:\+?\d[\d\s-]{8,}\d)(?!\d)/g, (match) => {
    const digits = match.replace(/\D/g, '');
    return digits.length >= 10 && digits.length <= 15 ? REDACTED : match;
  });
  return sanitized;
}

export function redactSensitiveData(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeDiagnosticText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return String(value);

  if (depth >= MAX_REDACTION_DEPTH) return '[Truncated]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (value instanceof Date) return value.toISOString();

  if (value instanceof Error) {
    const record: Record<string, unknown> = {
      name: value.name || 'Error',
      message: sanitizeDiagnosticText(value.message || ''),
    };
    const errWithCode = value as Error & { code?: unknown; statusCode?: unknown };
    if (typeof errWithCode.code === 'string' || typeof errWithCode.code === 'number') {
      record.code = errWithCode.code;
    }
    if (typeof errWithCode.statusCode === 'number') {
      record.statusCode = errWithCode.statusCode;
    }
    return record;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, seen, depth + 1));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactSensitiveData(entry, seen, depth + 1);
    }
  }
  return out;
}

function deriveEndpoint(context?: ErrorDiagnosticContext): string | null {
  if (context?.endpoint) return context.endpoint;
  const active = requestContextStorage.getStore();
  if (active?.endpoint) return active.endpoint;
  if (context?.request?.url) {
    try {
      const url = new URL(context.request.url, 'http://localhost');
      const method = context.request.method?.toUpperCase();
      return method ? `${method} ${url.pathname}` : url.pathname;
    } catch {
      return context.request.method ? `${context.request.method.toUpperCase()} ${context.request.url}` : context.request.url;
    }
  }
  return null;
}

function isZodLikeError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      ((err as { name?: unknown }).name === 'ZodError' ||
        Array.isArray((err as { issues?: unknown }).issues))
  );
}

function isPostgrestLikeError(err: unknown): err is { code?: string; message?: string; details?: string } {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; message?: unknown };
  if (typeof rec.code === 'string' && (/^(PGRST|[0-9A-Z]{5}$)/.test(rec.code))) {
    return true;
  }
  return err instanceof DatabaseDiagnosticError;
}

function isAuthErrorLike(err: unknown): err is Error & { statusCode: number } {
  return (
    err instanceof Error &&
    err.name === 'AuthError' &&
    typeof (err as { statusCode?: unknown }).statusCode === 'number'
  );
}

export function classifyApplicationError(err: unknown): {
  category: ErrorCategory;
  statusCode: number;
  name: string;
  code?: string;
} {
  if (isAuthErrorLike(err)) {
    return {
      category: 'authorization',
      statusCode: err.statusCode,
      name: err.name || 'AuthError',
    };
  }

  if (err instanceof ServiceUnavailableError) {
    return {
      category: 'database',
      statusCode: err.statusCode,
      name: err.name || 'ServiceUnavailableError',
    };
  }

  if (err instanceof DomainError) {
    const isAuthStatus = err.statusCode === 401 || err.statusCode === 403;
    return {
      category: isAuthStatus ? 'authorization' : 'validation',
      statusCode: err.statusCode,
      name: err.name || 'DomainError',
    };
  }

  if (isZodLikeError(err) || err instanceof SyntaxError) {
    return {
      category: 'validation',
      statusCode: 400,
      name: err instanceof Error ? err.name : 'ValidationError',
    };
  }

  if (isPostgrestLikeError(err)) {
    return {
      category: 'database',
      statusCode: 500,
      name: err instanceof Error ? err.name : 'DatabaseError',
      ...(typeof err.code === 'string' ? { code: err.code } : {}),
    };
  }

  if (
    err instanceof Error &&
    (err.message.startsWith('Database operation failed') ||
      err.message.startsWith('Expected data from Supabase'))
  ) {
    return {
      category: 'database',
      statusCode: 500,
      name: err.name || 'DatabaseError',
    };
  }

  const name = err instanceof Error && err.name ? err.name : 'UnknownError';
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  return {
    category: 'unexpected',
    statusCode: 500,
    name,
    ...(code ? { code } : {}),
  };
}

export function buildStructuredErrorLog(
  err: unknown,
  context?: ErrorDiagnosticContext
): StructuredErrorRecord {
  const active = requestContextStorage.getStore();
  const correlationId =
    sanitizeCorrelationId(context?.correlationId) ??
    extractCorrelationId(context?.headers ?? context?.request?.headers) ??
    sanitizeCorrelationId(active?.correlationId) ??
    resolveCorrelationId();

  const classification = classifyApplicationError(err);
  const rawMessage =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : String(err);

  const sanitizedMetadata =
    context?.metadata !== undefined
      ? (redactSensitiveData(context.metadata) as Record<string, unknown>)
      : undefined;

  return {
    timestamp: new Date().toISOString(),
    level: classification.statusCode >= 500 ? 'error' : 'warn',
    event: 'dineos.application_error',
    correlationId,
    category: classification.category,
    statusCode: classification.statusCode,
    endpoint: deriveEndpoint(context),
    operation: context?.operation ?? active?.operation ?? null,
    error: {
      name: classification.name,
      message: sanitizeDiagnosticText(rawMessage),
      ...(classification.code ? { code: classification.code } : {}),
    },
    ...(sanitizedMetadata && Object.keys(sanitizedMetadata).length > 0
      ? { metadata: sanitizedMetadata }
      : {}),
  };
}

function defaultDiagnosticSink(record: StructuredErrorRecord): void {
  console.error(JSON.stringify(record));
}

export function reportApplicationError(
  err: unknown,
  context?: ErrorDiagnosticContext,
  sink: DiagnosticLogSink = defaultDiagnosticSink
): StructuredErrorRecord | null {
  try {
    const record = buildStructuredErrorLog(err, context);
    sink(record);
    return record;
  } catch {
    // Diagnostic logging failures must never disrupt normal request processing.
    return null;
  }
}
