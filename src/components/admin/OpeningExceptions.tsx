'use client';

import { useState, type FormEvent } from 'react';
import { Button, Card, Input, Modal, Select } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/Toast';

type Draft = {
  date: string;
  previous: string | null;
  closed: boolean;
  opens: string;
  closes: string;
};

function draftFor(date = '', previous: string | null = null): Draft {
  const [opens, closes] = previous && previous !== 'closed' ? previous.split('-') : ['09:00', '23:00'];
  return { date, previous, closed: !previous || previous === 'closed', opens, closes };
}

export function OpeningExceptions({ timezone, openingHours, onChange }: {
  timezone: string;
  openingHours: Record<string, string>;
  onChange: (hours: Record<string, string>) => void;
}) {
  const { toast } = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const exceptions = Object.entries(openingHours)
    .filter(([key]) => /^\d{4}-\d{2}-\d{2}$/.test(key))
    .sort(([a], [b]) => a.localeCompare(b));

  function edit(next: Draft) {
    setDraft(next);
    setError('');
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || saving) return;
    const remove = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'remove';
    if (!remove && !draft.closed && draft.opens >= draft.closes) {
      setError('Closing time must be after opening time on the same day.');
      return;
    }
    const window = remove ? null : draft.closed ? 'closed' : `${draft.opens}-${draft.closes}`;
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/restaurants/opening-exceptions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: draft.date, timezone, previous: draft.previous, window }),
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error || 'Unable to save opening hours.');
        return;
      }
      onChange(data.openingHours);
      setDraft(null);
      toast({ title: remove ? 'Regular hours restored' : 'Opening exception saved', kind: 'success' });
    } catch {
      setError('Could not reach the restaurant settings. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="space-y-4 p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-medium text-[#171717]">Opening exceptions</h2>
          <p className="text-sm text-[#525252]">
            One closure or interval per date in {timezone}. It replaces the entire day, including overnight hours.
          </p>
        </div>
        <Button type="button" variant="outline" onClick={() => edit(draftFor())}>Add exception</Button>
      </div>
      {exceptions.length === 0 && <p className="text-sm text-[#525252]">Regular weekly hours apply every day.</p>}
      {exceptions.map(([date, window]) => (
        <div key={date} className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <p className="text-sm">{date} · {window === 'closed' ? 'Closed all day' : window}</p>
          <Button type="button" size="sm" variant="outline" aria-label={`Edit exception for ${date}`}
            onClick={() => edit(draftFor(date, window))}>Edit</Button>
        </div>
      ))}
      <Modal isOpen={draft !== null} onClose={() => { if (!saving) setDraft(null); }}
        title={draft?.previous ? 'Edit opening exception' : 'Add opening exception'}
        description={`All times are local to ${timezone}.`}>
        {draft && <form className="space-y-4" onSubmit={save}>
          <Input label="Date" type="date" required min="1000-01-01" max="9999-12-31"
            disabled={saving || draft.previous !== null} value={draft.date}
            onChange={e => setDraft({ ...draft, date: e.target.value })} />
          <Select label="Schedule" disabled={saving} value={draft.closed ? 'closed' : 'hours'}
            onChange={e => setDraft({ ...draft, closed: e.target.value === 'closed' })}>
            <option value="closed">Closed all day</option>
            <option value="hours">Exceptional opening hours</option>
          </Select>
          {!draft.closed && <div className="grid grid-cols-2 gap-3">
            <Input label="Opens" type="time" required disabled={saving} value={draft.opens}
              onChange={e => setDraft({ ...draft, opens: e.target.value })} />
            <Input label="Closes" type="time" required disabled={saving} value={draft.closes}
              onChange={e => setDraft({ ...draft, closes: e.target.value })} />
          </div>}
          {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" loading={saving}>Save exception</Button>
            {draft.previous && <Button type="submit" value="remove" formNoValidate disabled={saving}
              variant="outline">Remove and restore weekly hours</Button>}
          </div>
        </form>}
      </Modal>
    </Card>
  );
}
