import { RequestError } from '../shared/network';

export function staleRevision(error: unknown): boolean {
  return error instanceof RequestError && error.status === 409 && error.code === 'stale_revision';
}

/** Localized detail strings and HTTP status alone do not identify a revision conflict. */
export function meError(error: unknown): string {
  if (error instanceof RequestError) {
    if (error.status === 404) {return 'This entry or version was removed. Close it to see the updated list.';}
    if (error.status === 409) {
      if (error.code === 'duplicate_entry') {return 'This entry is already in Me.';}
      if (error.code === 'restore_scope_conflict') {
        return 'This version applies in a different area or has different permissions. It can’t be restored here.';
      }
      if (staleRevision(error)) {return 'Me settings changed. Review the updated settings and try again.';}
    }
    if (error.code === 'recovery_required') {return 'Me needs recovery. Your chats still work without personalization.';}
    if (error.code === 'erase_pending') {return 'Me is still being erased. Try again when erasure finishes.';}
    if (error.status === 422) {return 'Check the text, length and area of the entry.';}
  }
  return 'Couldn’t save this change. Check Me and try again.';
}
