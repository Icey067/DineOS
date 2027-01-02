'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ClipboardCheck, Edit3, Plus, Power, Trash2, UserPlus } from 'lucide-react';
import { Badge, Button, Card, EmptyState, Input, Modal, Select, Spinner } from '@/components/ui/primitives';
import { requestJson } from '@/lib/http/request-json';
import {
  CHECKLIST_CATEGORIES,
  CHECKLIST_MAX_TASKS,
  getChecklistProgress,
  normalizeChecklistCategoryLabel,
  type ChecklistAssignment,
  type ChecklistAssignmentsResult,
  type ChecklistCategory,
  type ChecklistTemplate,
  type ChecklistTemplatesResult,
} from '@/services/checklists/logic';

type Props = {
  memberId: string;
};

type TaskDraft = { title: string; notes: string };

async function callChecklistApi<T>(memberId: string, path: string, options: RequestInit = {}): Promise<T> {
  const { ok, body } = await requestJson(
    path,
    {
      ...options,
      cache: 'no-store',
      headers: {
        'X-Checklist-Member': memberId,
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    },
    15000
  ).catch(() => {
    throw new Error('Connection interrupted. Refresh the page and try again.');
  });
  if (!ok || !body) {
    throw new Error((body as { error?: string })?.error || 'Request failed.');
  }
  return body as T;
}

export function ChecklistManagerWorkspace({ memberId }: Props) {
  const queryClient = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<ChecklistTemplate | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<ChecklistCategory>('OPENING');
  const [tasks, setTasks] = useState<TaskDraft[]>([{ title: '', notes: '' }]);
  const [formError, setFormError] = useState<string | null>(null);

  const [assignTemplateId, setAssignTemplateId] = useState('');
  const [assignMemberId, setAssignMemberId] = useState('');
  const [assignDueDate, setAssignDueDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [assignError, setAssignError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string>('');

  const templatesQuery = useQuery({
    queryKey: ['admin-checklist-templates', memberId],
    queryFn: () => callChecklistApi<ChecklistTemplatesResult>(memberId, '/api/admin/checklists'),
  });

  const assignmentsQuery = useQuery({
    queryKey: ['admin-checklist-assignments', memberId, statusFilter],
    queryFn: () => {
      const qs = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '';
      return callChecklistApi<ChecklistAssignmentsResult>(
        memberId,
        `/api/admin/checklists/assignments${qs}`
      );
    },
  });

  const saveTemplateMutation = useMutation({
    mutationFn: async () => {
      const cleanedTasks = tasks
        .map((t) => ({ title: t.title.trim(), notes: t.notes.trim() }))
        .filter((t) => t.title.length > 0);
      if (!title.trim()) throw new Error('Checklist title is required.');
      if (cleanedTasks.length === 0) throw new Error('Add at least one task.');

      if (editingTemplate) {
        return callChecklistApi(memberId, `/api/admin/checklists/${editingTemplate.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            title: title.trim(),
            description: description.trim(),
            category,
            tasks: cleanedTasks,
          }),
        });
      }
      return callChecklistApi(memberId, '/api/admin/checklists', {
        method: 'POST',
        body: JSON.stringify({
          title: title.trim(),
          description: description.trim(),
          category,
          tasks: cleanedTasks,
        }),
      });
    },
    onSuccess: () => {
      setModalOpen(false);
      setFormError(null);
      queryClient.invalidateQueries({ queryKey: ['admin-checklist-templates', memberId] });
    },
    onError: (err: Error) => setFormError(err.message),
  });

  const toggleActiveMutation = useMutation({
    mutationFn: (tpl: ChecklistTemplate) =>
      callChecklistApi(memberId, `/api/admin/checklists/${tpl.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !tpl.isActive }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-checklist-templates', memberId] });
    },
  });

  const assignMutation = useMutation({
    mutationFn: () => {
      if (!assignTemplateId) throw new Error('Select a checklist template.');
      if (!assignMemberId) throw new Error('Select an active staff member.');
      return callChecklistApi(memberId, '/api/admin/checklists/assignments', {
        method: 'POST',
        body: JSON.stringify({
          templateId: assignTemplateId,
          assignedTo: assignMemberId,
          dueDate: assignDueDate || undefined,
        }),
      });
    },
    onSuccess: () => {
      setAssignError(null);
      queryClient.invalidateQueries({ queryKey: ['admin-checklist-assignments', memberId] });
    },
    onError: (err: Error) => setAssignError(err.message),
  });

  const openCreateModal = () => {
    setEditingTemplate(null);
    setTitle('');
    setDescription('');
    setCategory('OPENING');
    setTasks([{ title: '', notes: '' }]);
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (tpl: ChecklistTemplate) => {
    setEditingTemplate(tpl);
    setTitle(tpl.title);
    setDescription(tpl.description);
    setCategory(tpl.category);
    setTasks(
      tpl.tasks.length > 0
        ? tpl.tasks.map((t) => ({ title: t.title, notes: t.notes }))
        : [{ title: '', notes: '' }]
    );
    setFormError(null);
    setModalOpen(true);
  };

  const templates = templatesQuery.data?.templates ?? [];
  const activeTemplates = templates.filter((t) => t.isActive);
  const staffOptions = templatesQuery.data?.staff ?? [];
  const assignments = assignmentsQuery.data?.assignments ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-neutral-900">Operational Checklists</h1>
          <p className="text-sm text-neutral-600">
            Create reusable opening, cleaning, and closing checklists and assign them to staff.
          </p>
        </div>
        <Button onClick={openCreateModal}>
          <Plus className="mr-1.5 h-4 w-4" />
          New checklist template
        </Button>
      </div>

      <Card className="p-4 sm:p-5 space-y-4">
        <div className="flex items-center gap-2">
          <UserPlus className="h-4 w-4 text-[#c2410c]" />
          <h2 className="text-sm font-semibold text-neutral-900">Assign Checklist to Staff</h2>
        </div>
        <div className="grid gap-3 sm:grid-cols-4 items-end">
          <Select
            label="Checklist template"
            value={assignTemplateId}
            onChange={(e) => setAssignTemplateId(e.target.value)}
          >
            <option value="">Select template…</option>
            {activeTemplates.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                {tpl.title} ({normalizeChecklistCategoryLabel(tpl.category)})
              </option>
            ))}
          </Select>

          <Select
            label="Assign to staff member"
            value={assignMemberId}
            onChange={(e) => setAssignMemberId(e.target.value)}
          >
            <option value="">Select staff…</option>
            {staffOptions.map((s) => (
              <option key={s.memberId} value={s.memberId}>
                {s.name} ({s.role})
              </option>
            ))}
          </Select>

          <Input
            label="Due date"
            type="date"
            value={assignDueDate}
            onChange={(e) => setAssignDueDate(e.target.value)}
          />

          <Button
            onClick={() => assignMutation.mutate()}
            loading={assignMutation.isPending}
            disabled={activeTemplates.length === 0 || staffOptions.length === 0}
          >
            Assign checklist
          </Button>
        </div>
        {assignError && (
          <p role="alert" className="text-xs text-red-700">
            {assignError}
          </p>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-neutral-900">Checklist Templates</h2>
            <span className="text-xs text-neutral-500">{templates.length} total</span>
          </div>

          {templatesQuery.isLoading ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : templates.length === 0 ? (
            <EmptyState
              icon={<ClipboardCheck className="h-6 w-6" />}
              title="No checklist templates yet"
              subtitle="Create your first opening, cleaning, or closing checklist template."
            />
          ) : (
            <ul className="divide-y divide-black/10">
              {templates.map((tpl) => (
                <li key={tpl.id} className="py-3 first:pt-0 last:pb-0 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-sm text-neutral-900">{tpl.title}</span>
                        <Badge tone="neutral">{normalizeChecklistCategoryLabel(tpl.category)}</Badge>
                        <Badge tone={tpl.isActive ? 'green' : 'amber'}>
                          {tpl.isActive ? 'Active' : 'Inactive'}
                        </Badge>
                      </div>
                      {tpl.description && (
                        <p className="mt-1 text-xs text-neutral-600">{tpl.description}</p>
                      )}
                      <p className="mt-1 text-xs text-neutral-500">
                        {tpl.tasks.length} {tpl.tasks.length === 1 ? 'task' : 'tasks'}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button variant="outline" size="sm" onClick={() => openEditModal(tpl)}>
                        <Edit3 className="h-3.5 w-3.5 mr-1" />
                        Edit
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => toggleActiveMutation.mutate(tpl)}
                        disabled={toggleActiveMutation.isPending}
                      >
                        <Power className="h-3.5 w-3.5 mr-1" />
                        {tpl.isActive ? 'Deactivate' : 'Activate'}
                      </Button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card className="p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-neutral-900">Assigned Checklists</h2>
            <Select
              aria-label="Filter assignments by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="">All statuses</option>
              <option value="PENDING">Pending</option>
              <option value="COMPLETED">Completed</option>
            </Select>
          </div>

          {assignmentsQuery.isLoading ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : assignments.length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 className="h-6 w-6" />}
              title="No assigned checklists"
              subtitle="Assign an active checklist template to a staff member above."
            />
          ) : (
            <ul className="divide-y divide-black/10">
              {assignments.map((a: ChecklistAssignment) => {
                const progress = getChecklistProgress(a.tasks);
                return (
                  <li key={a.id} className="py-3 first:pt-0 last:pb-0 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-sm text-neutral-900">{a.title}</span>
                        <Badge tone={a.status === 'COMPLETED' ? 'green' : 'amber'}>
                          {a.status === 'COMPLETED' ? 'Completed' : 'Pending'}
                        </Badge>
                      </div>
                      <span className="text-xs font-medium text-neutral-600 tabular-nums">
                        {progress.completed}/{progress.total} tasks
                      </span>
                    </div>
                    <p className="text-xs text-neutral-600">
                      Assigned to <span className="font-medium text-neutral-800">{a.assigneeName}</span> · Due{' '}
                      {a.dueDate}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      <Modal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingTemplate ? 'Edit Checklist Template' : 'New Checklist Template'}
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            saveTemplateMutation.mutate();
          }}
        >
          <Input
            label="Template title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g., Morning Kitchen Opening"
            required
          />
          <Select
            label="Category"
            value={category}
            onChange={(e) => setCategory(e.target.value as ChecklistCategory)}
          >
            {CHECKLIST_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {normalizeChecklistCategoryLabel(c)}
              </option>
            ))}
          </Select>
          <Input
            label="Description (optional)"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Brief instructions for staff"
          />

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-neutral-700">Tasks ({tasks.length})</span>
              {tasks.length < CHECKLIST_MAX_TASKS && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setTasks([...tasks, { title: '', notes: '' }])}
                >
                  <Plus className="h-3.5 w-3.5 mr-1" />
                  Add task
                </Button>
              )}
            </div>
            <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
              {tasks.map((task, idx) => (
                <div key={idx} className="flex items-start gap-2 rounded-lg border border-black/10 p-2">
                  <div className="flex-1 space-y-1.5">
                    <Input
                      aria-label={`Task ${idx + 1} title`}
                      value={task.title}
                      onChange={(e) => {
                        const next = [...tasks];
                        next[idx] = { ...next[idx], title: e.target.value };
                        setTasks(next);
                      }}
                      placeholder={`Task ${idx + 1}`}
                    />
                    <Input
                      aria-label={`Task ${idx + 1} notes`}
                      value={task.notes}
                      onChange={(e) => {
                        const next = [...tasks];
                        next[idx] = { ...next[idx], notes: e.target.value };
                        setTasks(next);
                      }}
                      placeholder="Optional notes"
                    />
                  </div>
                  {tasks.length > 1 && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`Remove task ${idx + 1}`}
                      onClick={() => setTasks(tasks.filter((_, i) => i !== idx))}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {formError && (
            <p role="alert" className="text-xs text-red-700">
              {formError}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={saveTemplateMutation.isPending}>
              {editingTemplate ? 'Save changes' : 'Create template'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
