import type { TableAvailabilityStatus } from '@/types/database';

export interface TableAvailabilityView {
  isActive: boolean;
  availabilityStatus?: TableAvailabilityStatus | null;
}

/** A table can take guests only when it is active and in service. */
export function isTableAvailableForGuests(table: TableAvailabilityView): boolean {
  return table.isActive && (table.availabilityStatus ?? 'IN_SERVICE') === 'IN_SERVICE';
}

export function tableAvailabilityLabel(table: TableAvailabilityView): string {
  if (!table.isActive) return 'Inactive';
  return isTableAvailableForGuests(table) ? 'In service' : 'Out of service';
}
