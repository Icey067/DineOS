// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HandoverBoard } from '@/components/staff/HandoverBoard';
import { buildTenant, FIXTURE_TIME } from '../fixtures/factories';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('drops the previous restaurant’s notes and draft on switch, even when the next request fails', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10000 } } });
  const board = ({ restaurant, member }: ReturnType<typeof buildTenant>) => (
    <QueryClientProvider client={client}>
      <HandoverBoard key={member.id} restaurantId={restaurant.id} memberId={member.id} canReview={false} />
    </QueryClientProvider>
  );
  const first = buildTenant(1);
  const second = buildTenant(2);
  const log = { timezone: 'UTC', shifts: [], hasMore: false, notes: [] };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...log, notes: [{
      id: 'first', author: 'Test staff', area: 'GENERAL', status: 'OPEN',
      createdAt: FIXTURE_TIME, content: '<b>First restaurant</b>',
    }] }))
    .mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(log));
  vi.stubGlobal('fetch', fetcher);
  const { rerender } = render(board(first));
  const text = await screen.findByText('<b>First restaurant</b>');
  expect(text.querySelector('b')).toBeNull();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Private draft' } });
  rerender(board(second));
  expect(screen.queryByText('<b>First restaurant</b>')).toBeNull();
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  expect((await screen.findByRole('alert')).textContent).toContain('Unavailable');
  expect(fetcher.mock.calls[1][1].headers['X-Handover-Member']).toBe(second.member.id);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText('No handover notes yet');
  expect(screen.queryByText('<b>First restaurant</b>')).toBeNull();
  client.clear();
});
