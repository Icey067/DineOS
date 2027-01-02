import type { AvailabilityWindow } from '@/services/menu/availability';
import type { DietaryType } from '@/types/database';

export type MenuVersionAction = 'CREATE' | 'UPDATE' | 'AVAILABILITY' | 'DELETE' | 'RESTORE';

export interface MenuCustomizationSnapshot {
  groupName: string;
  optionType: 'VARIANT' | 'ADDON';
  name: string;
  priceDeltaPaise: number;
  isRequired: boolean;
  maxSelections: number;
  isAvailable: boolean;
  displayOrder: number;
}

export interface MenuItemSnapshot {
  categoryId: string;
  name: string;
  description: string | null;
  pricePaise: number;
  imageUrl: string | null;
  dietaryType: DietaryType;
  prepTimeMinutes: number;
  isAvailable: boolean;
  availabilityWindows: AvailabilityWindow[] | null;
  isPopular: boolean;
  isRecommended: boolean;
  isArchived: boolean;
  customizations: MenuCustomizationSnapshot[];
}

export interface MenuItemVersionMetadata {
  versionTag: 'menu_item_version_v1';
  changeType: MenuVersionAction;
  itemName: string;
  changedFields: string[];
  before: MenuItemSnapshot | null;
  after: MenuItemSnapshot;
  restoredFromVersionId: string | null;
  restoredFromVersionNumber: number | null;
}

export interface MenuItemVersionEntry {
  id: string;
  versionNumber: number;
  menuItemId: string;
  restaurantId: string;
  action: MenuVersionAction;
  auditAction: string;
  actorUserId: string | null;
  actorMemberId: string | null;
  actorName: string;
  createdAt: string;
  changedFields: string[];
  before: MenuItemSnapshot | null;
  after: MenuItemSnapshot;
  restoredFromVersionId: string | null;
  restoredFromVersionNumber: number | null;
}

export const MENU_VERSION_ENTITY_TYPE = 'menu_item_version';

export function normalizeAvailabilityWindows(
  windows?: AvailabilityWindow[] | null
): AvailabilityWindow[] | null {
  if (!Array.isArray(windows) || windows.length === 0) {
    return windows === null || windows === undefined ? null : [];
  }
  return windows
    .map((w) => ({
      day: w.day,
      start: w.start,
      end: w.end,
    }))
    .sort((a, b) => a.day - b.day || a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
}

export function normalizeCustomizations(
  customizations: Array<{
    groupName: string;
    optionType: 'VARIANT' | 'ADDON';
    name: string;
    priceDeltaPaise: number;
    isRequired: boolean;
    maxSelections: number;
    isAvailable: boolean;
    displayOrder?: number;
  }> = []
): MenuCustomizationSnapshot[] {
  return customizations
    .map((c, idx) => ({
      groupName: c.groupName,
      optionType: c.optionType,
      name: c.name,
      priceDeltaPaise: c.priceDeltaPaise,
      isRequired: c.isRequired,
      maxSelections: c.maxSelections,
      isAvailable: c.isAvailable,
      displayOrder: c.displayOrder ?? idx,
    }))
    .sort(
      (a, b) =>
        a.displayOrder - b.displayOrder ||
        a.groupName.localeCompare(b.groupName) ||
        a.name.localeCompare(b.name)
    );
}

export function buildMenuItemSnapshot(input: {
  categoryId: string;
  name: string;
  description: string | null;
  pricePaise: number;
  imageUrl: string | null;
  dietaryType: DietaryType;
  prepTimeMinutes: number;
  isAvailable: boolean;
  availabilityWindows?: AvailabilityWindow[] | null;
  isPopular: boolean;
  isRecommended: boolean;
  isArchived?: boolean;
  customizations?: Array<{
    groupName: string;
    optionType: 'VARIANT' | 'ADDON';
    name: string;
    priceDeltaPaise: number;
    isRequired: boolean;
    maxSelections: number;
    isAvailable: boolean;
    displayOrder?: number;
  }>;
}): MenuItemSnapshot {
  return {
    categoryId: input.categoryId,
    name: input.name,
    description: input.description ?? null,
    pricePaise: input.pricePaise,
    imageUrl: input.imageUrl ?? null,
    dietaryType: input.dietaryType,
    prepTimeMinutes: input.prepTimeMinutes,
    isAvailable: Boolean(input.isAvailable),
    availabilityWindows: normalizeAvailabilityWindows(input.availabilityWindows ?? null),
    isPopular: Boolean(input.isPopular),
    isRecommended: Boolean(input.isRecommended),
    isArchived: Boolean(input.isArchived),
    customizations: normalizeCustomizations(input.customizations ?? []),
  };
}

const COMPARED_FIELDS: Array<keyof MenuItemSnapshot> = [
  'categoryId',
  'name',
  'description',
  'pricePaise',
  'imageUrl',
  'dietaryType',
  'prepTimeMinutes',
  'isAvailable',
  'availabilityWindows',
  'isPopular',
  'isRecommended',
  'isArchived',
  'customizations',
];

function stableSerialize(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function diffMenuSnapshots(
  before: MenuItemSnapshot | null,
  after: MenuItemSnapshot
): string[] {
  if (!before) {
    return [...COMPARED_FIELDS];
  }
  const changed: string[] = [];
  for (const field of COMPARED_FIELDS) {
    if (stableSerialize(before[field]) !== stableSerialize(after[field])) {
      changed.push(field);
    }
  }
  return changed;
}

export function classifyMenuUpdateAction(changedFields: string[]): {
  changeType: MenuVersionAction;
  auditAction: string;
} {
  const onlyAvailability =
    changedFields.length > 0 &&
    changedFields.every((f) => f === 'isAvailable' || f === 'availabilityWindows');
  if (onlyAvailability) {
    return {
      changeType: 'AVAILABILITY',
      auditAction: 'MENU_ITEM_AVAILABILITY_UPDATED',
    };
  }
  return {
    changeType: 'UPDATE',
    auditAction: 'MENU_ITEM_UPDATED',
  };
}

export function isMenuVersionMetadata(value: unknown): value is MenuItemVersionMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.versionTag === 'menu_item_version_v1' &&
    typeof obj.changeType === 'string' &&
    Array.isArray(obj.changedFields) &&
    obj.after !== null &&
    typeof obj.after === 'object'
  );
}

export function validateRollbackConcurrency(params: {
  latestVersionId: string | null;
  currentUpdatedAt: string | null;
  expectedLatestVersionId?: string;
  expectedUpdatedAt?: string;
}): { ok: true } | { ok: false; reason: string } {
  if (
    params.expectedLatestVersionId &&
    params.latestVersionId &&
    params.expectedLatestVersionId !== params.latestVersionId
  ) {
    return {
      ok: false,
      reason:
        'This dish was modified after you loaded its version history. Refresh history and review newer changes before restoring.',
    };
  }
  if (
    params.expectedUpdatedAt &&
    params.currentUpdatedAt &&
    new Date(params.expectedUpdatedAt).getTime() !== new Date(params.currentUpdatedAt).getTime()
  ) {
    return {
      ok: false,
      reason:
        'This dish was updated concurrently by another change. Refresh before restoring an older version.',
    };
  }
  return { ok: true };
}
