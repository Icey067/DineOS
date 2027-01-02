'use client';

import { useLocale } from '@/contexts/LocaleContext';

export function OpeningNotice({ restaurant }: {
  restaurant: { isOpen: boolean; hoursException?: string | null };
}) {
  const { t } = useLocale();
  const { isOpen, hoursException } = restaurant;
  if (isOpen && !hoursException) return null;
  return (
    <p role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
      {hoursException === 'closed'
        ? t('common.closedToday')
        : hoursException && t('common.specialHours', { hours: hoursException })}
      {!isOpen && hoursException !== 'closed' && <> {t('common.restaurantClosed')}</>}
    </p>
  );
}
