import type { APIKey } from '../types';
import { Badge } from './ui/badge';

// Keep in sync with requireAccountAction in the Go router. A qualified
// pattern, even “read:*”, cannot grant an account-wide operation.
export function KeyAccountAccess({ grant }: { grant: Pick<APIKey, 'environment' | 'scopes'> }) {
  if (grant.environment != null) return null;
  const read = grant.scopes.includes('read');
  const write = grant.scopes.includes('write');
  const remove = write || grant.scopes.includes('delete');
  if (!read && !remove) return null;
  const actions = [read && 'read', write && 'write', remove && 'delete'].filter(Boolean).join(', ');
  return <Badge variant="outline" className="text-warning whitespace-normal">
    Account access · applications ({actions}){read ? ' and activity' : ''}
  </Badge>;
}
