export const CHECKLIST_CATEGORIES = ['OPENING', 'CLEANING', 'CLOSING', 'PREP', 'GENERAL'] as const;
export const CHECKLIST_ASSIGNMENT_STATUSES = ['PENDING', 'COMPLETED'] as const;

export type ChecklistCategory = (typeof CHECKLIST_CATEGORIES)[number];
export type ChecklistAssignmentStatus = (typeof CHECKLIST_ASSIGNMENT_STATUSES)[number];

export const CHECKLIST_TITLE_MAX_LENGTH = 120;
export const CHECKLIST_DESCRIPTION_MAX_LENGTH = 500;
export const CHECKLIST_TASK_TITLE_MAX_LENGTH = 200;
export const CHECKLIST_TASK_NOTES_MAX_LENGTH = 500;
export const CHECKLIST_MAX_TASKS = 50;

export interface ChecklistTemplateTask {
  id: string;
  title: string;
  notes: string;
  sortOrder: number;
}

export interface ChecklistTemplate {
  id: string;
  title: string;
  description: string;
  category: ChecklistCategory;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  tasks: ChecklistTemplateTask[];
}

export interface ChecklistStaffOption {
  memberId: string;
  name: string;
  role: string;
}

export interface ChecklistTemplatesResult {
  templates: ChecklistTemplate[];
  staff: ChecklistStaffOption[];
}

export interface ChecklistAssignmentTask {
  id: string;
  title: string;
  notes: string;
  sortOrder: number;
  isCompleted: boolean;
  completedAt: string | null;
  completedBy: string | null;
  completedByName: string | null;
}

export interface ChecklistAssignment {
  id: string;
  templateId: string;
  title: string;
  category: ChecklistCategory;
  assignedTo: string;
  assigneeName: string;
  assignedBy: string;
  assignerName: string;
  dueDate: string;
  status: ChecklistAssignmentStatus;
  completedAt: string | null;
  createdAt: string;
  tasks: ChecklistAssignmentTask[];
}

export interface ChecklistAssignmentsResult {
  timezone: string;
  assignments: ChecklistAssignment[];
}

export interface ChecklistProgress {
  completed: number;
  total: number;
  percent: number;
}

export function getChecklistProgress(tasks: readonly Pick<ChecklistAssignmentTask, 'isCompleted'>[]): ChecklistProgress {
  const total = tasks.length;
  if (total === 0) return { completed: 0, total: 0, percent: 0 };
  const completed = tasks.filter((t) => t.isCompleted).length;
  return {
    completed,
    total,
    percent: Math.round((completed / total) * 100),
  };
}

export function partitionAssignments(assignments: readonly ChecklistAssignment[]): {
  pending: ChecklistAssignment[];
  completed: ChecklistAssignment[];
} {
  const pending: ChecklistAssignment[] = [];
  const completed: ChecklistAssignment[] = [];
  for (const assignment of assignments) {
    if (assignment.status === 'COMPLETED') {
      completed.push(assignment);
    } else {
      pending.push(assignment);
    }
  }
  return { pending, completed };
}

export function normalizeChecklistCategoryLabel(category: ChecklistCategory): string {
  return category[0] + category.slice(1).toLowerCase();
}
