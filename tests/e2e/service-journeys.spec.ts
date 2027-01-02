import { expect, test } from '@playwright/test';
import {
  E2E_BACKEND_URL,
  getBackendState,
  joinTableViaQr,
  loginStaffViaPin,
  resetBackend,
  TENANTS,
} from './helpers';

test.beforeEach(async () => {
  await resetBackend();
});

test('guest QR order flows through kitchen tracking to customer live status', async ({ browser }) => {
  const guestContext = await browser.newContext();
  const kitchenContext = await browser.newContext();
  const guestPage = await guestContext.newPage();
  const kitchenPage = await kitchenContext.newPage();

  try {
    // 1. Guest scans table QR and joins session
    await joinTableViaQr(guestPage, TENANTS.a.slug, TENANTS.a.table1Qr, 'Ananya');

    // Verify persisted session & participant belong to Tenant A
    let state = await getBackendState();
    const sessionA = state.tables.table_sessions.find((s) => s.restaurant_id === TENANTS.a.id);
    expect(sessionA?.status).toBe('ACTIVE');
    expect(
      state.tables.table_session_participants.some(
        (p) => p.table_session_id === sessionA?.id && p.display_name === 'Ananya'
      )
    ).toBe(true);

    // 2. Guest adds Hyderabadi Biryani (₹300) and places CASH order
    const biryaniCard = guestPage.locator('article, div').filter({ hasText: 'Hyderabadi Biryani' }).filter({ has: guestPage.getByRole('button', { name: /Add to cart/i }) }).last();
    await biryaniCard.getByRole('button', { name: /Add to cart/i }).click();
    await guestPage.goto('/customer/cart');
    await expect(guestPage.getByText('Hyderabadi Biryani')).toBeVisible();
    await guestPage.getByRole('button', { name: /Place order/i }).click();
    await guestPage.waitForURL('**/customer/orders/*');

    const orderUrl = guestPage.url();
    const orderId = orderUrl.split('/').pop()!;
    await expect(guestPage.getByText(/Placed/i).first()).toBeVisible();

    // Verify persisted order, items, payment, alert, and receipt
    state = await getBackendState();
    const persistedOrder = state.tables.orders.find((o) => o.id === orderId);
    expect(persistedOrder).toBeDefined();
    expect(persistedOrder?.restaurant_id).toBe(TENANTS.a.id);
    expect(persistedOrder?.status).toBe('PLACED');
    expect(persistedOrder?.payment_status).toBe('PENDING');
    expect(persistedOrder?.subtotal_paise).toBe(30000);
    expect(persistedOrder?.tax_amount_paise).toBe(1500);
    expect(persistedOrder?.total_amount_paise).toBe(31500);
    expect(state.tables.order_items.some((i) => i.order_id === orderId && i.item_name_snapshot === 'Hyderabadi Biryani')).toBe(true);
    expect(state.tables.payments.some((p) => p.order_id === orderId && p.status === 'PENDING' && p.amount_paise === 31500)).toBe(true);
    expect(state.tables.alerts.some((a) => a.restaurant_id === TENANTS.a.id && a.type === 'NEW_ORDER' && a.related_entity_id === orderId)).toBe(true);
    expect(state.tables.receipts.some((r) => r.order_id === orderId && r.document_type === 'ORDER_CONFIRMATION')).toBe(true);

    // 3. Kitchen logs in via PIN and transitions PLACED -> ACCEPTED -> PREPARING -> READY
    await loginStaffViaPin(kitchenPage, TENANTS.a.slug, TENANTS.a.memberKitchen, '/kitchen');
    await expect(kitchenPage.getByText(`#${persistedOrder!.order_number}`)).toBeVisible();

    await kitchenPage.getByRole('button', { name: 'Accept Order' }).click();
    await expect(kitchenPage.getByRole('button', { name: 'Start Preparing' })).toBeVisible();
    await kitchenPage.getByRole('button', { name: 'Start Preparing' }).click();
    await expect(kitchenPage.getByRole('button', { name: 'Mark Ready for Pickup' })).toBeVisible();
    await kitchenPage.getByRole('button', { name: 'Mark Ready for Pickup' }).click();

    // 4. Customer tracking reflects READY and history persists all transitions
    await guestPage.reload();
    await expect(guestPage.getByText(/Ready/i).first()).toBeVisible();

    state = await getBackendState();
    const history = state.tables.order_status_history
      .filter((h) => h.order_id === orderId)
      .map((h) => h.new_status);
    expect(history).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'READY']);
  } finally {
    await guestContext.close();
    await kitchenContext.close();
  }
});

test('staff serves order, settles cash payment, generates receipt, and respects tenant boundaries', async ({ browser }) => {
  const guestContext = await browser.newContext();
  const kitchenContext = await browser.newContext();
  const waiterContext = await browser.newContext();
  const guestPage = await guestContext.newPage();
  const kitchenPage = await kitchenContext.newPage();
  const waiterPage = await waiterContext.newPage();

  try {
    // Seed an active order through real guest checkout
    await joinTableViaQr(guestPage, TENANTS.a.slug, TENANTS.a.table1Qr, 'Vikram');
    const biryaniCard = guestPage.locator('article, div').filter({ hasText: 'Hyderabadi Biryani' }).filter({ has: guestPage.getByRole('button', { name: /Add to cart/i }) }).last();
    await biryaniCard.getByRole('button', { name: /Add to cart/i }).click();
    await guestPage.goto('/customer/cart');
    await guestPage.getByRole('button', { name: /Place order/i }).click();
    await guestPage.waitForURL('**/customer/orders/*');
    const orderId = guestPage.url().split('/').pop()!;

    // Kitchen brings the order to READY
    await loginStaffViaPin(kitchenPage, TENANTS.a.slug, TENANTS.a.memberKitchen, '/kitchen');
    await kitchenPage.getByRole('button', { name: 'Accept Order' }).click();
    await kitchenPage.getByRole('button', { name: 'Start Preparing' }).click();
    await kitchenPage.getByRole('button', { name: 'Mark Ready for Pickup' }).click();
    await expect(kitchenPage.getByText(/Ready/i).first()).toBeVisible();

    // Waiter logs in, opens table modal, serves order, and settles cash payment (deterministic stub)
    await loginStaffViaPin(waiterPage, TENANTS.a.slug, TENANTS.a.memberWaiter, '/staff');
    await expect(waiterPage.getByRole('button', { name: /Manage Table/i })).toBeVisible();
    await waiterPage.getByRole('button', { name: /Manage Table/i }).click();

    await waiterPage.getByRole('button', { name: 'Confirm Served' }).click();
    await expect(waiterPage.getByRole('button', { name: /Confirm Cash/i })).toBeVisible();
    await Promise.all([
      waiterPage.waitForResponse(
        (res) => res.url().includes('/confirm-cash') && res.status() === 200
      ),
      waiterPage.getByRole('button', { name: /Confirm Cash/i }).click(),
    ]);
    await expect(waiterPage.getByRole('button', { name: /Confirm Cash/i })).toHaveCount(0);

    // Verify persisted payment, receipt upgrade, and audit trail
    const state = await getBackendState();
    const order = state.tables.orders.find((o) => o.id === orderId)!;
    expect(order.status).toBe('SERVED');
    expect(order.payment_status).toBe('SUCCESS');

    const payment = state.tables.payments.find((p) => p.order_id === orderId)!;
    expect(payment.status).toBe('SUCCESS');
    expect(payment.amount_paise).toBe(31500);

    const receipt = state.tables.receipts.find((r) => r.order_id === orderId)!;
    expect(receipt.document_type).toBe('PAYMENT_RECEIPT');
    expect(receipt.snapshot_data.financials.totalPaise).toBe(31500);
    expect(receipt.snapshot_data.financials.paidPaise).toBe(31500);
    expect(receipt.snapshot_data.financials.paymentStatus).toBe('SUCCESS');
    expect(state.tables.staff_audit_logs.some((l) => l.action === 'PAYMENT_CASH_CONFIRMED' && l.entity_id === orderId)).toBe(true);

    // Guest views the settled receipt
    await guestPage.goto(`/customer/bills/${receipt.id}`);
    await expect(guestPage.getByText(receipt.receipt_number)).toBeVisible();
    await expect(guestPage.getByText('PAYMENT RECEIPT')).toBeVisible();

    // Tenant boundary assertions: Tenant A staff must never access Tenant B order, receipt, or floor data
    const floorRes = await waiterPage.request.get('/api/staff/floor');
    expect(floorRes.status()).toBe(200);
    const floorText = await floorRes.text();
    expect(floorText).not.toContain('TENANT_B_SECRET_NOTE');
    expect(floorText).not.toContain(TENANTS.b.orderId);

    const crossReceiptRes = await waiterPage.request.get(`/api/receipts/${TENANTS.b.receiptId}`);
    expect(crossReceiptRes.status()).toBe(403);

    const crossConfirmRes = await waiterPage.request.post(
      `/api/staff/orders/${TENANTS.b.orderId}/confirm-cash`,
      { data: {} }
    );
    expect([403, 404]).toContain(crossConfirmRes.status());
  } finally {
    await guestContext.close();
    await kitchenContext.close();
    await waiterContext.close();
  }
});

test('manager toggles menu item availability and guest checkout enforces it', async ({ browser }) => {
  const managerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const managerPage = await managerContext.newPage();
  const guestPage = await guestContext.newPage();

  try {
    await loginStaffViaPin(managerPage, TENANTS.a.slug, TENANTS.a.memberManager, '/admin');
    await managerPage.goto('/admin/menu');
    await expect(managerPage.getByText('Paneer Tikka Masala')).toBeVisible();

    const paneerCard = managerPage.locator('div').filter({ hasText: 'Paneer Tikka Masala' }).filter({ has: managerPage.getByRole('button', { name: 'Mark out of stock' }) }).last();
    await paneerCard.getByRole('button', { name: 'Mark out of stock' }).click();
    await expect(managerPage.getByRole('button', { name: 'Mark available' }).first()).toBeVisible();

    // Assert persisted availability and audit log
    const state = await getBackendState();
    const paneer = state.tables.menu_items.find((m) => m.id === TENANTS.a.itemPaneer)!;
    expect(paneer.is_available).toBe(false);
    expect(
      state.tables.staff_audit_logs.some(
        (l) => l.restaurant_id === TENANTS.a.id && l.action === 'MENU_ITEM_UPDATED' && l.entity_id === TENANTS.a.itemPaneer
      )
    ).toBe(true);

    // Guest sees out-of-stock state and server rejects direct order attempt
    await joinTableViaQr(guestPage, TENANTS.a.slug, TENANTS.a.table1Qr, 'Neha');
    await expect(guestPage.getByText('Paneer Tikka Masala')).toBeVisible();
    await expect(guestPage.getByText(/Out of stock/i).first()).toBeVisible();

    const blockedRes = await guestPage.request.post('/api/customer/orders', {
      data: {
        items: [{ menuItemId: TENANTS.a.itemPaneer, quantity: 1, customizationIds: [] }],
        paymentMethod: 'CASH',
      },
    });
    expect(blockedRes.status()).toBe(409);

    // Tenant B menu item is never shown in Tenant A admin menu
    await expect(managerPage.getByText('Secret Coastal Curry')).toHaveCount(0);
  } finally {
    await managerContext.close();
    await guestContext.close();
  }
});

test('customer submits complaint feedback on served order and triggers manager alert with tenant isolation', async ({ browser }) => {
  const guestContext = await browser.newContext();
  const kitchenContext = await browser.newContext();
  const waiterContext = await browser.newContext();
  const managerContext = await browser.newContext();
  const guestPage = await guestContext.newPage();
  const kitchenPage = await kitchenContext.newPage();
  const waiterPage = await waiterContext.newPage();
  const managerPage = await managerContext.newPage();

  try {
    await joinTableViaQr(guestPage, TENANTS.a.slug, TENANTS.a.table1Qr, 'Priya');
    const biryaniCard = guestPage.locator('article, div').filter({ hasText: 'Hyderabadi Biryani' }).filter({ has: guestPage.getByRole('button', { name: /Add to cart/i }) }).last();
    await biryaniCard.getByRole('button', { name: /Add to cart/i }).click();
    await guestPage.goto('/customer/cart');
    await guestPage.getByRole('button', { name: /Place order/i }).click();
    await guestPage.waitForURL('**/customer/orders/*');
    const orderId = guestPage.url().split('/').pop()!;

    // Advance to SERVED so order is eligible for feedback
    await loginStaffViaPin(kitchenPage, TENANTS.a.slug, TENANTS.a.memberKitchen, '/kitchen');
    await kitchenPage.getByRole('button', { name: 'Accept Order' }).click();
    await kitchenPage.getByRole('button', { name: 'Start Preparing' }).click();
    await kitchenPage.getByRole('button', { name: 'Mark Ready for Pickup' }).click();

    await loginStaffViaPin(waiterPage, TENANTS.a.slug, TENANTS.a.memberWaiter, '/staff');
    await waiterPage.getByRole('button', { name: /Manage Table/i }).click();
    await waiterPage.getByRole('button', { name: 'Confirm Served' }).click();

    // Guest submits complaint feedback
    await guestPage.goto('/customer/feedback');
    await guestPage.locator('fieldset').filter({ hasText: 'Overall experience' }).getByRole('button', { name: /2/ }).click();
    await guestPage.getByLabel(/Review or suggestion/i).fill('Food arrived lukewarm');
    await guestPage.getByLabel(/Flag this as a complaint/i).check();
    await guestPage.getByRole('button', { name: /Submit feedback/i }).click();
    await expect(guestPage.getByText(/Editing existing submission/i)).toBeVisible();

    // Verify persisted feedback + complaint alert scoped to Tenant A
    const state = await getBackendState();
    const fb = state.tables.feedback.find((f) => f.order_id === orderId);
    expect(fb).toBeDefined();
    expect(fb?.restaurant_id).toBe(TENANTS.a.id);
    expect(fb?.overall_rating).toBe(2);
    expect(fb?.is_complaint).toBe(true);
    expect(fb?.review).toBe('Food arrived lukewarm');
    expect(
      state.tables.alerts.some(
        (a) => a.restaurant_id === TENANTS.a.id && a.type === 'CUSTOMER_FEEDBACK' && a.related_entity_id === fb?.id
      )
    ).toBe(true);

    // Manager sees Tenant A complaint feedback but never Tenant B feedback
    await loginStaffViaPin(managerPage, TENANTS.a.slug, TENANTS.a.memberManager, '/admin');
    await managerPage.goto('/admin/feedback');
    await expect(managerPage.getByText('Food arrived lukewarm')).toBeVisible();
    await expect(managerPage.getByText('TENANT_B_SECRET_FEEDBACK')).toHaveCount(0);
  } finally {
    await guestContext.close();
    await kitchenContext.close();
    await waiterContext.close();
    await managerContext.close();
  }
});

test('E2E backend rejects unsupported or malformed PostgREST filters instead of broadening results', async () => {
  // Direct unsupported operator on GET must fail with 400 (never match all rows)
  const ilikeRes = await fetch(`${E2E_BACKEND_URL}/rest/v1/orders?restaurant_id=ilike.*`);
  expect(ilikeRes.status).toBe(400);
  expect((await ilikeRes.json()).message).toMatch(/Unsupported PostgREST filter expression/i);

  // Negated unsupported operator must also fail loudly
  const notIlikeRes = await fetch(`${E2E_BACKEND_URL}/rest/v1/orders?restaurant_id=not.ilike.*`);
  expect(notIlikeRes.status).toBe(400);
  expect((await notIlikeRes.json()).message).toMatch(/Unsupported PostgREST filter expression/i);

  // Unsupported operator must fail even when the table is empty
  const emptyTableRes = await fetch(`${E2E_BACKEND_URL}/rest/v1/alerts?restaurant_id=cs.{foo}`);
  expect(emptyTableRes.status).toBe(400);
  expect((await emptyTableRes.json()).message).toMatch(/Unsupported PostgREST filter expression/i);

  // Malformed or() and and() branches must fail loudly rather than defaulting to true
  const badOrRes = await fetch(`${E2E_BACKEND_URL}/rest/v1/orders?or=(malformed)`);
  expect(badOrRes.status).toBe(400);
  const badAndRes = await fetch(`${E2E_BACKEND_URL}/rest/v1/orders?or=(and(restaurant_id.eq.${TENANTS.a.id},badclause))`);
  expect(badAndRes.status).toBe(400);

  // Unsupported operator on PATCH must fail without mutating any tenant rows
  const patchRes = await fetch(`${E2E_BACKEND_URL}/rest/v1/orders?restaurant_id=ilike.*`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ special_instructions: 'SHOULD_NOT_APPLY' }),
  });
  expect(patchRes.status).toBe(400);

  // Unsupported operator on DELETE must fail without deleting any tenant rows
  const deleteRes = await fetch(`${E2E_BACKEND_URL}/rest/v1/orders?restaurant_id=ilike.*`, {
    method: 'DELETE',
  });
  expect(deleteRes.status).toBe(400);

  const state = await getBackendState();
  expect(state.tables.orders.some((o) => o.id === TENANTS.b.orderId)).toBe(true);
});
