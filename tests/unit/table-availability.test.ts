import { describe, expect, it } from 'vitest';
import { setTableAvailabilitySchema } from '@/lib/validations/schemas';
import { isTableAvailableForGuests, tableAvailabilityLabel } from '@/services/tables/logic';
import { estimateWaitRange } from '@/services/reservations/waitlist-logic';

describe('table availability', () => {
  it('requires a reason to take a table out of service', () => {
    expect(setTableAvailabilitySchema.safeParse({ status: 'OUT_OF_SERVICE' }).success).toBe(false);
    expect(
      setTableAvailabilitySchema.safeParse({ status: 'OUT_OF_SERVICE', reason: '  ' }).success
    ).toBe(false);
    expect(
      setTableAvailabilitySchema.safeParse({ status: 'OUT_OF_SERVICE', reason: 'Cleaning' })
        .success
    ).toBe(true);
    expect(setTableAvailabilitySchema.safeParse({ status: 'IN_SERVICE' }).success).toBe(true);
  });

  it('treats only active in service tables as available for guests', () => {
    expect(isTableAvailableForGuests({ isActive: true, availabilityStatus: 'IN_SERVICE' })).toBe(
      true
    );
    expect(
      isTableAvailableForGuests({ isActive: true, availabilityStatus: 'OUT_OF_SERVICE' })
    ).toBe(false);
    expect(isTableAvailableForGuests({ isActive: false, availabilityStatus: 'IN_SERVICE' })).toBe(
      false
    );
    expect(tableAvailabilityLabel({ isActive: true, availabilityStatus: 'OUT_OF_SERVICE' })).toBe(
      'Out of service'
    );
  });

  it('excludes out of service tables from waitlist seating guidance', () => {
    const estimate = estimateWaitRange({
      position: 1,
      partySize: 2,
      tables: [{ id: 't1', capacity: 4, isActive: true, availabilityStatus: 'OUT_OF_SERVICE' }],
      occupiedTableIds: new Set(),
      historicalSessions: [],
    });
    expect(estimate.status).toBe('NO_COMPATIBLE_TABLE');
  });
});
