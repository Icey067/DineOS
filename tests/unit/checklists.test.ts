import { describe, expect, it } from 'vitest';
import {
  assignChecklistSchema,
  createChecklistTemplateSchema,
  toggleChecklistTaskSchema,
  updateChecklistTemplateSchema,
} from '@/lib/validations/schemas';
import {
  getChecklistProgress,
  normalizeChecklistCategoryLabel,
  partitionAssignments,
  type ChecklistAssignment,
} from '@/services/checklists/logic';

describe('checklists domain logic', () => {
  it('computes checklist progress accurately', () => {
    expect(getChecklistProgress([])).toEqual({ completed: 0, total: 0, percent: 0 });
    expect(
      getChecklistProgress([
        { isCompleted: true },
        { isCompleted: false },
        { isCompleted: true },
      ])
    ).toEqual({ completed: 2, total: 3, percent: 67 });
  });

  it('partitions pending and completed assignments', () => {
    const base: Omit<ChecklistAssignment, 'id' | 'status'> = {
      templateId: '11111111-1111-4111-8111-111111111111',
      title: 'Opening',
      category: 'OPENING',
      assignedTo: '22222222-2222-4222-8222-222222222222',
      assigneeName: 'Test Waiter',
      assignedBy: '33333333-3333-4333-8333-333333333333',
      assignerName: 'Test Manager',
      dueDate: '2027-01-01',
      completedAt: null,
      createdAt: '2027-01-01T08:00:00Z',
      tasks: [],
    };
    const { pending, completed } = partitionAssignments([
      { ...base, id: 'a1', status: 'PENDING' },
      { ...base, id: 'a2', status: 'COMPLETED', completedAt: '2027-01-01T09:00:00Z' },
    ]);
    expect(pending.map((a) => a.id)).toEqual(['a1']);
    expect(completed.map((a) => a.id)).toEqual(['a2']);
  });

  it('formats checklist category labels', () => {
    expect(normalizeChecklistCategoryLabel('OPENING')).toBe('Opening');
    expect(normalizeChecklistCategoryLabel('CLEANING')).toBe('Cleaning');
  });
});

describe('checklists validation schemas', () => {
  it('requires at least one task when creating a checklist template', () => {
    const bad = createChecklistTemplateSchema.safeParse({
      title: 'Opening Prep',
      category: 'OPENING',
      tasks: [],
    });
    expect(bad.success).toBe(false);

    const good = createChecklistTemplateSchema.safeParse({
      title: 'Opening Prep',
      category: 'OPENING',
      tasks: [{ title: 'Sanitize counters', notes: 'Use food-safe spray' }],
    });
    expect(good.success).toBe(true);
  });

  it('rejects empty update payloads', () => {
    expect(updateChecklistTemplateSchema.safeParse({}).success).toBe(false);
    expect(updateChecklistTemplateSchema.safeParse({ isActive: false }).success).toBe(true);
  });

  it('validates assignment and task completion payloads', () => {
    expect(
      assignChecklistSchema.safeParse({
        templateId: '11111111-1111-4111-8111-111111111111',
        assignedTo: '22222222-2222-4222-8222-222222222222',
        dueDate: '2027-01-02',
      }).success
    ).toBe(true);

    expect(toggleChecklistTaskSchema.parse({})).toEqual({ completed: true });
    expect(toggleChecklistTaskSchema.parse({ completed: false })).toEqual({ completed: false });
  });
});
