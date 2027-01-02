import { describe, expect, it } from 'vitest';
import {
  buildMenuItemSnapshot,
  classifyMenuUpdateAction,
  diffMenuSnapshots,
  validateRollbackConcurrency,
} from '@/services/menu/versions';

describe('menu version snapshots & diffing', () => {
  const baseItem = {
    categoryId: '11111111-1111-4111-8111-111111111111',
    name: 'Paneer Tikka',
    description: 'Smoky cottage cheese',
    pricePaise: 29900,
    imageUrl: null,
    dietaryType: 'VEG' as const,
    prepTimeMinutes: 15,
    isAvailable: true,
    availabilityWindows: [{ day: 0 as const, start: '09:00', end: '17:00' }],
    isPopular: true,
    isRecommended: false,
    isArchived: false,
    customizations: [
      {
        groupName: 'Spice',
        optionType: 'VARIANT' as const,
        name: 'Medium',
        priceDeltaPaise: 0,
        isRequired: true,
        maxSelections: 1,
        isAvailable: true,
        displayOrder: 0,
      },
    ],
  };

  it('detects empty diffs cleanly and classifies availability-only updates separately', () => {
    const a = buildMenuItemSnapshot(baseItem);
    const same = buildMenuItemSnapshot(baseItem);
    expect(diffMenuSnapshots(a, same)).toEqual([]);

    const toggled = buildMenuItemSnapshot({ ...baseItem, isAvailable: false });
    const fields = diffMenuSnapshots(a, toggled);
    expect(fields).toEqual(['isAvailable']);
    expect(classifyMenuUpdateAction(fields)).toEqual({
      changeType: 'AVAILABILITY',
      auditAction: 'MENU_ITEM_AVAILABILITY_UPDATED',
    });

    const repriced = buildMenuItemSnapshot({ ...baseItem, pricePaise: 34900, isAvailable: false });
    const priceFields = diffMenuSnapshots(a, repriced);
    expect(priceFields).toEqual(['pricePaise', 'isAvailable']);
    expect(classifyMenuUpdateAction(priceFields)).toEqual({
      changeType: 'UPDATE',
      auditAction: 'MENU_ITEM_UPDATED',
    });
  });

  it('enforces optimistic concurrency against stale version IDs or timestamps', () => {
    expect(
      validateRollbackConcurrency({
        latestVersionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        currentUpdatedAt: '2027-01-01T10:00:00.000Z',
        expectedLatestVersionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        expectedUpdatedAt: '2027-01-01T10:00:00.000Z',
      })
    ).toEqual({ ok: true });

    const staleVersion = validateRollbackConcurrency({
      latestVersionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      currentUpdatedAt: '2027-01-01T10:00:00.000Z',
      expectedLatestVersionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    expect(staleVersion.ok).toBe(false);

    const staleTimestamp = validateRollbackConcurrency({
      latestVersionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      currentUpdatedAt: '2027-01-01T10:05:00.000Z',
      expectedUpdatedAt: '2027-01-01T10:00:00.000Z',
    });
    expect(staleTimestamp.ok).toBe(false);
  });
});
