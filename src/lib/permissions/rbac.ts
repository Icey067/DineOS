export type MemberRole = 'OWNER' | 'MANAGER' | 'WAITER' | 'KITCHEN' | 'CUSTOMER';

export const PERMISSIONS = {
  SETTINGS_MANAGE: 'SETTINGS_MANAGE',
  PRICING_MANAGE: 'PRICING_MANAGE',
  STAFF_MANAGE_OWNERS: 'STAFF_MANAGE_OWNERS',
  STAFF_MANAGE_MANAGERS: 'STAFF_MANAGE_MANAGERS',
  STAFF_MANAGE_FLOOR: 'STAFF_MANAGE_FLOOR',
  MENU_MANAGE: 'MENU_MANAGE',
  TABLES_MANAGE: 'TABLES_MANAGE',
  QR_MANAGE: 'QR_MANAGE',
  ORDERS_VIEW: 'ORDERS_VIEW',
  ORDERS_KITCHEN_UPDATE: 'ORDERS_KITCHEN_UPDATE',
  ORDERS_WAITER_UPDATE: 'ORDERS_WAITER_UPDATE',
  ORDERS_CANCEL: 'ORDERS_CANCEL',
  PAYMENTS_VIEW: 'PAYMENTS_VIEW',
  PAYMENTS_CONFIRM_CASH: 'PAYMENTS_CONFIRM_CASH',
  PAYMENTS_REFUND: 'PAYMENTS_REFUND',
  INVENTORY_VIEW: 'INVENTORY_VIEW',
  INVENTORY_MANAGE: 'INVENTORY_MANAGE',
  RECEIPTS_VIEW: 'RECEIPTS_VIEW',
  FEEDBACK_VIEW: 'FEEDBACK_VIEW',
  ALERTS_MANAGE: 'ALERTS_MANAGE',
  ANALYTICS_VIEW: 'ANALYTICS_VIEW',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ALL_PERMISSIONS: Permission[] = Object.values(PERMISSIONS);

export const OWNER_EXCLUSIVE_PERMISSIONS: readonly Permission[] = [
  PERMISSIONS.SETTINGS_MANAGE,
  PERMISSIONS.STAFF_MANAGE_OWNERS,
];

export const STAFF_ROLES: readonly MemberRole[] = ['OWNER', 'MANAGER', 'WAITER', 'KITCHEN'];

/** Fixed system roles always carry their full default permission set and cannot use partial overrides. */
export const FIXED_SYSTEM_ROLES: readonly MemberRole[] = ['OWNER'];

export interface PermissionCatalogEntry {
  key: Permission;
  label: string;
  category: 'Administration' | 'Menu & Tables' | 'Orders' | 'Payments & Billing' | 'Inventory' | 'Operations';
  description: string;
  ownerOnly: boolean;
}

export const PERMISSION_CATALOG: readonly PermissionCatalogEntry[] = [
  { key: PERMISSIONS.SETTINGS_MANAGE, label: 'Manage restaurant settings', category: 'Administration', description: 'Core profile, tax/GST setup, and payment credentials.', ownerOnly: true },
  { key: PERMISSIONS.STAFF_MANAGE_OWNERS, label: 'Manage owners & managers', category: 'Administration', description: 'Invite, promote, demote, or revoke OWNER and MANAGER roles.', ownerOnly: true },
  { key: PERMISSIONS.STAFF_MANAGE_MANAGERS, label: 'Manage manager roles', category: 'Administration', description: 'Manage manager-level team assignments.', ownerOnly: false },
  { key: PERMISSIONS.STAFF_MANAGE_FLOOR, label: 'Manage floor & kitchen staff', category: 'Administration', description: 'View directory and manage WAITER and KITCHEN members.', ownerOnly: false },
  { key: PERMISSIONS.PRICING_MANAGE, label: 'Manage pricing & promo codes', category: 'Administration', description: 'Configure service charges, discount rules, and promo codes.', ownerOnly: false },
  { key: PERMISSIONS.MENU_MANAGE, label: 'Manage menu & categories', category: 'Menu & Tables', description: 'Create, edit, archive items and toggle availability.', ownerOnly: false },
  { key: PERMISSIONS.TABLES_MANAGE, label: 'Manage tables', category: 'Menu & Tables', description: 'Create, edit, and assign dining tables.', ownerOnly: false },
  { key: PERMISSIONS.QR_MANAGE, label: 'Manage QR codes', category: 'Menu & Tables', description: 'Generate, rotate, download, and revoke table QR tokens.', ownerOnly: false },
  { key: PERMISSIONS.ORDERS_VIEW, label: 'View orders', category: 'Orders', description: 'Read restaurant orders and kitchen queues.', ownerOnly: false },
  { key: PERMISSIONS.ORDERS_KITCHEN_UPDATE, label: 'Advance kitchen statuses', category: 'Orders', description: 'Accept, prepare, and mark orders ready.', ownerOnly: false },
  { key: PERMISSIONS.ORDERS_WAITER_UPDATE, label: 'Advance service statuses', category: 'Orders', description: 'Mark orders served or completed.', ownerOnly: false },
  { key: PERMISSIONS.ORDERS_CANCEL, label: 'Cancel & void orders', category: 'Orders', description: 'Cancel open orders and perform item-level voids.', ownerOnly: false },
  { key: PERMISSIONS.PAYMENTS_VIEW, label: 'View payments', category: 'Payments & Billing', description: 'Inspect payment records and reconciliation views.', ownerOnly: false },
  { key: PERMISSIONS.PAYMENTS_CONFIRM_CASH, label: 'Confirm cash payments', category: 'Payments & Billing', description: 'Settle unpaid cash bills at the table.', ownerOnly: false },
  { key: PERMISSIONS.PAYMENTS_REFUND, label: 'Issue refunds', category: 'Payments & Billing', description: 'Initiate and reconcile payment refunds.', ownerOnly: false },
  { key: PERMISSIONS.RECEIPTS_VIEW, label: 'View receipts', category: 'Payments & Billing', description: 'Access order confirmations, receipts, and GST invoices.', ownerOnly: false },
  { key: PERMISSIONS.INVENTORY_VIEW, label: 'View inventory', category: 'Inventory', description: 'Read stock levels, batches, and low-stock alerts.', ownerOnly: false },
  { key: PERMISSIONS.INVENTORY_MANAGE, label: 'Manage inventory', category: 'Inventory', description: 'Adjust stock, run stocktakes, and manage procurement.', ownerOnly: false },
  { key: PERMISSIONS.FEEDBACK_VIEW, label: 'View feedback', category: 'Operations', description: 'Read customer ratings and complaint reviews.', ownerOnly: false },
  { key: PERMISSIONS.ALERTS_MANAGE, label: 'Manage floor alerts', category: 'Operations', description: 'Acknowledge, assign, and resolve operational alerts.', ownerOnly: false },
  { key: PERMISSIONS.ANALYTICS_VIEW, label: 'View analytics', category: 'Operations', description: 'Access financial and operational analytics reports.', ownerOnly: false },
];

export function isKnownPermission(value: string): value is Permission {
  return ALL_PERMISSIONS.includes(value as Permission);
}

export function isOwnerExclusivePermission(permission: Permission): boolean {
  return OWNER_EXCLUSIVE_PERMISSIONS.includes(permission);
}

export function normalizePermissions(raw: readonly string[] = []): Permission[] {
  const unique = new Set<Permission>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (isKnownPermission(trimmed)) unique.add(trimmed);
  }
  return Array.from(unique).sort();
}

export const ROLE_DEFAULT_PERMISSIONS: Record<MemberRole, readonly Permission[]> = {
  OWNER: ALL_PERMISSIONS,
  MANAGER: [
    PERMISSIONS.STAFF_MANAGE_FLOOR,
    PERMISSIONS.PRICING_MANAGE,
    PERMISSIONS.MENU_MANAGE,
    PERMISSIONS.TABLES_MANAGE,
    PERMISSIONS.QR_MANAGE,
    PERMISSIONS.ORDERS_VIEW,
    PERMISSIONS.ORDERS_KITCHEN_UPDATE,
    PERMISSIONS.ORDERS_WAITER_UPDATE,
    PERMISSIONS.ORDERS_CANCEL,
    PERMISSIONS.PAYMENTS_VIEW,
    PERMISSIONS.PAYMENTS_CONFIRM_CASH,
    PERMISSIONS.INVENTORY_VIEW,
    PERMISSIONS.INVENTORY_MANAGE,
    PERMISSIONS.RECEIPTS_VIEW,
    PERMISSIONS.FEEDBACK_VIEW,
    PERMISSIONS.ALERTS_MANAGE,
    PERMISSIONS.ANALYTICS_VIEW,
  ],
  KITCHEN: [
    PERMISSIONS.ORDERS_VIEW,
    PERMISSIONS.ORDERS_KITCHEN_UPDATE,
    PERMISSIONS.INVENTORY_VIEW,
  ],
  WAITER: [
    PERMISSIONS.ORDERS_VIEW,
    PERMISSIONS.ORDERS_WAITER_UPDATE,
    PERMISSIONS.PAYMENTS_CONFIRM_CASH,
    PERMISSIONS.ALERTS_MANAGE,
  ],
  CUSTOMER: [],
};

export const ROLE_PORTAL_ROUTES: Record<MemberRole, string> = {
  OWNER: '/admin',
  MANAGER: '/admin',
  KITCHEN: '/kitchen',
  WAITER: '/staff',
  CUSTOMER: '/customer',
};

export const ROLE_LABELS: Record<MemberRole, string> = {
  OWNER: 'Owner',
  MANAGER: 'Manager',
  KITCHEN: 'Kitchen',
  WAITER: 'Floor Staff',
  CUSTOMER: 'Customer',
};

export function getPortalRouteForRole(role: MemberRole): string {
  return ROLE_PORTAL_ROUTES[role] || '/customer';
}

export function getEffectivePermissions(role: MemberRole, explicitPermissions: string[] = []): Permission[] {
  const defaults = ROLE_DEFAULT_PERMISSIONS[role] ?? [];
  const allowedSet = new Set<Permission>(defaults);
  // Explicit overrides can only grant permissions that exist in ALL_PERMISSIONS,
  // and non-OWNER roles can never hold OWNER-exclusive permissions.
  for (const p of explicitPermissions) {
    if (!ALL_PERMISSIONS.includes(p as Permission)) continue;
    if (role !== 'OWNER' && (p === PERMISSIONS.SETTINGS_MANAGE || p === PERMISSIONS.STAFF_MANAGE_OWNERS)) {
      continue;
    }
    allowedSet.add(p as Permission);
  }
  return Array.from(allowedSet);
}

export function hasPermission(
  role: MemberRole,
  explicitPermissions: string[] | undefined,
  required: Permission
): boolean {
  if (role === 'OWNER') return true;
  const effective = getEffectivePermissions(role, explicitPermissions ?? []);
  return effective.includes(required);
}

export function canInviteRole(inviterRole: MemberRole, targetRole: MemberRole): boolean {
  if (targetRole === 'CUSTOMER') return false;
  if (inviterRole === 'OWNER') {
    return targetRole === 'OWNER' || targetRole === 'MANAGER' || targetRole === 'WAITER' || targetRole === 'KITCHEN';
  }
  if (inviterRole === 'MANAGER') {
    return targetRole === 'WAITER' || targetRole === 'KITCHEN';
  }
  return false;
}

export function canManageMember(
  actorRole: MemberRole,
  targetRole: MemberRole
): boolean {
  if (actorRole === 'OWNER') return true;
  if (actorRole === 'MANAGER') {
    return targetRole === 'WAITER' || targetRole === 'KITCHEN';
  }
  return false;
}

export function canAssignPermissions(
  actorRole: MemberRole,
  actorExplicitPermissions: string[],
  requestedPermissions: string[],
  targetRole?: MemberRole
): boolean {
  // Reject unknown permission keys outright.
  if (!requestedPermissions.every((p) => isKnownPermission(p))) {
    return false;
  }
  // Never store owner-exclusive permission overrides on non-OWNER roles.
  if (
    targetRole &&
    targetRole !== 'OWNER' &&
    requestedPermissions.some((p) => isOwnerExclusivePermission(p as Permission))
  ) {
    return false;
  }
  if (actorRole === 'OWNER') {
    return true;
  }
  if (requestedPermissions.some((p) => isOwnerExclusivePermission(p as Permission))) {
    return false;
  }
  const actorPerms = new Set(getEffectivePermissions(actorRole, actorExplicitPermissions));
  return requestedPermissions.every((p) => actorPerms.has(p as Permission));
}

export function getAssignableRoles(actorRole: MemberRole): MemberRole[] {
  return STAFF_ROLES.filter((role) => canInviteRole(actorRole, role));
}

export function getAssignablePermissionsForRole(
  actorRole: MemberRole,
  actorExplicitPermissions: string[],
  targetRole: MemberRole
): Permission[] {
  if (!canInviteRole(actorRole, targetRole)) return [];
  if (FIXED_SYSTEM_ROLES.includes(targetRole)) return [];
  const defaults = new Set<Permission>(ROLE_DEFAULT_PERMISSIONS[targetRole] ?? []);
  const actorPerms = new Set(getEffectivePermissions(actorRole, actorExplicitPermissions));
  return ALL_PERMISSIONS.filter((perm) => {
    if (defaults.has(perm)) return false;
    if (isOwnerExclusivePermission(perm)) return false;
    return actorRole === 'OWNER' || actorPerms.has(perm);
  });
}

export interface RolePermissionMatrixRole {
  role: MemberRole;
  label: string;
  isSystemRole: boolean;
  canManage: boolean;
  canAssign: boolean;
  defaultPermissions: Permission[];
  assignableOverrides: Permission[];
}

export interface RolePermissionMatrixPayload {
  viewerRole: MemberRole;
  viewerPermissions: Permission[];
  assignableRoles: MemberRole[];
  permissions: PermissionCatalogEntry[];
  roles: RolePermissionMatrixRole[];
}

/**
 * Derives the canonical role-to-permission matrix directly from RBAC definitions.
 * Owners see all system roles and permissions; managers see only the roles and
 * permissions within their authority (owner-exclusive capabilities are excluded).
 */
export function buildRolePermissionMatrix(
  viewerRole: MemberRole,
  viewerExplicitPermissions: string[] = []
): RolePermissionMatrixPayload {
  const viewerPermissions = getEffectivePermissions(viewerRole, viewerExplicitPermissions);
  const visibleRoles: MemberRole[] =
    viewerRole === 'OWNER'
      ? [...STAFF_ROLES]
      : viewerRole === 'MANAGER'
      ? ['MANAGER', 'WAITER', 'KITCHEN']
      : [];

  const visiblePermissions =
    viewerRole === 'OWNER'
      ? [...PERMISSION_CATALOG]
      : PERMISSION_CATALOG.filter((entry) => !entry.ownerOnly);

  return {
    viewerRole,
    viewerPermissions,
    assignableRoles: getAssignableRoles(viewerRole),
    permissions: visiblePermissions,
    roles: visibleRoles.map((role) => ({
      role,
      label: ROLE_LABELS[role],
      isSystemRole: FIXED_SYSTEM_ROLES.includes(role),
      canManage: canManageMember(viewerRole, role),
      canAssign: canInviteRole(viewerRole, role),
      defaultPermissions: [...(ROLE_DEFAULT_PERMISSIONS[role] ?? [])].filter(
        (perm) => viewerRole === 'OWNER' || !isOwnerExclusivePermission(perm)
      ),
      assignableOverrides: getAssignablePermissionsForRole(
        viewerRole,
        viewerExplicitPermissions,
        role
      ),
    })),
  };
}

export interface RolePermissionChangeValidation {
  ok: true;
  normalizedPermissions?: Permission[];
}

export interface RolePermissionChangeRejection {
  ok: false;
  status: 400 | 403;
  message: string;
}

/**
 * Central server-side validator preventing self-escalation, self-demotion,
 * unknown permission injection, and owner-exclusive grants to non-owner roles.
 */
export function validateStaffRolePermissionChange(params: {
  actorRole: MemberRole;
  actorMemberId: string;
  actorPermissions: string[];
  targetMemberId: string;
  targetRole: MemberRole;
  requestedRole?: MemberRole;
  requestedPermissions?: string[];
  requestedStatus?: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
}): RolePermissionChangeValidation | RolePermissionChangeRejection {
  const {
    actorRole,
    actorMemberId,
    actorPermissions,
    targetMemberId,
    targetRole,
    requestedRole,
    requestedPermissions,
    requestedStatus,
  } = params;

  const isSelf = targetMemberId === actorMemberId;
  const nextRole = requestedRole ?? targetRole;

  if (!canManageMember(actorRole, targetRole)) {
    return { ok: false, status: 403, message: `Cannot manage a ${targetRole} member.` };
  }

  if (isSelf && requestedStatus && requestedStatus !== 'ACTIVE') {
    return { ok: false, status: 400, message: 'You cannot suspend or revoke your own membership.' };
  }

  if (isSelf && requestedRole && requestedRole !== targetRole) {
    return { ok: false, status: 403, message: 'You cannot change your own role.' };
  }

  if (isSelf && requestedPermissions !== undefined) {
    return { ok: false, status: 403, message: 'You cannot modify your own permissions.' };
  }

  if (requestedRole && !canInviteRole(actorRole, requestedRole)) {
    return { ok: false, status: 403, message: `Cannot assign role ${requestedRole}.` };
  }

  if (requestedPermissions !== undefined) {
    const unknown = requestedPermissions.filter((p) => !isKnownPermission(p.trim()));
    if (unknown.length > 0) {
      return { ok: false, status: 400, message: `Unknown permission key(s): ${unknown.join(', ')}.` };
    }
    const normalized = normalizePermissions(requestedPermissions);
    if (FIXED_SYSTEM_ROLES.includes(nextRole) && normalized.length > 0) {
      return {
        ok: false,
        status: 400,
        message: `${nextRole} is a fixed system role and does not accept partial permission overrides.`,
      };
    }
    if (!canAssignPermissions(actorRole, actorPermissions, normalized, nextRole)) {
      return {
        ok: false,
        status: 403,
        message: 'Cannot assign owner-exclusive or unauthorized permissions.',
      };
    }
    return { ok: true, normalizedPermissions: normalized };
  }

  // Switching to a fixed system role clears any stale overrides.
  if (requestedRole && FIXED_SYSTEM_ROLES.includes(requestedRole)) {
    return { ok: true, normalizedPermissions: [] };
  }

  return { ok: true };
}
