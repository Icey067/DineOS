import { ChecklistManagerWorkspace } from '@/components/admin/ChecklistManagerWorkspace';
import { requirePortalPageAccess } from '@/lib/auth/session';

export default async function AdminChecklistsPage() {
  const actor = await requirePortalPageAccess(['OWNER', 'MANAGER'], '/admin/checklists');
  return <ChecklistManagerWorkspace key={actor.memberId} memberId={actor.memberId} />;
}
