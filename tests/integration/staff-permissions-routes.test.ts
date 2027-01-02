import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@/lib/permissions/rbac';

const mocks = vi.hoisted(() => ({
  requireRestaurantAccess: vi.fn(),
  getRolePermissionMatrix: vi.fn(),
  listRolePermissionHistory: vi.fn(),
  updateStaffMember: vi.fn(),
}));

vi.mock('@/lib/auth/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/session')>();
  return {
    ...actual,
    requireRestaurantAccess: mocks.requireRestaurantAccess,
  };
});

vi.mock('@/services/staff', () => ({
  getRolePermissionMatrix: mocks.getRolePermissionMatrix,
  listRolePermissionHistory: mocks.listRolePermissionHistory,
  updateStaffMember: mocks.updateStaffMember,
}));

import { GET as getPermissions } from '@/app/api/staff/permissions/route';
import { GET as getHistory } from '@/app/api/staff/permissions/history/route';
import { PATCH as patchMember } from '@/app/api/staff/[memberId]/route';
import { DomainError } from '@/lib/errors';

const MEMBER_ID = '11111111-1111-4111-8111-111111111111';

describe('staff role & permission API routes (#159)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('enforces STAFF_MANAGE_FLOOR permission on matrix and history routes', async () => {
    mocks.requireRestaurantAccess.mockRejectedValueOnce(new DomainError('Forbidden', 403));
    expect((await getPermissions()).status).toBe(403);
    expect(mocks.requireRestaurantAccess).toHaveBeenCalledWith(
      ['OWNER', 'MANAGER'],
      PERMISSIONS.STAFF_MANAGE_FLOOR
    );

    mocks.requireRestaurantAccess.mockResolvedValueOnce({
      userId: 'u1',
      memberId: 'm1',
      restaurantId: 'r1',
      role: 'MANAGER',
      permissions: [],
    });
    mocks.listRolePermissionHistory.mockResolvedValueOnce([]);
    const histRes = await getHistory();
    expect(histRes.status).toBe(200);
    expect(await histRes.json()).toEqual({ history: [] });
  });

  it('propagates 403/404/409 enforcement errors from PATCH /api/staff/[memberId]', async () => {
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'u1',
      memberId: 'm-mgr',
      restaurantId: 'r1',
      role: 'MANAGER',
      permissions: [],
    });

    mocks.updateStaffMember.mockRejectedValueOnce(
      new DomainError('Cannot manage a OWNER member.', 403)
    );
    const ownerRes = await patchMember(
      new Request(`http://localhost/api/staff/${MEMBER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'WAITER' }),
      }),
      { params: Promise.resolve({ memberId: MEMBER_ID }) }
    );
    expect(ownerRes.status).toBe(403);

    mocks.updateStaffMember.mockRejectedValueOnce(
      new DomainError('Cannot remove, suspend, or demote the last active owner of this restaurant.', 409)
    );
    const lastOwnerRes = await patchMember(
      new Request(`http://localhost/api/staff/${MEMBER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'SUSPENDED' }),
      }),
      { params: Promise.resolve({ memberId: MEMBER_ID }) }
    );
    expect(lastOwnerRes.status).toBe(409);

    mocks.updateStaffMember.mockRejectedValueOnce(new DomainError('Staff member not found.', 404));
    const crossTenantRes = await patchMember(
      new Request(`http://localhost/api/staff/${MEMBER_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'KITCHEN' }),
      }),
      { params: Promise.resolve({ memberId: MEMBER_ID }) }
    );
    expect(crossTenantRes.status).toBe(404);
  });
});
