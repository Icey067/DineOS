import { expect, type Page } from '@playwright/test';

export const E2E_BACKEND_URL =
  process.env.E2E_BACKEND_URL || `http://127.0.0.1:${process.env.E2E_BACKEND_PORT || 3201}`;

export const TENANTS = {
  a: {
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'spice-bistro',
    name: 'Spice Bistro',
    table1Qr: 'spice-t1-qr-token',
    itemBiryani: '11111111-1111-4111-8111-444444444401',
    itemPaneer: '11111111-1111-4111-8111-444444444402',
    memberManager: '11111111-1111-4111-8111-666666666601',
    memberWaiter: '11111111-1111-4111-8111-666666666602',
    memberKitchen: '11111111-1111-4111-8111-666666666603',
  },
  b: {
    id: '99999999-9999-4999-8999-999999999999',
    slug: 'coastal-kitchen',
    name: 'Coastal Kitchen',
    orderId: '99999999-9999-4999-8999-888888888801',
    receiptId: '99999999-9999-4999-8999-aaaaaaaaaa01',
    itemCurry: '99999999-9999-4999-8999-444444444401',
    feedbackId: '99999999-9999-4999-8999-bbbbbbbbbb01',
  },
  pin: '1234',
} as const;

export interface BackendState {
  tables: {
    restaurants: Array<Record<string, unknown>>;
    menu_items: Array<{ id: string; restaurant_id: string; name: string; is_available: boolean; price_paise: number }>;
    table_sessions: Array<{ id: string; restaurant_id: string; table_id: string; status: string }>;
    table_session_participants: Array<{ id: string; restaurant_id: string; table_session_id: string; display_name: string }>;
    orders: Array<{
      id: string;
      restaurant_id: string;
      order_number: number;
      status: string;
      payment_status: string;
      subtotal_paise: number;
      tax_amount_paise: number;
      total_amount_paise: number;
      guest_session_id: string | null;
      table_session_id: string;
    }>;
    order_items: Array<{ id: string; order_id: string; menu_item_id: string; item_name_snapshot: string; quantity: number }>;
    order_status_history: Array<{ id: string; order_id: string; previous_status: string | null; new_status: string }>;
    payments: Array<{ id: string; order_id: string; amount_paise: number; method: string; status: string }>;
    receipts: Array<{
      id: string;
      restaurant_id: string;
      order_id: string;
      receipt_number: string;
      document_type: string;
      snapshot_data: { financials: { totalPaise: number; paidPaise: number; paymentStatus: string } };
    }>;
    feedback: Array<{
      id: string;
      restaurant_id: string;
      order_id: string;
      overall_rating: number;
      is_complaint: boolean;
      review: string | null;
    }>;
    alerts: Array<{ id: string; restaurant_id: string; type: string; title: string; related_entity_id: string | null }>;
    staff_audit_logs: Array<{ id: string; restaurant_id: string; action: string; entity_type: string; entity_id: string | null }>;
  };
  storedFiles: string[];
}

export async function resetBackend(): Promise<void> {
  const res = await fetch(`${E2E_BACKEND_URL}/__e2e/reset`, { method: 'POST' });
  expect(res.ok, 'Failed to reset E2E backend state').toBe(true);
}

export async function getBackendState(): Promise<BackendState> {
  const res = await fetch(`${E2E_BACKEND_URL}/__e2e/state`);
  expect(res.ok, 'Failed to read E2E backend state').toBe(true);
  return res.json() as Promise<BackendState>;
}

export async function joinTableViaQr(
  page: Page,
  slug: string,
  qrToken: string,
  displayName: string
): Promise<void> {
  await page.goto(`/r/${slug}/table/${qrToken}`);
  await expect(page.getByRole('heading', { name: TENANTS.a.name })).toBeVisible();
  await page.getByLabel(/Your name at this table/i).fill(displayName);
  await page.getByRole('button', { name: /Start dining & view menu|Join table & view menu/i }).click();
  await page.waitForURL('**/customer/menu');
  await expect(page.getByText('Hyderabadi Biryani')).toBeVisible();
}

export async function loginStaffViaPin(
  page: Page,
  slug: string,
  memberId: string,
  expectedPathPrefix: string,
  pin = TENANTS.pin
): Promise<void> {
  await page.goto('/login');
  await page.getByRole('button', { name: /Staff PIN/i }).click();
  await page.getByLabel(/Restaurant slug/i).fill(slug);
  await page.getByRole('button', { name: /Load terminal staff/i }).click();
  await page.getByLabel(/Staff member/i).selectOption(memberId);
  await page.getByLabel(/Personal 4-6 digit PIN/i).fill(pin);
  await page.getByRole('button', { name: /Unlock portal/i }).click();
  await page.waitForURL(`**${expectedPathPrefix}**`);
}

export async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`
  ).toBeLessThanOrEqual(metrics.clientWidth + 1);
}
