import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const tables = vi.hoisted(() => ({}) as Record<string, Array<Record<string, unknown>>>);

/** In-memory stand-in for the query builder that really applies the filters. */
function queryRows(table: string) {
  let rows: Row[] = [...(tables[table] ?? [])];
  let max = Number.POSITIVE_INFINITY;
  let range: [number, number] | null = null;
  const time = (value: unknown) => Date.parse(String(value));
  const result = () => ({
    data: range ? rows.slice(range[0], range[1] + 1) : rows.slice(0, max),
    error: null,
    count: rows.length,
  });
  const keep = (test: (row: Row) => boolean) => {
    rows = rows.filter(test);
    return chain;
  };
  const chain = {
    select: () => chain,
    eq: (col: string, value: unknown) => keep((row) => row[col] === value),
    in: (col: string, values: unknown[]) => keep((row) => values.includes(row[col])),
    gte: (col: string, value: string) => keep((row) => time(row[col]) >= time(value)),
    lte: (col: string, value: string) => keep((row) => time(row[col]) <= time(value)),
    lt: (col: string, value: string) => keep((row) => time(row[col]) < time(value)),
    order: (col: string, options?: { ascending?: boolean }) => {
      if (col.endsWith('_at')) {
        const sign = options?.ascending === false ? -1 : 1;
        rows = [...rows].sort((a, b) => sign * (time(a[col]) - time(b[col])));
      }
      return chain;
    },
    limit: (count: number) => {
      max = count;
      return chain;
    },
    range: (from: number, to: number) => {
      range = [from, to];
      return chain;
    },
    returns: async () => result(),
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
  };
  return chain;
}

vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  requireSupabaseDb: () => ({ from: queryRows }),
}));
vi.mock('@/lib/auth/session', () => ({
  requireRestaurantAccess: async () => ({ restaurantId: 'india' }),
}));
vi.mock('@/lib/receipts/pdf', () => ({ generateReceiptPdfBuffer: vi.fn() }));

import { GET as getAdminOrders } from '@/app/api/admin/orders/route';
import { localDateBounds, startOfDayInTimeZone } from '@/services/analytics/logic';
import { listAdminFeedback } from '@/services/feedback';
import { listInventoryWastageReport } from '@/services/inventory';
import { listReceiptsForAdmin, listReceiptsForCustomer } from '@/services/receipts';

// 15 Dec 2026 in India runs from 14 Dec 18:30 UTC to 15 Dec 18:30 UTC.
const INDIA_TIMES: Record<string, string> = {
  'late on 14 Dec': '2026-12-14T18:29:59.999Z',
  'first moment of 15 Dec': '2026-12-14T18:30:00.000Z',
  'last moment of 15 Dec': '2026-12-15T18:29:59.999Z',
  'first moment of 16 Dec': '2026-12-15T18:30:00.000Z',
};
const ON_15_DEC = ['first moment of 15 Dec', 'last moment of 15 Dec'];
const indiaRows = (extra: (id: string, at: string) => Row): Row[] =>
  Object.entries(INDIA_TIMES).map(([id, at]) => ({ id, restaurant_id: 'india', ...extra(id, at) }));
const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
const receipt = (id: string, restaurantId: string, orderId: string, at: string): Row => ({
  id,
  restaurant_id: restaurantId,
  order_id: orderId,
  receipt_number: id,
  generated_at: at,
  snapshot_data: { order: { orderNumber: 1, tableNumber: '1' } },
});

beforeEach(() => {
  for (const name of Object.keys(tables)) delete tables[name];
  tables.restaurants = [
    { id: 'india', timezone: 'Asia/Kolkata' },
    { id: 'new-york', timezone: 'America/New_York' },
  ];
});

describe('local date bounds', () => {
  it('uses an inclusive start and an exclusive end', () => {
    expect(localDateBounds('2026-12-15', '2026-12-15', 'Asia/Kolkata')).toEqual({
      fromIso: '2026-12-14T18:30:00.000Z',
      toExclusiveIso: '2026-12-15T18:30:00.000Z',
    });
    expect(localDateBounds(null, undefined, 'Asia/Kolkata')).toEqual({
      fromIso: null,
      toExclusiveIso: null,
    });
  });

  it.each(['Asia/Kolkata', 'America/New_York', 'Africa/Cairo', 'Asia/Beirut', 'America/Santiago'])(
    'joins neighbouring days without a gap or an overlap in %s',
    (timeZone) => {
      for (let i = 0; i < 365; i += 1) {
        const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
        const next = new Date(Date.UTC(2026, 0, 2 + i)).toISOString().slice(0, 10);
        expect(localDateBounds(day, day, timeZone).toExclusiveIso).toBe(
          localDateBounds(next, next, timeZone).fromIso
        );
      }
    }
  );

  it('covers a 23-hour and a 25-hour day when the clocks change', () => {
    expect(localDateBounds('2026-03-08', '2026-03-08', 'America/New_York')).toEqual({
      fromIso: '2026-03-08T05:00:00.000Z',
      toExclusiveIso: '2026-03-09T04:00:00.000Z',
    });
    expect(localDateBounds('2026-11-01', '2026-11-01', 'America/New_York')).toEqual({
      fromIso: '2026-11-01T04:00:00.000Z',
      toExclusiveIso: '2026-11-02T05:00:00.000Z',
    });
  });

  it('starts at 01:00 when the clocks skip midnight', () => {
    expect(startOfDayInTimeZone('2026-04-24', 'Africa/Cairo').toISOString()).toBe(
      '2026-04-23T22:00:00.000Z'
    );
    expect(startOfDayInTimeZone('2026-03-29', 'Asia/Beirut').toISOString()).toBe(
      '2026-03-28T22:00:00.000Z'
    );
  });
});

// The old code used the server's own time zone, so check more than one.
describe.each(['UTC', 'America/New_York'])('reports on a server in %s', (serverTimeZone) => {
  beforeEach(() => {
    vi.stubEnv('TZ', serverTimeZone);
    return () => vi.unstubAllEnvs();
  });

  it('lists the orders of the selected local date', async () => {
    tables.orders = indiaRows((_, at) => ({ created_at: at }));
    const response = await getAdminOrders(
      new Request('http://localhost/api/admin/orders?from=2026-12-15&to=2026-12-15')
    );
    const body = (await response.json()) as { orders: Array<{ id: string }> };
    expect(ids(body.orders)).toEqual(ON_15_DEC);
  });

  it('lists the feedback of the selected local date', async () => {
    tables.feedback = indiaRows((id, at) => ({ order_id: id, created_at: at, tags: [] }));
    const data = await listAdminFeedback('india', { from: '2026-12-15', to: '2026-12-15' });
    expect(ids(data.feedback)).toEqual(ON_15_DEC);
  });

  it('lists the receipts of the selected local date', async () => {
    tables.receipts = Object.entries(INDIA_TIMES).map(([id, at]) => receipt(id, 'india', id, at));
    const rows = await listReceiptsForAdmin('india', { from: '2026-12-15', to: '2026-12-15' });
    expect(ids(rows)).toEqual(ON_15_DEC);
  });

  it('lists the wastage of the selected local date', async () => {
    tables.stock_movements = indiaRows((_, at) => ({
      movement_type: 'WASTAGE',
      ingredient_id: 'rice',
      quantity_change: -1,
      created_at: at,
    }));
    tables.ingredients = [{ id: 'rice', restaurant_id: 'india', name: 'Rice', unit: 'kg' }];
    const report = await listInventoryWastageReport('india', { from: '2026-12-15', to: '2026-12-15' });
    expect(ids(report.events)).toEqual(ON_15_DEC);
  });

  it("uses each restaurant's own time zone for a customer's receipts", async () => {
    tables.orders = [
      { id: 'order-india', restaurant_id: 'india', customer_id: 'customer' },
      { id: 'order-ny', restaurant_id: 'new-york', customer_id: 'customer' },
    ];
    tables.receipts = [
      // 20:00 UTC on 14 Dec is already 15 Dec in India, but still 14 Dec in New York.
      receipt('india 15 Dec', 'india', 'order-india', '2026-12-14T20:00:00.000Z'),
      receipt('new york 14 Dec', 'new-york', 'order-ny', '2026-12-14T20:00:00.000Z'),
      receipt('new york 15 Dec', 'new-york', 'order-ny', '2026-12-16T04:00:00.000Z'),
      receipt('someone else', 'india', 'order-other', '2026-12-15T10:00:00.000Z'),
    ];
    const customer = { customerId: 'customer' };
    const rows = await listReceiptsForCustomer(customer, { from: '2026-12-15', to: '2026-12-15' });
    expect(rows.map((row) => row.id)).toEqual(['new york 15 Dec', 'india 15 Dec']);
    expect(await listReceiptsForCustomer(customer)).toHaveLength(3);
  });
});

it('rejects a date that does not exist', async () => {
  await expect(listReceiptsForAdmin('india', { from: '2026-02-30' })).rejects.toThrow('YYYY-MM-DD');
});

it.each([{ from: '2026-02-30' }, { to: '2026-02-30' }])(
  'rejects %o for a customer without orders',
  async (filters) => {
    const customer = { customerId: 'customer' };
    await expect(listReceiptsForCustomer(customer, filters)).rejects.toMatchObject({
      message: 'Dates must be valid and use YYYY-MM-DD format.',
      statusCode: 400,
    });
    expect(await listReceiptsForCustomer(customer, { from: '2026-12-15' })).toEqual([]);
  }
);
