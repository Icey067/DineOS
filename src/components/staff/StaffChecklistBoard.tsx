'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Circle, ClipboardCheck, RefreshCw } from 'lucide-react';
import { Badge, Button, Card, EmptyState, Spinner } from '@/components/ui/primitives';
import { requestJson } from '@/lib/http/request-json';
import {
  getChecklistProgress,
  normalizeChecklistCategoryLabel,
  partitionAssignments,
  type ChecklistAssignment,
  type ChecklistAssignmentsResult,
} from '@/services/checklists/logic';

type Props = {
  memberId: string;
};

async function fetchMyChecklists(memberId: string): Promise<ChecklistAssignmentsResult> {
  const { ok, body } = await requestJson(
    '/api/staff/checklists',
    {
      cache: 'no-store',
      headers: { 'X-Checklist-Member': memberId },
    },
    15000
  ).catch(() => {
    throw new Error('Connection interrupted. Refresh your checklists.');
  });
  if (!ok || !body) {
    throw new Error((body as { error?: string })?.error || 'Could not load checklists.');
  }
  return body as ChecklistAssignmentsResult;
}

function formatCompletedTime(value: string, timeZone: string): string {
  return new Date(value).toLocaleString('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function StaffChecklistBoard({ memberId }: Props) {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ['staff-checklists', memberId],
    queryFn: () => fetchMyChecklists(memberId),
  });

  const toggleMutation = useMutation({
    mutationFn: async ({
      assignmentId,
      taskId,
      completed,
    }: {
      assignmentId: string;
      taskId: string;
      completed: boolean;
    }) => {
      const { ok, body } = await requestJson(
        `/api/staff/checklists/${assignmentId}/tasks/${taskId}/complete`,
        {
          method: 'POST',
          cache: 'no-store',
          headers: {
            'X-Checklist-Member': memberId,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ completed }),
        },
        15000
      ).catch(() => {
        throw new Error('Connection interrupted. Please try again.');
      });
      if (!ok || !body) {
        throw new Error((body as { error?: string })?.error || 'Could not update task.');
      }
      return body;
    },
    onSuccess: () => {
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: ['staff-checklists', memberId] });
    },
    onError: (err: Error) => setActionError(err.message),
  });

  const assignments = query.data?.assignments ?? [];
  const timezone = query.data?.timezone ?? 'UTC';
  const { pending, completed } = partitionAssignments(assignments);

  const renderAssignment = (assignment: ChecklistAssignment) => {
    const progress = getChecklistProgress(assignment.tasks);
    return (
      <Card key={assignment.id} className="p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold text-neutral-900">{assignment.title}</h3>
              <Badge tone="neutral">{normalizeChecklistCategoryLabel(assignment.category)}</Badge>
              <Badge tone={assignment.status === 'COMPLETED' ? 'green' : 'amber'}>
                {assignment.status === 'COMPLETED' ? 'Completed' : 'Pending'}
              </Badge>
            </div>
            <p className="mt-1 text-xs text-neutral-600">
              Due {assignment.dueDate} · Assigned by {assignment.assignerName}
            </p>
          </div>
          <span className="text-xs font-semibold text-neutral-700 tabular-nums">
            {progress.completed} / {progress.total} ({progress.percent}%)
          </span>
        </div>

        <ul className="divide-y divide-black/10">
          {assignment.tasks.map((task) => (
            <li key={task.id} className="py-2.5 first:pt-0 last:pb-0 flex items-start gap-3">
              <button
                type="button"
                aria-label={`${task.isCompleted ? 'Mark incomplete' : 'Mark completed'}: ${task.title}`}
                disabled={toggleMutation.isPending}
                onClick={() =>
                  toggleMutation.mutate({
                    assignmentId: assignment.id,
                    taskId: task.id,
                    completed: !task.isCompleted,
                  })
                }
                className="mt-0.5 shrink-0 text-[#c2410c] hover:opacity-80 disabled:opacity-50"
              >
                {task.isCompleted ? (
                  <CheckCircle2 className="h-5 w-5 text-emerald-600" />
                ) : (
                  <Circle className="h-5 w-5 text-neutral-400" />
                )}
              </button>
              <div className="min-w-0 flex-1">
                <p
                  className={
                    task.isCompleted
                      ? 'text-sm text-neutral-500 line-through'
                      : 'text-sm font-medium text-neutral-900'
                  }
                >
                  {task.title}
                </p>
                {task.notes && <p className="text-xs text-neutral-600 mt-0.5">{task.notes}</p>}
                {task.isCompleted && task.completedAt && (
                  <p className="text-[11px] text-emerald-700 mt-1">
                    Completed {formatCompletedTime(task.completedAt, timezone)}
                    {task.completedByName ? ` by ${task.completedByName}` : ''}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ul>
      </Card>
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-neutral-900">My Operational Checklists</h1>
          <p className="text-sm text-neutral-600">
            Complete your assigned opening, cleaning, prep, and closing tasks.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => query.refetch()} loading={query.isFetching}>
          <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
          Refresh
        </Button>
      </div>

      {actionError && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {actionError}
        </p>
      )}

      {query.isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : assignments.length === 0 ? (
        <EmptyState
          icon={<ClipboardCheck className="h-6 w-6" />}
          title="No checklists assigned"
          subtitle="Checklists assigned to you by a manager will appear here."
        />
      ) : (
        <div className="space-y-8">
          <section className="space-y-3">
            <h2 className="text-sm font-semibold text-neutral-800">
              Pending ({pending.length})
            </h2>
            {pending.length === 0 ? (
              <p className="text-sm text-neutral-500">All assigned checklists are completed.</p>
            ) : (
              <div className="grid gap-4 lg:grid-cols-2">{pending.map(renderAssignment)}</div>
            )}
          </section>

          <section className="space-y-3">
            <h2 className="text-sm font-semibold text-neutral-800">
              Completed ({completed.length})
            </h2>
            {completed.length === 0 ? (
              <p className="text-sm text-neutral-500">No completed checklists yet.</p>
            ) : (
              <div className="grid gap-4 lg:grid-cols-2">{completed.map(renderAssignment)}</div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
