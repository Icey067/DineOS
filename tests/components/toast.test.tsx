// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ToastProvider, useToast } from '@/components/ui/Toast';

function Trigger({ kind }: { kind: 'success' | 'error' | 'info' }) {
  const { toast } = useToast();
  return (
    <button type="button" onClick={() => toast({ title: 'Title', msg: 'Message', kind })}>
      show
    </button>
  );
}

function renderToast(kind: 'success' | 'error' | 'info') {
  render(
    <ToastProvider>
      <Trigger kind={kind} />
    </ToastProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'show' }));
}

afterEach(cleanup);

describe('ToastProvider', () => {
  it('announces errors assertively and other kinds politely', () => {
    renderToast('error');
    expect(screen.getByRole('alert').textContent).toContain('Title');
    cleanup();
    renderToast('success');
    expect(screen.getByRole('status').textContent).toContain('Title');
  });

  it('marks decorative icons hidden from assistive technology', () => {
    const { container } = render(
      <ToastProvider>
        <Trigger kind="info" />
      </ToastProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'show' }));
    const icons = container.querySelectorAll('svg');
    expect(icons.length).toBeGreaterThan(0);
    icons.forEach((icon) => expect(icon.getAttribute('aria-hidden')).toBe('true'));
  });

  it('lets keyboard users dismiss a toast', () => {
    renderToast('info');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(screen.queryByText('Title')).toBeNull();
  });
});
