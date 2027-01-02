import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflow,
  joinTableViaQr,
  loginStaffViaPin,
  resetBackend,
  TENANTS,
} from './helpers';

test.beforeEach(async () => {
  await resetBackend();
});

test('customer QR, menu, and cart render without horizontal overflow @mobile', async ({ page }) => {
  await page.goto(`/r/${TENANTS.a.slug}/table/${TENANTS.a.table1Qr}`);
  await expect(page.getByRole('heading', { name: TENANTS.a.name })).toBeVisible();
  await assertNoHorizontalOverflow(page);

  await page.getByRole('button', { name: /Start dining & view menu|Join table & view menu/i }).click();
  await page.waitForURL('**/customer/menu');
  await expect(page.getByText('Hyderabadi Biryani')).toBeVisible();
  await assertNoHorizontalOverflow(page);

  const biryaniCard = page.locator('article, div').filter({ hasText: 'Hyderabadi Biryani' }).filter({ has: page.getByRole('button', { name: /Add to cart/i }) }).last();
  await biryaniCard.getByRole('button', { name: /Add to cart/i }).click();
  await page.goto('/customer/cart');
  await expect(page.getByRole('button', { name: /Place order/i })).toBeVisible();
  await assertNoHorizontalOverflow(page);
});

test('staff floor and kitchen display render cleanly on tablet viewport @tablet', async ({ browser }) => {
  const guestContext = await browser.newContext();
  const staffContext = await browser.newContext({ viewport: { width: 768, height: 1024 } });
  const kitchenContext = await browser.newContext({ viewport: { width: 768, height: 1024 } });
  const guestPage = await guestContext.newPage();
  const staffPage = await staffContext.newPage();
  const kitchenPage = await kitchenContext.newPage();

  try {
    await joinTableViaQr(guestPage, TENANTS.a.slug, TENANTS.a.table1Qr, 'Tablet Guest');
    const biryaniCard = guestPage.locator('article, div').filter({ hasText: 'Hyderabadi Biryani' }).filter({ has: guestPage.getByRole('button', { name: /Add to cart/i }) }).last();
    await biryaniCard.getByRole('button', { name: /Add to cart/i }).click();
    await guestPage.goto('/customer/cart');
    await guestPage.getByRole('button', { name: /Place order/i }).click();
    await guestPage.waitForURL('**/customer/orders/*');

    await loginStaffViaPin(kitchenPage, TENANTS.a.slug, TENANTS.a.memberKitchen, '/kitchen');
    await expect(kitchenPage.getByRole('button', { name: 'Accept Order' })).toBeVisible();
    await assertNoHorizontalOverflow(kitchenPage);

    await loginStaffViaPin(staffPage, TENANTS.a.slug, TENANTS.a.memberWaiter, '/staff');
    await expect(staffPage.getByText('T1').first()).toBeVisible();
    await assertNoHorizontalOverflow(staffPage);
  } finally {
    await guestContext.close();
    await staffContext.close();
    await kitchenContext.close();
  }
});
