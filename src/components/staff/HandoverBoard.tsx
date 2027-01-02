'use client';

import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, CheckCheck, Plus, RefreshCw } from 'lucide-react';
import { Badge, Button, Card, EmptyState, Input, Modal, Select, Spinner } from '@/components/ui/primitives';
import { requestJson } from '@/lib/http/request-json';
import {
  HANDOVER_AREAS, HANDOVER_MAX_LENGTH, HANDOVER_STATUSES, type HandoverLog, type HandoverNote,
} from '@/services/handovers/logic';

const endpoint = '/api/staff/handovers';
type Transition = { id: string; action: 'ACKNOWLEDGE' | 'RESOLVE' };
const initialFilters = { status: '', area: '', from: '', to: '' };
const label = (value: string) => value[0] + value.slice(1).toLowerCase();

type Props = { restaurantId: string; memberId: string; canReview: boolean };
type Change = { content: string; area: string; shiftId?: string } | Transition;

async function request(memberId: string, path: string, options: RequestInit) {
  const { ok, body } = await requestJson(endpoint + path, {
    ...options, cache: 'no-store',
    headers: { 'X-Handover-Member': memberId, 'Content-Type': 'application/json' },
  }, 15000).catch(() => {
    throw new Error('Connection interrupted. Refresh the log before trying again.');
  });
  if (!ok || !body) {
    throw new Error((body as { error?: string })?.error || 'Could not reach the handover log.');
  }
  return body;
}

function timestamp(value: string, timeZone: string) {
  return new Date(value).toLocaleString('en-GB', {
    timeZone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function NoteForm({ log, pending, onSave }: {
  log?: HandoverLog;
  pending: boolean;
  onSave: (change: Change) => void;
}) {
  const [content, setContent] = useState('');
  const [invalid, setInvalid] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  return (
    <form className="space-y-4" onSubmit={event => {
      event.preventDefault();
      if (pending) return;
      if (!content.trim()) {
        setInvalid(true);
        field.current?.focus();
        return;
      }
      const form = new FormData(event.currentTarget);
      onSave({ content: content.trim(), area: String(form.get('area')), shiftId: String(form.get('shift') || '') || undefined });
    }}>
      <Select name="area" label="Operational area" disabled={pending}>
        {HANDOVER_AREAS.map(area => <option key={area} value={area}>{label(area)}</option>)}
      </Select>
      {!!log?.shifts.length && (
        <Select name="shift" label="Your shift (optional)" disabled={pending}>
          <option value="">No linked shift</option>
          {log.shifts.map(shift => (
            <option key={shift.id} value={shift.id}>
              {timestamp(shift.startsAt, log.timezone)} – {timestamp(shift.endsAt, log.timezone)}
            </option>
          ))}
        </Select>
      )}
      <div className="space-y-1.5">
        <label htmlFor="handover-content" className="block text-[13px] font-medium text-neutral-600">Note for the next shift</label>
        <textarea
          id="handover-content" ref={field} rows={5} maxLength={HANDOVER_MAX_LENGTH}
          value={content} disabled={pending} aria-required="true" aria-invalid={invalid}
          aria-describedby={invalid ? 'note-error note-length' : 'note-length'}
          onChange={event => { setContent(event.target.value); setInvalid(false); }}
          placeholder="What needs attention, and what’s already been done?"
          className="block w-full resize-y rounded-lg border border-black/20 px-3 py-2 text-sm placeholder:text-neutral-500 focus:outline-2 focus:outline-[#c2410c]"
        />
        <div className="flex justify-between gap-2 text-xs">
          {invalid && <span id="note-error" role="alert" className="text-red-700">Enter a handover note.</span>}
          <span id="note-length" className="ml-auto text-neutral-600 tabular-nums">{content.length} / {HANDOVER_MAX_LENGTH}</span>
        </div>
      </div>
      <Button type="submit" className="w-full" loading={pending}>{pending ? 'Posting…' : 'Post note'}</Button>
    </form>
  );
}

function NoteRow({ note, timezone, canReview, pending, onChange }: {
  note: HandoverNote; timezone: string; canReview: boolean; pending: boolean;
  onChange: (change: Transition) => void;
}) {
  const showDetails = note.shiftStart || note.acknowledgedAt || note.resolvedAt || canReview;
  const time = (value: string) => <time dateTime={value}>{timestamp(value, timezone)}</time>;
  return (
    <li className="space-y-3 p-4 sm:p-5 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">{label(note.area)}</span>
        <Badge tone={note.status === 'OPEN' ? 'amber' : note.status === 'RESOLVED' ? 'green' : 'blue'}>
          {label(note.status)}
        </Badge>
        <span className="text-xs text-neutral-600 sm:ml-auto">{note.author} · {time(note.createdAt)}</span>
      </div>
      <p className="whitespace-pre-wrap text-sm leading-relaxed">{note.content}</p>
      {showDetails && <div className="flex flex-wrap items-end justify-between gap-2 text-xs leading-5 text-neutral-600">
        <div>
          {note.shiftStart && <p>Shift starting {time(note.shiftStart)}</p>}
          {note.acknowledgedAt && <p>Acknowledged by {note.acknowledgedBy || 'Staff member'} · {time(note.acknowledgedAt)}</p>}
          {note.resolvedAt && <p>Resolved by {note.resolvedBy || 'Staff member'} · {time(note.resolvedAt)}</p>}
        </div>
        {canReview && note.status === 'OPEN' && (
          <Button variant="outline" size="sm" disabled={pending} onClick={() => onChange({ id: note.id, action: 'ACKNOWLEDGE' })}>
            <Check aria-hidden size={16} /> Acknowledge
          </Button>
        )}
        {canReview && note.status === 'ACKNOWLEDGED' && (
          <Button variant="dark" size="sm" disabled={pending} onClick={() => onChange({ id: note.id, action: 'RESOLVE' })}>
            <CheckCheck aria-hidden size={16} /> Resolve
          </Button>
        )}
      </div>}
    </li>
  );
}

export function HandoverBoard({ restaurantId, memberId, canReview }: Props) {
  const client = useQueryClient();
  const [filters, setFilters] = useState(initialFilters);
  const [page, setPage] = useState(1);
  const [composing, setComposing] = useState(false);
  const [resolveId, setResolveId] = useState('');
  const [message, setMessage] = useState('');
  const [formVersion, setFormVersion] = useState(0);
  const queryKey = ['handovers', restaurantId, memberId];
  const badDates = Boolean(filters.from && filters.to && filters.from > filters.to);
  const query = useQuery({
    queryKey: [...queryKey, filters, page],
    enabled: !badDates,
    gcTime: 0,
    refetchOnWindowFocus: 'always',
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ page: String(page) });
      for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
      return await request(memberId, '?' + params, { signal }) as HandoverLog;
    },
  });
  const mutation = useMutation({
    mutationFn: (change: Change) => 'id' in change
      ? request(memberId, '/' + change.id, { method: 'PATCH', body: JSON.stringify({ action: change.action }) })
      : request(memberId, '', { method: 'POST', body: JSON.stringify(change) }),
    onMutate: () => setMessage(''),
    onSuccess: (_, change) => {
      if ('content' in change) {
        setFormVersion(v => v + 1);
        setComposing(false);
        setPage(1);
        setFilters(initialFilters);
        setMessage('Note posted.');
      } else {
        setMessage(change.action === 'ACKNOWLEDGE' ? 'Note acknowledged.' : 'Note resolved.');
      }
    },
    onSettled: () => {
      setResolveId('');
      return client.invalidateQueries({ queryKey });
    },
  });
  const { data, isFetching, error } = query;
  const pending = mutation.isPending;
  const update = (next: typeof filters) => {
    setFilters(next);
    setPage(1);
    setMessage('');
  };
  const form = <NoteForm key={formVersion} log={data} pending={pending} onSave={mutation.mutate} />;
  const failure = mutation.error && <p role="alert" className="text-sm text-red-700">{mutation.error.message}</p>;

  return (
    <div className="space-y-5 [&_button:focus-visible]:ring-[#c2410c] [&_button:focus-visible]:ring-offset-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Shift handover</h1>
          <p className="mt-1 text-sm text-neutral-600">Notes for the incoming team.{data && ` Times in ${data.timezone}.`}</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => query.refetch()} disabled={isFetching || badDates}>
            <RefreshCw size={16} aria-hidden className={isFetching ? 'animate-spin' : ''} /> Refresh
          </Button>
          {canReview && <Button disabled={pending || !data} onClick={() => { mutation.reset(); setComposing(true); }}>
            <Plus size={16} aria-hidden /> New note
          </Button>}
        </div>
      </div>
      {canReview && (
        <Card className="grid grid-cols-2 items-end gap-3 p-4 md:grid-cols-4 xl:grid-cols-[repeat(4,minmax(0,1fr))_auto]">
          <Select label="Status" value={filters.status} onChange={e => update({ ...filters, status: e.target.value })}>
            <option value="">All statuses</option>
            {HANDOVER_STATUSES.map(s => <option key={s} value={s}>{label(s)}</option>)}
          </Select>
          <Select label="Area" value={filters.area} onChange={e => update({ ...filters, area: e.target.value })}>
            <option value="">All areas</option>
            {HANDOVER_AREAS.map(a => <option key={a} value={a}>{label(a)}</option>)}
          </Select>
          <Input type="date" label="From" value={filters.from} onChange={e => update({ ...filters, from: e.target.value })} />
          <Input type="date" label="To" value={filters.to} aria-invalid={badDates} aria-describedby={badDates ? 'date-error' : undefined}
            onChange={e => update({ ...filters, to: e.target.value })} />
          <Button variant="ghost" onClick={() => update(initialFilters)}>Clear filters</Button>
          {badDates && <p id="date-error" className="col-span-full text-sm text-red-700" role="alert">End date must be on or after start date.</p>}
        </Card>
      )}
      <div role="status" className="text-sm text-emerald-800 empty:hidden">{pending ? 'Saving…' : message}</div>
      {!composing && failure}
      <div className={canReview ? '' : 'grid items-start gap-6 lg:grid-cols-[22rem_minmax(0,1fr)]'}>
        {!canReview && <Card className="space-y-4 p-5"><h2 className="font-semibold">Leave a note</h2>{form}</Card>}
        <section className="min-w-0 space-y-3" aria-label="Handover log" aria-busy={isFetching}>
          {error ? <p role="alert" className="text-sm text-red-700">{error.message} Use Refresh to retry.</p>
            : badDates ? null : !data ? <Spinner label="Loading notes…" />
            : !data.notes.length ? <EmptyState title={Object.values(filters).some(Boolean) ? 'No notes match these filters' : 'No handover notes yet'} />
            : <Card>
              <ul className="divide-y divide-black/10">
                {data.notes.map(note => <NoteRow key={note.id} note={note} timezone={data.timezone}
                  canReview={canReview} pending={pending} onChange={change => {
                    if (change.action === 'RESOLVE') setResolveId(change.id);
                    else mutation.mutate(change);
                  }} />)}
              </ul>
            </Card>}
          {(page > 1 || data?.hasMore) && (
            <div className="flex items-center justify-between gap-3 text-sm">
              <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Newer</Button>
              Page {page}
              <Button variant="outline" disabled={!data?.hasMore} onClick={() => setPage(page + 1)}>Older</Button>
            </div>
          )}
        </section>
      </div>
      <Modal isOpen={composing} title="Leave a note" onClose={() => { if (!pending) setComposing(false); }}>
        {form}{failure}
      </Modal>
      <Modal isOpen={Boolean(resolveId)} title="Resolve this note?" description="Resolved notes cannot be reopened."
        onClose={() => { if (!pending) setResolveId(''); }}>
        <p className="mb-4 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{data?.notes.find(n => n.id === resolveId)?.content}</p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={pending} onClick={() => setResolveId('')}>Cancel</Button>
          <Button loading={pending} onClick={() => mutation.mutate({ id: resolveId, action: 'RESOLVE' })}>Resolve note</Button>
        </div>
      </Modal>
    </div>
  );
}
