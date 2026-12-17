/** Which groups of checked tasks are expanded in the reading view (see
 *  lib/taskFold.ts), per note. Kept on this device (localStorage), like the
 *  tabs, and dropped on sign-out. Only expanded groups are stored: a group
 *  that is not listed is folded. */

import { useStore } from './store'

const KEY = 'svitok.taskFolds'
/** Notes remembered; the ones changed longest ago are dropped first. */
const MAX_NOTES = 200

type Saved = Record<string, string[]>

function load(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Saved = {}
    for (const [path, keys] of Object.entries(v)) {
      if (Array.isArray(keys)) out[path] = keys.filter((k): k is string => typeof k === 'string')
    }
    return out
  } catch {
    return {}
  }
}

/** The expanded groups of a note. */
export function openFolds(path: string): Set<string> {
  return new Set(load()[path] ?? [])
}

/** Expands or folds one group of a note. */
export function setFold(path: string, key: string, open: boolean) {
  if (useStore.getState().auth === 'out') return // signed out: nothing of the vault is kept
  const all = load()
  const keys = new Set(all[path] ?? [])
  if (open) keys.add(key)
  else keys.delete(key)
  // Re-inserted, so that the order of the entries is the order of use.
  delete all[path]
  if (keys.size > 0) all[path] = [...keys]
  const paths = Object.keys(all)
  for (const p of paths.slice(0, Math.max(0, paths.length - MAX_NOTES))) delete all[p]
  try {
    if (Object.keys(all).length === 0) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, JSON.stringify(all))
  } catch {
    /* storage unavailable */
  }
}

/** Signed out, or the session ended: the state goes with the tabs. */
export function forgetFolds() {
  try {
    localStorage.removeItem(KEY)
  } catch {
    /* storage unavailable */
  }
}
