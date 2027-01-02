import { describe, expect, it } from 'vitest';
import { aggregateAdminOverviewMetrics } from '@/services/analytics/logic';

describe('aggregateAdminOverviewMetrics', () => {
  it('calculates dashboard totals from the minimal overview rows', () => {
    const metrics = aggregateAdminOverviewMetrics({
      orders: [
        { status: 'COMPLETED', paymentStatus: 'SUCCESS', totalAmountPaise: 40000 },
        { status: 'PREPARING', paymentStatus: 'PENDING', totalAmountPaise: 30000 },
        { status: 'CANCELLED', paymentStatus: 'PENDING', totalAmountPaise: 10000 },
      ],
      payments: [
        { status: 'SUCCESS', amountPaise: 40000, refundedAmountPaise: 0 },
        { status: 'PARTIALLY_REFUNDED', amountPaise: 30000, refundedAmountPaise: 5000 },
        { status: 'FAILED', amountPaise: 20000, refundedAmountPaise: 0 },
      ],
      lowStockCount: 2,
      feedbackRatings: [4, 5, 4],
    });

    expect(metrics).toEqual({
      todayRevenuePaise: 65000,
      todayOrders: 3,
      averageOrderValuePaise: 35000,
      pendingOrdersCount: 1,
      pendingPaymentsCount: 1,
      pendingPaymentsAmountPaise: 30000,
      lowStockCount: 2,
      averageRating: 4.3,
    });
  });

  it('returns zero totals and no rating when the day has no data', () => {
    expect(
      aggregateAdminOverviewMetrics({
        orders: [],
        payments: [],
        lowStockCount: 0,
        feedbackRatings: [],
      })
    ).toEqual({
      todayRevenuePaise: 0,
      todayOrders: 0,
      averageOrderValuePaise: 0,
      pendingOrdersCount: 0,
      pendingPaymentsCount: 0,
      pendingPaymentsAmountPaise: 0,
      lowStockCount: 0,
      averageRating: null,
    });
  });
});
