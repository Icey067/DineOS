import { StaffChecklistBoard } from '@/components/staff/StaffChecklistBoard';
import { requirePortalPageAccess } from '@/lib/auth/session';

export default async function StaffChecklistsPage() {
  const actor = await requirePortalPageAccess(
    ['OWNER', 'MANAGER', 'WAITER', 'KITCHEN'],
    '/staff/checklists'
  );
  return <StaffChecklistBoard key={actor.memberId} memberId={actor.memberId} />;
}
