/** Whether a saved version of a note has reached the cloud (push on write). */

export type PushStateName = 'pending' | 'done' | 'deferred' | 'failed'

export interface PushState {
  path: string
  /** Content hash the state is about. */
  version: string
  state: PushStateName | ''
}

/**
 * What to show for the open note, or null for nothing. A state is only
 * shown for the exact version the editor holds: after another save, or a
 * change by another program, the old answer says nothing about the new text.
 */
export function pushIndicator(
  enabled: boolean,
  known: PushState | undefined,
  doc: { baseHash: string | null; dirty: boolean; saving: boolean; conflict: boolean },
): PushStateName | null {
  if (!enabled || !known || !known.state) return null
  if (doc.conflict || doc.dirty || doc.saving) return null
  if (doc.baseHash === null || known.version !== doc.baseHash) return null
  return known.state
}
