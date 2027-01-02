'use client';

import { useEffect, useState } from 'react';
import { Select } from '@/components/ui/primitives';

export function BookingSlots({ date, duration, tableId, editId, onSelect }: {
  date: string;
  duration: string;
  tableId: string;
  editId: string | null;
  onSelect: (start: string) => void;
}) {
  const [slots, setSlots] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ date, tableId, durationMinutes: duration });
    if (editId) params.set('editId', editId);
    fetch('/api/staff/bookings/slots?' + params, { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error('Could not load booking times.');
        const data = await response.json();
        if (!controller.signal.aborted) setSlots(data.slots);
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [date, duration, tableId, editId]);

  if (failed) return <p role="alert" className="text-sm text-red-800">Could not load suggestions. Enter a time manually.</p>;
  if (!slots) return <p role="status" className="text-sm">Checking available times…</p>;
  if (!slots.length) return <p role="status" className="text-sm">No quarter-hour starts available on {date}.</p>;
  return (
    <Select label={`Suggested starts on ${date}`} value="" onChange={e => onSelect(`${date}T${e.target.value}`)}>
      <option value="" disabled>Choose a time or enter one manually</option>
      {slots.map(time => <option key={time} value={time}>{time}</option>)}
    </Select>
  );
}
