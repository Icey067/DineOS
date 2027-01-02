'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { History, RotateCcw } from 'lucide-react';
import { Badge, Button, Card, EmptyState, Modal, Spinner } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/Toast';
import { formatINR } from '@/lib/utils';
import type { MenuItemSnapshot, MenuItemVersionEntry, MenuVersionAction } from '@/services/menu/versions';

interface MenuVersionHistoryModalProps {
  isOpen: boolean;
  onClose: () => void;
  item: { id: string; name: string } | null;
  onRestored: () => Promise<void>;
}

const ACTION_LABEL: Record<MenuVersionAction, { label: string; tone: 'green' | 'amber' | 'red' | 'neutral' | 'accent' }> = {
  CREATE: { label: 'Created', tone: 'green' },
  UPDATE: { label: 'Updated', tone: 'neutral' },
  AVAILABILITY: { label: 'Availability', tone: 'amber' },
  DELETE: { label: 'Archived', tone: 'red' },
  RESTORE: { label: 'Restored', tone: 'accent' },
};

function formatFieldChange(field: string, before: MenuItemSnapshot | null, after: MenuItemSnapshot): string {
  if (field === 'pricePaise') {
    return before
      ? `Price: ${formatINR(before.pricePaise)} → ${formatINR(after.pricePaise)}`
      : `Price: ${formatINR(after.pricePaise)}`;
  }
  if (field === 'isAvailable') {
    const afterLabel = after.isAvailable ? 'Available' : 'Out of stock';
    if (!before) return `Availability: ${afterLabel}`;
    return `Availability: ${before.isAvailable ? 'Available' : 'Out of stock'} → ${afterLabel}`;
  }
  if (field === 'availabilityWindows') {
    const countBefore = before?.availabilityWindows?.length ?? 0;
    const countAfter = after.availabilityWindows?.length ?? 0;
    return before
      ? `Schedule: ${countBefore} window(s) → ${countAfter} window(s)`
      : `Schedule: ${countAfter} window(s)`;
  }
  if (field === 'name') {
    return before ? `Name: "${before.name}" → "${after.name}"` : `Name: "${after.name}"`;
  }
  if (field === 'customizations') {
    return before
      ? `Options: ${before.customizations.length} → ${after.customizations.length}`
      : `Options: ${after.customizations.length}`;
  }
  if (field === 'isArchived') {
    return after.isArchived ? 'Status: Archived' : 'Status: Active';
  }
  return field;
}

export function MenuVersionHistoryModal({
  isOpen,
  onClose,
  item,
  onRestored,
}: MenuVersionHistoryModalProps) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [entries, setEntries] = useState<MenuItemVersionEntry[]>([]);
  const [latestVersionId, setLatestVersionId] = useState<string | null>(null);
  const [currentUpdatedAt, setCurrentUpdatedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchHistory = useCallback(async () => {
    if (!isOpen) return;
    setLoading(true);
    setError(null);
    try {
      const url = item
        ? `/api/admin/menu/${item.id}/versions`
        : '/api/admin/menu/versions?limit=40';
      const res = await fetch(url, { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || 'Could not load menu change history.');
        return;
      }
      if (item) {
        setEntries(json.versions || []);
        setLatestVersionId(json.latestVersionId ?? null);
        setCurrentUpdatedAt(json.currentUpdatedAt ?? null);
      } else {
        setEntries(json.entries || []);
        setLatestVersionId(null);
        setCurrentUpdatedAt(null);
      }
    } catch {
      setError('Could not load menu change history.');
    } finally {
      setLoading(false);
    }
  }, [isOpen, item]);

  useEffect(() => {
    if (!isOpen) return;
    const t = setTimeout(() => void fetchHistory(), 0);
    return () => clearTimeout(t);
  }, [fetchHistory, isOpen]);

  const handleRestore = async (entry: MenuItemVersionEntry) => {
    setRestoringId(entry.id);
    try {
      const res = await fetch(`/api/admin/menu/${entry.menuItemId}/versions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          versionId: entry.id,
          ...(latestVersionId ? { expectedLatestVersionId: latestVersionId } : {}),
          ...(currentUpdatedAt ? { expectedUpdatedAt: currentUpdatedAt } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        toast({ title: json.error || 'Could not restore version', kind: 'error' });
        if (res.status === 409) {
          await fetchHistory();
        }
        return;
      }
      toast({
        title: `Restored ${json.item?.name ?? entry.after.name} to version v${entry.versionNumber}`,
        kind: 'success',
      });
      await onRestored();
      await fetchHistory();
    } finally {
      setRestoringId(null);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={item ? `Version history: ${item.name}` : 'Menu change history'}
      description="Past order snapshots stay unchanged when a dish configuration is restored."
    >
      <div className="space-y-3">
        {loading ? (
          <Spinner label="Loading version history..." />
        ) : error ? (
          <p role="alert" className="text-xs text-red-700">{error}</p>
        ) : entries.length === 0 ? (
          <EmptyState
            title="No recorded changes yet"
            subtitle="Creates, edits, availability updates, and archives are logged here."
          />
        ) : (
          <ul className="space-y-2.5 max-h-[60vh] overflow-y-auto pr-1" aria-label="Menu version history entries">
            {entries.map((entry, idx) => {
              const badge = ACTION_LABEL[entry.action] ?? ACTION_LABEL.UPDATE;
              const isLatestItemVersion = Boolean(item && idx === 0);
              const canRestore = !entry.after.isArchived && !isLatestItemVersion;

              return (
                <li key={entry.id}>
                  <Card className="p-3.5 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={badge.tone}>{badge.label}</Badge>
                        {!item && (
                          <span className="text-xs font-semibold text-[#171717]">
                            {entry.after.name}
                          </span>
                        )}
                        <span className="text-xs text-[#525252]">
                          v{entry.versionNumber} · {entry.actorName}
                        </span>
                      </div>
                      <time className="text-[11px] text-[#737373]" dateTime={entry.createdAt}>
                        {new Date(entry.createdAt).toLocaleString()}
                      </time>
                    </div>

                    {entry.restoredFromVersionNumber && (
                      <p className="text-[11px] text-[#525252]">
                        Rolled back to configuration from v{entry.restoredFromVersionNumber}
                      </p>
                    )}

                    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-[#404040]">
                      {entry.changedFields.slice(0, 6).map((field) => (
                        <li key={field}>
                          {formatFieldChange(field, entry.before, entry.after)}
                        </li>
                      ))}
                    </ul>

                    <div className="flex items-center justify-between pt-1">
                      <span className="font-mono text-[11px] text-[#525252]">
                        Snapshot: {formatINR(entry.after.pricePaise)} ·{' '}
                        {entry.after.isAvailable ? 'Available' : 'Unavailable'}
                      </span>
                      {canRestore && item && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={restoringId !== null}
                          onClick={() => void handleRestore(entry)}
                        >
                          <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                          {restoringId === entry.id ? 'Restoring...' : 'Restore version'}
                        </Button>
                      )}
                      {isLatestItemVersion && (
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#525252]">
                          <History className="h-3 w-3" strokeWidth={1.75} />
                          Current
                        </span>
                      )}
                    </div>
                  </Card>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}
