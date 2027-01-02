import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { AuthError } from '@/lib/auth/session';
import { throwSupabaseError } from '@/lib/db';
import {
  CORRELATION_ID_HEADER,
  extractCorrelationId,
  resolveCorrelationId,
  sanitizeCorrelationId,
} from '@/lib/diagnostics/correlation';
import {
  buildStructuredErrorLog,
  classifyApplicationError,
  DatabaseDiagnosticError,
  redactSensitiveData,
  reportApplicationError,
  runWithRequestContext,
  sanitizeDiagnosticText,
} from '@/lib/diagnostics/error-reporter';
import { DomainError, ServiceUnavailableError } from '@/lib/errors';
import { jsonError, withApiDiagnostics } from '@/lib/http/responses';

describe('Request Correlation Helpers', () => {
  it('propagates valid x-correlation-id or x-request-id headers and generates safe fallbacks', () => {
    const h1 = new Headers({ 'x-correlation-id': 'req-order-123_abc' });
    expect(extractCorrelationId(h1)).toBe('req-order-123_abc');
    expect(resolveCorrelationId(h1)).toBe('req-order-123_abc');

    const h2 = new Headers({ 'x-request-id': 'trace:9981' });
    expect(extractCorrelationId(h2)).toBe('trace:9981');

    // Rejects CRLF / spaces / injection payloads
    expect(sanitizeCorrelationId('bad id\r\nInjected: 1')).toBeNull();
    const generated = resolveCorrelationId({ 'x-correlation-id': 'bad id with spaces' });
    expect(generated).toMatch(/^[A-Za-z0-9._:-]+$/);
    expect(generated).not.toContain(' ');
  });
});

describe('Error Classification & Structured Diagnostics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('classifies validation, authorization, database, and unexpected errors accurately', () => {
    expect(classifyApplicationError(new DomainError('Invalid quantity', 400))).toMatchObject({
      category: 'validation',
      statusCode: 400,
    });
    expect(classifyApplicationError(new SyntaxError('Unexpected token'))).toMatchObject({
      category: 'validation',
      statusCode: 400,
    });
    expect(classifyApplicationError(new AuthError('Authentication required.', 401))).toMatchObject({
      category: 'authorization',
      statusCode: 401,
    });
    expect(classifyApplicationError(new DomainError('Insufficient permissions.', 403))).toMatchObject({
      category: 'authorization',
      statusCode: 403,
    });
    expect(classifyApplicationError(new ServiceUnavailableError())).toMatchObject({
      category: 'database',
      statusCode: 503,
    });
    expect(classifyApplicationError(new DatabaseDiagnosticError('orders.create', '23505'))).toMatchObject({
      category: 'database',
      statusCode: 500,
      code: '23505',
    });
    expect(classifyApplicationError({ code: 'PGRST116', message: 'No rows' })).toMatchObject({
      category: 'database',
      statusCode: 500,
      code: 'PGRST116',
    });
    expect(classifyApplicationError(new Error('Something exploded'))).toMatchObject({
      category: 'unexpected',
      statusCode: 500,
    });
  });

  it('includes endpoint, operation, correlationId, and ISO timestamp in structured records', () => {
    const record = runWithRequestContext(
      { correlationId: 'corr-ctx-77', endpoint: 'POST /api/orders', operation: 'orders.create' },
      () => buildStructuredErrorLog(new DomainError('Missing items', 400))
    );

    expect(record.event).toBe('dineos.application_error');
    expect(record.level).toBe('warn');
    expect(record.correlationId).toBe('corr-ctx-77');
    expect(record.endpoint).toBe('POST /api/orders');
    expect(record.operation).toBe('orders.create');
    expect(record.category).toBe('validation');
    expect(record.statusCode).toBe(400);
    expect(Date.parse(record.timestamp)).not.toBeNaN();
  });

  it('redacts passwords, tokens, payment secrets, emails, phones, and circular objects', () => {
    const raw =
      'Bearer secret.jwt.token postgresql://admin:supersecret@db.internal:5432/app rzp_live_abc123XYZ customer=guest@example.com phone=+919876543210 password=letmein';
    const sanitized = sanitizeDiagnosticText(raw);
    expect(sanitized).not.toContain('secret.jwt.token');
    expect(sanitized).not.toContain('supersecret');
    expect(sanitized).not.toContain('rzp_live_abc123XYZ');
    expect(sanitized).not.toContain('guest@example.com');
    expect(sanitized).not.toContain('9876543210');
    expect(sanitized).not.toContain('letmein');
    expect(sanitized).toContain('[REDACTED]');

    const cyclic: Record<string, unknown> = {
      pin: '1234',
      password: 'hunter2',
      razorpay_signature: 'sig_999',
      customerPhone: '+91 98111 22333',
      nested: { token: 'tok-xyz', safeOrderId: 'ord-42' },
    };
    cyclic.self = cyclic;

    const clean = redactSensitiveData(cyclic) as Record<string, unknown>;
    expect(clean.pin).toBe('[REDACTED]');
    expect(clean.password).toBe('[REDACTED]');
    expect(clean.razorpay_signature).toBe('[REDACTED]');
    expect(clean.customerPhone).toBe('[REDACTED]');
    expect((clean.nested as Record<string, unknown>).token).toBe('[REDACTED]');
    expect((clean.nested as Record<string, unknown>).safeOrderId).toBe('ord-42');
    expect(clean.self).toBe('[Circular]');
  });

  it('never throws or breaks request processing when diagnostic logging fails', () => {
    const throwingSink = () => {
      throw new Error('sink disk full');
    };
    expect(() =>
      reportApplicationError(new Error('boom'), { operation: 'test.op' }, throwingSink)
    ).not.toThrow();

    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('stderr closed');
    });
    const res = jsonError(new DomainError('Invalid input', 400), {
      headers: new Headers({ 'x-correlation-id': 'corr-safe-1' }),
      operation: 'orders.validate',
    });
    expect(res.status).toBe(400);
    expect(res.headers.get(CORRELATION_ID_HEADER)).toBe('corr-safe-1');
  });

  it('preserves API error contracts in jsonError and withApiDiagnostics', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const errRes = await withApiDiagnostics(
      new Request('http://localhost/api/payments/razorpay/verify', {
        method: 'POST',
        headers: { 'x-correlation-id': 'corr-pay-10' },
      }),
      'payments.razorpay.verify',
      async () => {
        throw new Error('unexpected crash for user@example.com with rzp_live_secret999');
      }
    );

    expect(errRes.status).toBe(500);
    expect(errRes.headers.get(CORRELATION_ID_HEADER)).toBe('corr-pay-10');
    await expect(errRes.json()).resolves.toEqual({
      error: 'An unexpected server error occurred. Please try again.',
    });

    expect(spy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(logged.correlationId).toBe('corr-pay-10');
    expect(logged.endpoint).toBe('POST /api/payments/razorpay/verify');
    expect(logged.operation).toBe('payments.razorpay.verify');
    expect(JSON.stringify(logged)).not.toContain('user@example.com');
    expect(JSON.stringify(logged)).not.toContain('rzp_live_secret999');

    const okRes = await withApiDiagnostics(
      new Request('http://localhost/api/health', { method: 'GET' }),
      'health.check',
      async () => NextResponse.json({ ok: true })
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get(CORRELATION_ID_HEADER)).toBeTruthy();
  });

  it('logs redacted structured database errors and still parses RPC domain errors in throwSupabaseError', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() =>
      throwSupabaseError(
        {
          code: '23505',
          message: 'duplicate key for email guest@example.com',
          details: '',
          hint: '',
          name: 'PostgrestError',
          toJSON: () => ({ code: '23505', message: 'duplicate key', details: '', hint: '', name: 'PostgrestError' }),
        } as unknown as Parameters<typeof throwSupabaseError>[0],
        'customers.insert'
      )
    ).toThrow('Database operation failed (customers.insert).');

    expect(spy).toHaveBeenCalledTimes(1);
    const payload = String(spy.mock.calls[0]?.[0]);
    expect(payload).not.toContain('guest@example.com');
    expect(payload).toContain('database.customers.insert');
  });
});
