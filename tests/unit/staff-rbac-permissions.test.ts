import { describe, expect, it } from 'vitest';
import {
  buildRolePermissionMatrix,
  canAssignPermissions,
  OWNER_EXCLUSIVE_PERMISSIONS,
  PERMISSION_CATALOG,
  PERMISSIONS,
  ROLE_DEFAULT_PERMISSIONS,
  validateStaffRolePermissionChange,
} from '@/lib/permissions/rbac';
import { sanitizeAuditLogMetadata } from '@/services/audit/logic';

describe('canonical role-to-permission matrix & RBAC guards (#159)', () => {
  it('derives the owner matrix from RBAC definitions with fixed OWNER system role', () => {
    const matrix = buildRolePermissionMatrix('OWNER', []);
    expect(matrix.permissions).toHaveLength(PERMISSION_CATALOG.length);
    expect(matrix.roles.map((r) => r.role)).toEqual(['OWNER', 'MANAGER', 'WAITER', 'KITCHEN']);

    const owner = matrix.roles.find((r) => r.role === 'OWNER')!;
    expect(owner.isSystemRole).toBe(true);
    expect(owner.assignableOverrides).toEqual([]);
    expect(owner.defaultPermissions).toEqual(ROLE_DEFAULT_PERMISSIONS.OWNER);

    const waiter = matrix.roles.find((r) => r.role === 'WAITER')!;
    expect(waiter.isSystemRole).toBe(false);
    expect(waiter.assignableOverrides).not.toContain(PERMISSIONS.SETTINGS_MANAGE);
    expect(waiter.assignableOverrides).not.toContain(PERMISSIONS.STAFF_MANAGE_OWNERS);
    expect(waiter.assignableOverrides).toContain(PERMISSIONS.ORDERS_CANCEL);
  });

  it('scopes manager matrix visibility to roles and permissions within authority', () => {
    const matrix = buildRolePermissionMatrix('MANAGER', []);
    expect(matrix.roles.map((r) => r.role)).toEqual(['MANAGER', 'WAITER', 'KITCHEN']);
    expect(matrix.assignableRoles).toEqual(['WAITER', 'KITCHEN']);

    for (const ownerOnly of OWNER_EXCLUSIVE_PERMISSIONS) {
      expect(matrix.permissions.some((p) => p.key === ownerOnly)).toBe(false);
    }

    const managerRow = matrix.roles.find((r) => r.role === 'MANAGER')!;
    expect(managerRow.canManage).toBe(false);
    expect(managerRow.assignableOverrides).toEqual([]);

    const waiterRow = matrix.roles.find((r) => r.role === 'WAITER')!;
    expect(waiterRow.canManage).toBe(true);
    expect(waiterRow.assignableOverrides).not.toContain(PERMISSIONS.PAYMENTS_REFUND);
    expect(waiterRow.assignableOverrides).toContain(PERMISSIONS.INVENTORY_VIEW);
  });

  it('blocks self-escalation, self-demotion, self-permission edits, and self-suspension', () => {
    expect(
      validateStaffRolePermissionChange({
        actorRole: 'MANAGER',
        actorMemberId: 'm-mgr',
        actorPermissions: [],
        targetMemberId: 'm-mgr',
        targetRole: 'MANAGER',
        requestedRole: 'OWNER',
      })
    ).toMatchObject({ ok: false, status: 403 });

    expect(
      validateStaffRolePermissionChange({
        actorRole: 'OWNER',
        actorMemberId: 'm-own',
        actorPermissions: [],
        targetMemberId: 'm-own',
        targetRole: 'OWNER',
        requestedRole: 'WAITER',
      })
    ).toMatchObject({ ok: false, status: 403 });

    expect(
      validateStaffRolePermissionChange({
        actorRole: 'OWNER',
        actorMemberId: 'm-own',
        actorPermissions: [],
        targetMemberId: 'm-own',
        targetRole: 'OWNER',
        requestedPermissions: [PERMISSIONS.MENU_MANAGE],
      })
    ).toMatchObject({ ok: false, status: 403 });

    expect(
      validateStaffRolePermissionChange({
        actorRole: 'OWNER',
        actorMemberId: 'm-own',
        actorPermissions: [],
        targetMemberId: 'm-own',
        targetRole: 'OWNER',
        requestedStatus: 'SUSPENDED',
      })
    ).toMatchObject({ ok: false, status: 400 });
  });

  it('blocks owner-exclusive grants to non-owner roles and unknown permission keys', () => {
    expect(
      canAssignPermissions('OWNER', [], [PERMISSIONS.SETTINGS_MANAGE], 'MANAGER')
    ).toBe(false);
    expect(
      canAssignPermissions('MANAGER', [], [PERMISSIONS.STAFF_MANAGE_OWNERS], 'WAITER')
    ).toBe(false);
    expect(
      canAssignPermissions('OWNER', [], ['FAKE_PERMISSION'], 'WAITER')
    ).toBe(false);

    expect(
      validateStaffRolePermissionChange({
        actorRole: 'OWNER',
        actorMemberId: 'm-own',
        actorPermissions: [],
        targetMemberId: 'm-waiter',
        targetRole: 'WAITER',
        requestedPermissions: ['NOT_A_REAL_PERM'],
      })
    ).toMatchObject({ ok: false, status: 400 });

    expect(
      validateStaffRolePermissionChange({
        actorRole: 'OWNER',
        actorMemberId: 'm-own',
        actorPermissions: [],
        targetMemberId: 'm-own-2',
        targetRole: 'MANAGER',
        requestedRole: 'OWNER',
        requestedPermissions: [PERMISSIONS.MENU_MANAGE],
      })
    ).toMatchObject({ ok: false, status: 400 });
  });

  it('normalizes valid override permissions and clears stale overrides on promotion to OWNER', () => {
    const valid = validateStaffRolePermissionChange({
      actorRole: 'OWNER',
      actorMemberId: 'm-own',
      actorPermissions: [],
      targetMemberId: 'm-waiter',
      targetRole: 'WAITER',
      requestedPermissions: [PERMISSIONS.RECEIPTS_VIEW, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.RECEIPTS_VIEW],
    });
    expect(valid).toEqual({
      ok: true,
      normalizedPermissions: [PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.RECEIPTS_VIEW],
    });

    const promoted = validateStaffRolePermissionChange({
      actorRole: 'OWNER',
      actorMemberId: 'm-own',
      actorPermissions: [],
      targetMemberId: 'm-mgr',
      targetRole: 'MANAGER',
      requestedRole: 'OWNER',
    });
    expect(promoted).toEqual({ ok: true, normalizedPermissions: [] });
  });

  it('allowlists versioned before/after role and permission audit metadata', () => {
    const safe = sanitizeAuditLogMetadata({
      targetMemberId: 'member-1',
      previousRole: 'WAITER',
      role: 'KITCHEN',
      previousStatus: 'ACTIVE',
      status: 'ACTIVE',
      previousPermissions: ['INVENTORY_VIEW'],
      permissions: ['INVENTORY_VIEW', 'RECEIPTS_VIEW'],
      previousVersion: 1,
      permissionsVersion: 2,
      pinHash: 'must-be-dropped',
    });
    expect(safe).toEqual({
      targetMemberId: 'member-1',
      previousRole: 'WAITER',
      role: 'KITCHEN',
      previousStatus: 'ACTIVE',
      status: 'ACTIVE',
      previousPermissions: ['INVENTORY_VIEW'],
      permissions: ['INVENTORY_VIEW', 'RECEIPTS_VIEW'],
      previousVersion: 1,
      permissionsVersion: 2,
    });
  });
});
