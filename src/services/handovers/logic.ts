export const HANDOVER_AREAS = ['GENERAL', 'FLOOR', 'KITCHEN', 'INVENTORY'] as const;
export const HANDOVER_STATUSES = ['OPEN', 'ACKNOWLEDGED', 'RESOLVED'] as const;
export const HANDOVER_MAX_LENGTH = 1000;

export type HandoverNote = {
  id: string;
  area: typeof HANDOVER_AREAS[number];
  content: string;
  status: typeof HANDOVER_STATUSES[number];
  author: string;
  createdAt: string;
  shiftStart: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
};

export type HandoverLog = {
  timezone: string;
  shifts: { id: string; startsAt: string; endsAt: string }[];
  notes: HandoverNote[];
  hasMore: boolean;
};
