'use client';

import React from 'react';
import { Check, Lock, ShieldCheck } from 'lucide-react';
import { Badge, Card } from '@/components/ui/primitives';
import { formatDateTime } from '@/lib/utils';

export interface PermissionMatrixPermission {
  key: string;
  label: string;
  category: string;
  description: string;
  ownerOnly: boolean;
}

export interface PermissionMatrixRole {
  role: 'OWNER' | 'MANAGER' | 'WAITER' | 'KITCHEN' | 'CUSTOMER';
  label: string;
  isSystemRole: boolean;
  canManage: boolean;
  canAssign: boolean;
  defaultPermissions: string[];
  assignableOverrides: string[];
}

export interface PermissionMatrixData {
  viewerRole: string;
  viewerPermissions: string[];
  assignableRoles: string[];
  permissions: PermissionMatrixPermission[];
  roles: PermissionMatrixRole[];
}

export interface RolePermissionAuditEntry {
  id: string;
  createdAt: string;
  action: string;
  targetMemberId: string | null;
  actorName: string;
  metadata: Record<string, unknown>;
}

function summarizeChange(metadata: Record<string, unknown>): string {
  const parts: string[] = [];
  if (metadata.previousRole && metadata.role && metadata.previousRole !== metadata.role) {
    parts.push(`Role: ${String(metadata.previousRole)} → ${String(metadata.role)}`);
  }
  if (metadata.previousStatus && metadata.status && metadata.previousStatus !== metadata.status) {
    parts.push(`Status: ${String(metadata.previousStatus)} → ${String(metadata.status)}`);
  }
  const prevPerms = Array.isArray(metadata.previousPermissions)
    ? metadata.previousPermissions.map(String)
    : null;
  const nextPerms = Array.isArray(metadata.permissions)
    ? metadata.permissions.map(String)
    : null;
  if (prevPerms && nextPerms) {
    const added = nextPerms.filter((p) => !prevPerms.includes(p));
    const removed = prevPerms.filter((p) => !nextPerms.includes(p));
    if (added.length > 0) parts.push(`+${added.join(', ')}`);
    if (removed.length > 0) parts.push(`−${removed.join(', ')}`);
  }
  if (typeof metadata.previousVersion === 'number' && typeof metadata.permissionsVersion === 'number') {
    parts.push(`v${metadata.previousVersion} → v${metadata.permissionsVersion}`);
  }
  return parts.join(' · ') || 'Updated membership details';
}

export function PermissionMatrixPanel({
  matrix,
  history,
}: {
  matrix: PermissionMatrixData | null;
  history: RolePermissionAuditEntry[];
}) {
  if (!matrix) return null;

  const grouped = matrix.permissions.reduce<Record<string, PermissionMatrixPermission[]>>(
    (acc, perm) => {
      acc[perm.category] = acc[perm.category] ?? [];
      acc[perm.category].push(perm);
      return acc;
    },
    {}
  );

  return (
    <div className="space-y-6">
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#171717]/8 px-5 py-3.5">
          <div className="space-y-0.5">
            <h2 className="flex items-center gap-2 text-sm font-medium text-[#171717]">
              <ShieldCheck className="h-4 w-4 text-[#c2410c]" strokeWidth={1.75} />
              Role &amp; permission matrix
            </h2>
            <p className="text-xs text-[#737373]">
              Derived directly from server RBAC definitions. Owner-only permissions cannot be granted to non-owner roles.
            </p>
          </div>
          <Badge tone="neutral">Viewing as {matrix.viewerRole}</Badge>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#171717]/8 bg-[#fafafa] text-[#737373]">
              <tr>
                <th className="px-5 py-3 font-medium">Permission</th>
                {matrix.roles.map((r) => (
                  <th key={r.role} className="px-4 py-3 text-center font-medium">
                    <div className="flex flex-col items-center gap-1">
                      <span className="text-[#171717]">{r.label}</span>
                      <Badge tone={r.isSystemRole ? 'accent' : r.canManage ? 'green' : 'neutral'}>
                        {r.isSystemRole ? 'Fixed system' : r.canManage ? 'Configurable' : 'Read-only'}
                      </Badge>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#171717]/8">
              {Object.entries(grouped).map(([category, perms]) => (
                <React.Fragment key={category}>
                  <tr className="bg-[#fafafa]/70">
                    <td
                      colSpan={matrix.roles.length + 1}
                      className="px-5 py-2 text-[11px] font-semibold uppercase tracking-wide text-[#525252]"
                    >
                      {category}
                    </td>
                  </tr>
                  {perms.map((perm) => (
                    <tr key={perm.key} className="hover:bg-[#fafafa]">
                      <td className="px-5 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium text-[#171717]">{perm.label}</span>
                          {perm.ownerOnly && (
                            <span
                              title="Owner-exclusive permission"
                              className="inline-flex items-center gap-0.5 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800"
                            >
                              <Lock className="h-2.5 w-2.5" strokeWidth={2} />
                              Owner only
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-[#737373]">{perm.description}</p>
                      </td>
                      {matrix.roles.map((r) => {
                        const isDefault = r.defaultPermissions.includes(perm.key);
                        const canOverride = r.assignableOverrides.includes(perm.key);
                        return (
                          <td key={`${r.role}:${perm.key}`} className="px-4 py-2.5 text-center">
                            {isDefault ? (
                              <span
                                title="Included by default"
                                className="inline-flex items-center justify-center rounded-full bg-emerald-50 p-1 text-emerald-700"
                              >
                                <Check className="h-3.5 w-3.5" strokeWidth={2.25} />
                              </span>
                            ) : canOverride ? (
                              <span className="rounded bg-[#f4f4f5] px-1.5 py-0.5 text-[10px] font-medium text-[#525252]">
                                Override
                              </span>
                            ) : (
                              <span className="text-[#d4d4d4]">—</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="overflow-hidden">
        <div className="border-b border-[#171717]/8 px-5 py-3.5">
          <h2 className="text-sm font-medium text-[#171717]">
            Recent role &amp; permission changes ({history.length})
          </h2>
          <p className="text-xs text-[#737373]">
            Versioned audit trail with actor, before/after state, and timestamp.
          </p>
        </div>
        {history.length === 0 ? (
          <div className="p-5 text-xs text-[#737373]">No role or permission changes recorded yet.</div>
        ) : (
          <div className="divide-y divide-[#171717]/8 text-xs">
            {history.slice(0, 15).map((entry) => (
              <div key={entry.id} className="flex flex-wrap items-start justify-between gap-2 px-5 py-3">
                <div className="space-y-0.5">
                  <p className="font-medium text-[#171717]">
                    {entry.actorName}{' '}
                    <span className="font-normal text-[#737373]">
                      · {entry.action.replace(/_/g, ' ').toLowerCase()}
                    </span>
                  </p>
                  <p className="font-mono text-[11px] text-[#525252]">
                    {summarizeChange(entry.metadata)}
                  </p>
                </div>
                <span className="tabular-nums text-[11px] text-[#737373]">
                  {formatDateTime(entry.createdAt)}
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
