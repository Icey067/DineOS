import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRestaurantAccess: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('@/lib/auth/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/session')>();
  return {
    ...actual,
    requireRestaurantAccess: mocks.requireRestaurantAccess,
  };
});

vi.mock('@/lib/db', async () => {
  const actual = await vi.importActual<typeof import('@/lib/db')>('@/lib/db');
  return {
    ...actual,
    requireSupabaseDb: () => ({ rpc: mocks.rpc }),
  };
});

import { GET as adminGetTemplates, POST as adminCreateTemplate } from '@/app/api/admin/checklists/route';
import { PATCH as adminPatchTemplate } from '@/app/api/admin/checklists/[templateId]/route';
import { POST as adminAssignChecklist } from '@/app/api/admin/checklists/assignments/route';
import { GET as staffGetChecklists } from '@/app/api/staff/checklists/route';
import { POST as staffToggleTask } from '@/app/api/staff/checklists/[assignmentId]/tasks/[taskId]/complete/route';

const RESTAURANT_ID = '11111111-1111-4111-8111-111111111111';
const MANAGER_MEMBER_ID = '22222222-2222-4222-8222-222222222222';
const WAITER_MEMBER_ID = '33333333-3333-4333-8333-333333333333';
const TEMPLATE_ID = '44444444-4444-4444-8444-444444444444';
const ASSIGNMENT_ID = '55555555-5555-4555-8555-555555555555';
const TASK_ID = '66666666-6666-4666-8666-666666666666';

describe('checklist API routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects non-manager roles on admin checklist endpoints', async () => {
    mocks.requireRestaurantAccess.mockResolvedValue({
      restaurantId: RESTAURANT_ID,
      memberId: WAITER_MEMBER_ID,
      role: 'WAITER',
      permissions: [],
    });

    const res = await adminGetTemplates(new Request('http://localhost/api/admin/checklists'));
    expect(res.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('rejects stale X-Checklist-Member header with 409', async () => {
    mocks.requireRestaurantAccess.mockResolvedValue({
      restaurantId: RESTAURANT_ID,
      memberId: MANAGER_MEMBER_ID,
      role: 'MANAGER',
    });

    const res = await adminCreateTemplate(
      new Request('http://localhost/api/admin/checklists', {
        method: 'POST',
        headers: { 'X-Checklist-Member': WAITER_MEMBER_ID },
        body: JSON.stringify({
          title: 'Opening',
          category: 'OPENING',
          tasks: [{ title: 'Unlock doors', notes: '' }],
        }),
      })
    );
    expect(res.status).toBe(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('allows managers to create, update, and assign checklists', async () => {
    mocks.requireRestaurantAccess.mockResolvedValue({
      restaurantId: RESTAURANT_ID,
      memberId: MANAGER_MEMBER_ID,
      role: 'MANAGER',
    });
    mocks.rpc
      .mockResolvedValueOnce({ data: { id: TEMPLATE_ID, title: 'Opening', isActive: true }, error: null })
      .mockResolvedValueOnce({ data: { id: TEMPLATE_ID, title: 'Opening', isActive: false }, error: null })
      .mockResolvedValueOnce({
        data: { id: ASSIGNMENT_ID, status: 'PENDING', assignedTo: WAITER_MEMBER_ID, dueDate: '2027-01-01' },
        error: null,
      });

    const createRes = await adminCreateTemplate(
      new Request('http://localhost/api/admin/checklists', {
        method: 'POST',
        body: JSON.stringify({
          title: 'Opening',
          category: 'OPENING',
          tasks: [{ title: 'Unlock doors', notes: '' }],
        }),
      })
    );
    expect(createRes.status).toBe(201);

    const patchRes = await adminPatchTemplate(
      new Request(`http://localhost/api/admin/checklists/${TEMPLATE_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: false }),
      }),
      { params: Promise.resolve({ templateId: TEMPLATE_ID }) }
    );
    expect(patchRes.status).toBe(200);

    const assignRes = await adminAssignChecklist(
      new Request('http://localhost/api/admin/checklists/assignments', {
        method: 'POST',
        body: JSON.stringify({
          templateId: TEMPLATE_ID,
          assignedTo: WAITER_MEMBER_ID,
          dueDate: '2027-01-01',
        }),
      })
    );
    expect(assignRes.status).toBe(201);
  });

  it('allows assigned staff to list and complete tasks and surfaces RPC 403 errors', async () => {
    mocks.requireRestaurantAccess.mockResolvedValue({
      restaurantId: RESTAURANT_ID,
      memberId: WAITER_MEMBER_ID,
      role: 'WAITER',
    });
    mocks.rpc
      .mockResolvedValueOnce({ data: { timezone: 'UTC', assignments: [] }, error: null })
      .mockResolvedValueOnce({
        data: {
          assignmentId: ASSIGNMENT_ID,
          assignmentStatus: 'COMPLETED',
          assignmentCompletedAt: '2027-01-01T10:00:00Z',
          taskId: TASK_ID,
          isCompleted: true,
          completedAt: '2027-01-01T10:00:00Z',
          completedBy: WAITER_MEMBER_ID,
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'RESTRO_ERR:403:You can only update tasks on checklists assigned to you.' },
      });

    const listRes = await staffGetChecklists(new Request('http://localhost/api/staff/checklists'));
    expect(listRes.status).toBe(200);

    const okRes = await staffToggleTask(
      new Request(`http://localhost/api/staff/checklists/${ASSIGNMENT_ID}/tasks/${TASK_ID}/complete`, {
        method: 'POST',
        body: JSON.stringify({ completed: true }),
      }),
      { params: Promise.resolve({ assignmentId: ASSIGNMENT_ID, taskId: TASK_ID }) }
    );
    expect(okRes.status).toBe(200);

    const forbiddenRes = await staffToggleTask(
      new Request(`http://localhost/api/staff/checklists/${ASSIGNMENT_ID}/tasks/${TASK_ID}/complete`, {
        method: 'POST',
        body: JSON.stringify({ completed: true }),
      }),
      { params: Promise.resolve({ assignmentId: ASSIGNMENT_ID, taskId: TASK_ID }) }
    );
    expect(forbiddenRes.status).toBe(403);
  });
});
