import type { DocController } from './doc'
import type { DraftSession } from './offline/drafts'

/** The note currently open in the editor, if any. */
let active: DocController | null = null
export const getActiveDoc = () => active
export function setActiveDoc(doc: DocController | null) {
  active = doc
}

/** What keeps the open note's unsent text on this device (offline mode). */
let session: DraftSession | null = null
export const getActiveSession = () => session
export function setActiveSession(s: DraftSession | null) {
  session = s
}
