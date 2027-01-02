# Staff Role & Permission Administration

DineOS derives every role capability, API check, and UI permission matrix from a single source of truth: `src/lib/permissions/rbac.ts`.

## Permission model

- **Fixed system role**: `OWNER` carries all permissions by definition and does not accept partial permission overrides. Any stale overrides are cleared when a member is promoted to `OWNER`.
- **Configurable roles**: `MANAGER`, `WAITER`, and `KITCHEN` inherit their default capabilities from `ROLE_DEFAULT_PERMISSIONS` and may hold explicit additive overrides in `restaurant_members.permissions`.
- **Owner-exclusive permissions**: `SETTINGS_MANAGE` and `STAFF_MANAGE_OWNERS` are strictly reserved for `OWNER` accounts. They can never be granted to non-`OWNER` roles or assigned by managers.

## Security invariants (enforced server-side)

1. **Canonical RBAC enforcement**: Every API route continues checking `requireRestaurantAccess()` and `hasPermission()` regardless of UI visibility.
2. **Visibility scoping**:
   - `GET /api/staff/permissions` returns all system roles and permissions to `OWNER`.
   - `MANAGER` receives only `MANAGER` (read-only), `WAITER`, and `KITCHEN` roles, and owner-exclusive permissions are omitted.
   - `GET /api/staff/permissions/history` shows all role/permission audit entries to `OWNER`; `MANAGER` sees only entries for manageable roles (`WAITER`/`KITCHEN`).
3. **Self-escalation & self-lockout prevention**: `validateStaffRolePermissionChange()` blocks changing your own role, modifying your own permissions, or suspending/revoking your own membership.
4. **Last-owner protection**: `rpc_update_staff_member` acquires a per-restaurant `pg_advisory_xact_lock` and prevents demoting, suspending, or revoking the final active `OWNER`.
5. **Optimistic concurrency & audit versioning**: `restaurant_members.permissions_version` increments on every role, permission, or status change. Callers can pass `expectedVersion` to reject concurrent overwrites with HTTP `409`. Every change writes a `STAFF_ROLE_PERMISSIONS_UPDATED` (or status) audit log containing actor, target, `previousRole`/`role`, `previousStatus`/`status`, `previousPermissions`/`permissions`, `previousVersion`/`permissionsVersion`, and timestamp.
6. **Tenant isolation**: All queries and `rpc_update_staff_member` strictly scope by `restaurant_id`, returning `404` for cross-tenant targets. Execution of `rpc_update_staff_member` is revoked from `PUBLIC`, `anon`, and `authenticated`.

## Migration & rollback

- **Migration**: `supabase/migrations/00047_staff_role_permissions_guard.sql`
  - Additive column: `restaurant_members.permissions_version INT NOT NULL DEFAULT 1 CHECK (permissions_version >= 1)`.
  - Replaces `public.rpc_update_staff_member` with an optional trailing `p_expected_version INT DEFAULT NULL` parameter (backward-compatible with existing 15-argument callers).
  - Idempotent and safe to re-run.
- **Rollback**:
  - Restore the previous `rpc_update_staff_member` definition from `00003_supabase_rpc_functions.sql` if needed.
  - Leaving `permissions_version` in place is safe and non-breaking; no destructive schema drop is required.
