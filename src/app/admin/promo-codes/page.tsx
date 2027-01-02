'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Pause, Play, Plus, Tag, XCircle } from 'lucide-react';
import { Badge, Button, Card, EmptyState, Input, Modal, Select, Spinner } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/Toast';
import { formatDateTime, formatINR } from '@/lib/utils';

type PromoStatus = 'ACTIVE' | 'PAUSED' | 'EXPIRED';

interface PromoCodeRow {
  id: string;
  code: string;
  discountRuleId: string;
  discountRuleLabel: string | null;
  discountRuleType: 'PERCENTAGE' | 'FIXED' | null;
  discountRuleValue: number | null;
  discountRuleEnabled: boolean;
  discountRuleRequiresPromoCode: boolean;
  status: PromoStatus;
  globalUsageLimit: number | null;
  perCustomerUsageLimit: number | null;
  usageCount: number;
  startsAt: string | null;
  endsAt: string | null;
  minimumSubtotalPaise: number | null;
  requiresCustomer: boolean;
  createdAt: string;
}

interface DiscountRuleOption {
  id: string;
  label: string;
  enabled: boolean;
  type: 'PERCENTAGE' | 'FIXED';
  value: number;
  requiresPromoCode: boolean;
}

interface RedemptionRow {
  id: string;
  orderId: string;
  codeSnapshot: string;
  status: 'CONSUMED' | 'RELEASED';
  discountAmountPaise: number;
  createdAt: string;
  releasedAt: string | null;
  releaseReason: string | null;
}

function toLocalDateTimeInput(value?: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function formatRuleValue(type: 'PERCENTAGE' | 'FIXED' | null, value: number | null): string {
  if (!type || value === null) return '—';
  return type === 'PERCENTAGE' ? `${value}% off` : `${formatINR(value)} off`;
}

export default function AdminPromoCodesPage() {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [promoCodes, setPromoCodes] = useState<PromoCodeRow[]>([]);
  const [rules, setRules] = useState<DiscountRuleOption[]>([]);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<PromoCodeRow | null>(null);
  const [saving, setSaving] = useState(false);
  const [formCode, setFormCode] = useState('');
  const [formRuleId, setFormRuleId] = useState('');
  const [formGlobalLimit, setFormGlobalLimit] = useState('');
  const [formPerCustomerLimit, setFormPerCustomerLimit] = useState('1');
  const [formMinSubtotal, setFormMinSubtotal] = useState('');
  const [formStartsAt, setFormStartsAt] = useState('');
  const [formEndsAt, setFormEndsAt] = useState('');
  const [formRequiresCustomer, setFormRequiresCustomer] = useState(false);
  const [formStatus, setFormStatus] = useState<PromoStatus>('ACTIVE');

  const [detailPromo, setDetailPromo] = useState<PromoCodeRow | null>(null);
  const [redemptions, setRedemptions] = useState<RedemptionRow[]>([]);
  const [loadingRedemptions, setLoadingRedemptions] = useState(false);

  const loadData = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/promo-codes', { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || 'Could not load promo codes.');
        return;
      }
      setError('');
      setPromoCodes(json.promoCodes || []);
      setRules(json.discountRules || []);
    } catch {
      setError('Network error loading promo codes.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void loadData(), 0);
    return () => clearTimeout(timer);
  }, [loadData]);

  const openCreateModal = () => {
    setEditing(null);
    setFormCode('');
    setFormRuleId(rules[0]?.id ?? '');
    setFormGlobalLimit('');
    setFormPerCustomerLimit('1');
    setFormMinSubtotal('');
    setFormStartsAt('');
    setFormEndsAt('');
    setFormRequiresCustomer(false);
    setFormStatus('ACTIVE');
    setModalOpen(true);
  };

  const openEditModal = (promo: PromoCodeRow) => {
    setEditing(promo);
    setFormCode(promo.code);
    setFormRuleId(promo.discountRuleId);
    setFormGlobalLimit(promo.globalUsageLimit !== null ? String(promo.globalUsageLimit) : '');
    setFormPerCustomerLimit(
      promo.perCustomerUsageLimit !== null ? String(promo.perCustomerUsageLimit) : ''
    );
    setFormMinSubtotal(
      promo.minimumSubtotalPaise !== null ? String(promo.minimumSubtotalPaise) : ''
    );
    setFormStartsAt(toLocalDateTimeInput(promo.startsAt));
    setFormEndsAt(toLocalDateTimeInput(promo.endsAt));
    setFormRequiresCustomer(promo.requiresCustomer);
    setFormStatus(promo.status);
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      const payload = {
        ...(editing ? {} : { code: formCode.trim().toUpperCase() }),
        discountRuleId: formRuleId,
        status: formStatus,
        globalUsageLimit: formGlobalLimit.trim() ? Number(formGlobalLimit) : null,
        perCustomerUsageLimit: formPerCustomerLimit.trim() ? Number(formPerCustomerLimit) : null,
        minimumSubtotalPaise: formMinSubtotal.trim() ? Number(formMinSubtotal) : null,
        startsAt: formStartsAt ? new Date(formStartsAt).toISOString() : null,
        endsAt: formEndsAt ? new Date(formEndsAt).toISOString() : null,
        requiresCustomer: formRequiresCustomer,
      };
      const res = await fetch(
        editing ? `/api/admin/promo-codes/${editing.id}` : '/api/admin/promo-codes',
        {
          method: editing ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      const json = await res.json();
      if (!res.ok) {
        toast({ title: json.error || 'Could not save promo code.', kind: 'error' });
        return;
      }
      toast({ title: editing ? 'Promo code updated' : 'Promo code created', kind: 'success' });
      setModalOpen(false);
      await loadData();
    } catch {
      toast({ title: 'Network error saving promo code.', kind: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (promo: PromoCodeRow, nextStatus: PromoStatus) => {
    setBusyId(promo.id);
    try {
      const res = await fetch(`/api/admin/promo-codes/${promo.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      });
      const json = await res.json();
      if (!res.ok) {
        toast({ title: json.error || 'Could not update status.', kind: 'error' });
        return;
      }
      toast({ title: `${promo.code} marked ${nextStatus.toLowerCase()}`, kind: 'success' });
      await loadData();
    } finally {
      setBusyId(null);
    }
  };

  const openRedemptions = async (promo: PromoCodeRow) => {
    setDetailPromo(promo);
    setRedemptions([]);
    setLoadingRedemptions(true);
    try {
      const res = await fetch(`/api/admin/promo-codes/${promo.id}`, { cache: 'no-store' });
      const json = await res.json();
      if (res.ok) {
        setRedemptions(json.redemptions || []);
      } else {
        toast({ title: json.error || 'Could not load redemptions.', kind: 'error' });
      }
    } finally {
      setLoadingRedemptions(false);
    }
  };

  if (loading) return <Spinner label="Loading promo codes..." />;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-medium text-[#171717]">Promo codes</h1>
          <p className="text-sm text-[#525252]">
            Create redeemable codes linked to your configured discount rules with usage limits and validity windows.
          </p>
        </div>
        <Button onClick={openCreateModal} disabled={rules.length === 0}>
          <Plus className="h-4 w-4" strokeWidth={1.75} />
          New promo code
        </Button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      )}

      {rules.length === 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
          Configure at least one discount rule in{' '}
          <Link href="/admin/settings" className="font-semibold underline">
            Settings → Discount rules
          </Link>{' '}
          before creating a promo code.
        </div>
      )}

      {promoCodes.length === 0 ? (
        <EmptyState
          icon={<Tag className="h-8 w-8" strokeWidth={1.5} />}
          title="No promo codes yet"
          subtitle="Link a unique code to an existing discount rule to control redemptions at checkout."
          action={
            rules.length > 0 ? (
              <Button onClick={openCreateModal}>Create first promo code</Button>
            ) : undefined
          }
        />
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#171717]/8 bg-[#fafafa] text-[#737373]">
              <tr>
                <th className="px-4 py-3 font-medium">Code</th>
                <th className="px-4 py-3 font-medium">Linked rule</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Redemptions</th>
                <th className="px-4 py-3 font-medium">Eligibility</th>
                <th className="px-4 py-3 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#171717]/8">
              {promoCodes.map((promo) => (
                <tr key={promo.id} className="hover:bg-[#fafafa]">
                  <td className="px-4 py-3">
                    <button
                      type="button"
                      onClick={() => void openRedemptions(promo)}
                      className="rounded font-mono font-semibold text-[#171717] hover:text-[#c2410c] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c2410c]/40"
                    >
                      {promo.code}
                    </button>
                  </td>
                  <td className="px-4 py-3 text-[#525252]">
                    <p className="font-medium text-[#171717]">
                      {promo.discountRuleLabel || promo.discountRuleId}
                    </p>
                    <p className="text-[11px] text-[#737373]">
                      {formatRuleValue(promo.discountRuleType, promo.discountRuleValue)}
                      {!promo.discountRuleEnabled ? ' · Rule disabled' : ''}
                    </p>
                  </td>
                  <td className="px-4 py-3">
                    <Badge
                      tone={
                        promo.status === 'ACTIVE'
                          ? 'green'
                          : promo.status === 'PAUSED'
                          ? 'amber'
                          : 'neutral'
                      }
                    >
                      {promo.status}
                    </Badge>
                  </td>
                  <td className="px-4 py-3 font-mono tabular-nums text-[#171717]">
                    {promo.usageCount}
                    {promo.globalUsageLimit !== null ? ` / ${promo.globalUsageLimit}` : ' / ∞'}
                    <p className="font-sans text-[11px] text-[#737373]">
                      {promo.perCustomerUsageLimit !== null
                        ? `${promo.perCustomerUsageLimit} per customer`
                        : 'Unlimited per customer'}
                    </p>
                  </td>
                  <td className="px-4 py-3 text-[#525252] space-y-0.5">
                    {promo.minimumSubtotalPaise !== null && promo.minimumSubtotalPaise > 0 && (
                      <p>Min {formatINR(promo.minimumSubtotalPaise)}</p>
                    )}
                    {promo.requiresCustomer && <p>Signed-in only</p>}
                    {promo.endsAt && <p className="text-[11px] text-[#737373]">Ends {formatDateTime(promo.endsAt)}</p>}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1.5">
                      <Button size="sm" variant="outline" onClick={() => openEditModal(promo)}>
                        Edit
                      </Button>
                      {promo.status === 'ACTIVE' && (
                        <Button
                          size="sm"
                          variant="outline"
                          loading={busyId === promo.id}
                          onClick={() => void handleStatusChange(promo, 'PAUSED')}
                        >
                          <Pause className="h-3.5 w-3.5" strokeWidth={1.75} />
                          Pause
                        </Button>
                      )}
                      {promo.status === 'PAUSED' && (
                        <Button
                          size="sm"
                          variant="outline"
                          loading={busyId === promo.id}
                          onClick={() => void handleStatusChange(promo, 'ACTIVE')}
                        >
                          <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
                          Resume
                        </Button>
                      )}
                      {promo.status !== 'EXPIRED' && (
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={busyId === promo.id}
                          onClick={() => void handleStatusChange(promo, 'EXPIRED')}
                        >
                          <XCircle className="h-3.5 w-3.5 text-[#dc2626]" strokeWidth={1.75} />
                          Expire
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <Modal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? `Edit promo code ${editing.code}` : 'Create promo code'}
      >
        <form onSubmit={handleSave} className="space-y-4">
          <Input
            label="Promo code"
            required
            disabled={Boolean(editing)}
            value={formCode}
            onChange={(e) => setFormCode(e.target.value.toUpperCase())}
            placeholder="WELCOME10"
          />
          <Select
            label="Linked discount rule"
            required
            value={formRuleId}
            onChange={(e) => setFormRuleId(e.target.value)}
          >
            {rules.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label} ({formatRuleValue(r.type, r.value)})
                {!r.enabled ? ' — disabled' : r.requiresPromoCode ? ' — code-only' : ''}
              </option>
            ))}
          </Select>
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              label="Global usage limit (blank = unlimited)"
              type="number"
              min="1"
              step="1"
              value={formGlobalLimit}
              onChange={(e) => setFormGlobalLimit(e.target.value)}
            />
            <Input
              label="Per-customer limit (blank = unlimited)"
              type="number"
              min="1"
              step="1"
              value={formPerCustomerLimit}
              onChange={(e) => setFormPerCustomerLimit(e.target.value)}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              label="Minimum order subtotal (paise)"
              type="number"
              min="0"
              step="1"
              value={formMinSubtotal}
              onChange={(e) => setFormMinSubtotal(e.target.value)}
              placeholder="e.g. 50000 for ₹500"
            />
            <Select
              label="Status"
              value={formStatus}
              onChange={(e) => setFormStatus(e.target.value as PromoStatus)}
            >
              <option value="ACTIVE">Active</option>
              <option value="PAUSED">Paused</option>
              <option value="EXPIRED">Expired</option>
            </Select>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              label="Starts at (optional)"
              type="datetime-local"
              value={formStartsAt}
              onChange={(e) => setFormStartsAt(e.target.value)}
            />
            <Input
              label="Ends at (optional)"
              type="datetime-local"
              value={formEndsAt}
              onChange={(e) => setFormEndsAt(e.target.value)}
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-[#525252]">
            <input
              type="checkbox"
              checked={formRequiresCustomer}
              onChange={(e) => setFormRequiresCustomer(e.target.checked)}
              className="h-4 w-4 accent-[#c2410c]"
            />
            Signed-in customers only
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={saving}>
              {editing ? 'Save changes' : 'Create promo code'}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        isOpen={Boolean(detailPromo)}
        onClose={() => setDetailPromo(null)}
        title={detailPromo ? `Redemptions · ${detailPromo.code}` : 'Redemptions'}
      >
        {loadingRedemptions ? (
          <Spinner label="Loading redemptions..." />
        ) : redemptions.length === 0 ? (
          <p className="text-sm text-[#737373]">No redemptions recorded for this code yet.</p>
        ) : (
          <div className="max-h-80 divide-y divide-[#171717]/8 overflow-y-auto text-xs">
            {redemptions.map((r) => (
              <div key={r.id} className="flex items-center justify-between gap-3 py-2.5">
                <div className="space-y-0.5">
                  <p className="font-mono text-[#171717]">Order {r.orderId.slice(0, 8)}…</p>
                  <p className="text-[11px] text-[#737373]">{formatDateTime(r.createdAt)}</p>
                  {r.releaseReason && (
                    <p className="text-[11px] text-amber-700">Released: {r.releaseReason}</p>
                  )}
                </div>
                <div className="text-right space-y-1">
                  <p className="font-mono font-semibold text-emerald-700">
                    −{formatINR(r.discountAmountPaise)}
                  </p>
                  <Badge tone={r.status === 'CONSUMED' ? 'green' : 'neutral'}>{r.status}</Badge>
                </div>
              </div>
            ))}
          </div>
        )}
      </Modal>
    </div>
  );
}
