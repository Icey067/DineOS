import { HandoverBoard } from '@/components/staff/HandoverBoard';
import { requirePortalPageAccess } from '@/lib/auth/session';

export default async function HandoversPage() {
  const actor = await requirePortalPageAccess(['OWNER', 'MANAGER', 'WAITER', 'KITCHEN'], '/staff/handovers');
  return (
    <HandoverBoard
      key={actor.memberId}
      restaurantId={actor.restaurantId}
      memberId={actor.memberId}
      canReview={false}
    />
  );
}
