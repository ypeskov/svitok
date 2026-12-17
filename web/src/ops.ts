/** File operations started from the UI: create, rename, move, delete. */
import { api, ApiError } from './api'
import { getActiveDoc, getActiveSession } from './active'
import * as offline from './offline/runtime'
import { refreshTree } from './events'
import { baseName, dirName, isMarkdown, planLinkRepair, rewriteLinks } from './lib/links'
import { currentRoutePath, navigate } from './route'
import { modeOf, useStore } from './store'
import { forgetFolds } from './folds'
import { forgetTabs, remapTabs } from './tabs'

const st = useStore.getState

export function errorText(e: unknown): string {
  const t = st().t
  if (!(e instanceof ApiError)) return t.errGeneric('unknown')
  switch (e.code) {
    case 'exists':
    case 'ambiguous':
      return t.errExists
    case 'protected':
      return t.errProtected
    case 'invalid_path':
    case 'bad_request':
      return t.errInvalid
    case 'conflict':
      return t.errConflict
    case 'not_found':
      return t.errNotFound
    case 'network':
      return t.offline
    case 'offline_folder':
      return t.offlineFolder
    default:
      return t.errGeneric(e.code)
  }
}

const join = (dir: string, name: string) => (dir ? dir + '/' + name : name)
const clean = (name: string) => name.normalize('NFC').trim().replace(/^\/+|\/+$/g, '')

async function ensureFolder(dir: string) {
  if (dir && !st().byPath.has(dir)) await api.mkdir(dir)
}

/** The version of a file the user is looking at, for a delete or rename. */
async function versionOf(path: string): Promise<string> {
  const doc = getActiveDoc()
  if (doc && doc.getState().path === path && doc.getState().status === 'ready') {
    await doc.flush()
    const s = doc.getState()
    if (s.dirty || s.conflict) throw new ApiError(409, 'conflict', 'unsaved changes')
    return s.base!.hash
  }
  return (await api.meta(path)).version.hash
}

/** True, with a notice, when the action cannot be done because the server
 *  is out of reach: renames and folder changes are not queued. */
function needsServer(): boolean {
  if (!offline.active() || st().online) return false
  st().toast(st().t.offlineOnly, 'error')
  return true
}

export async function createNote(path: string): Promise<void> {
  let res: { path: string }
  try {
    if (offline.active() && !st().online) throw new ApiError(0, 'network', 'offline')
    await ensureFolder(dirName(path))
    res = await api.save(path, '', '')
  } catch (e) {
    if (!offline.active() || !offline.unreachable(e)) throw e
    // No server: the note starts on this device and is created there later.
    await offline.createLocal(path)
    res = { path }
  }
  await refreshTree()
  if (modeOf(st()) === 'preview') st().setMode('edit')
  await navigate(res.path)
}

export function promptNewNote(dir: string) {
  const t = st().t
  st().openDialog({
    kind: 'prompt', title: t.newNote, label: t.noteName, hint: t.inFolder(dir), initial: '', confirm: t.create,
    submit: async (value) => {
      let name = clean(value)
      if (!name) return t.errInvalid
      if (!isMarkdown(name)) name += '.md'
      try {
        await createNote(join(dir, name))
        return null
      } catch (e) {
        return errorText(e)
      }
    },
  })
}

export function promptNewFolder(dir: string) {
  if (needsServer()) return
  const t = st().t
  st().openDialog({
    kind: 'prompt', title: t.newFolder, label: t.folderName, hint: t.inFolder(dir), initial: '', confirm: t.create,
    submit: async (value) => {
      const name = clean(value)
      if (!name) return t.errInvalid
      try {
        await api.mkdir(join(dir, name))
        await refreshTree()
        st().toggleExpanded(join(dir, name), true)
        st().expandTo(join(dir, name))
        return null
      } catch (e) {
        return errorText(e)
      }
    },
  })
}

const under = (dir: string, path: string) => path === dir || path.startsWith(dir + '/')

/** Rewrites the links in other notes that a move would otherwise break,
 *  the way Obsidian does. `notes` and `before` describe the vault before the
 *  move. Each note is saved through the normal path, against the version
 *  just read; one that changes in between is skipped and reported. */
async function repairLinks(notes: { path: string; targets: string[] }[], before: ReturnType<typeof st>['links'], moved: Map<string, string>) {
  const plan = planLinkRepair(notes, before, st().links, moved)
  let links = 0
  let files = 0
  let failed = 0
  for (const [path, fixes] of plan) {
    try {
      const active = getActiveDoc()
      if (active?.getState().path === path) await active.flush()
      const file = await api.read(path)
      const out = rewriteLinks(file.content, (target) => fixes.get(target) ?? null)
      if (out.count === 0) continue
      await api.save(path, out.text, file.version.hash)
      links += out.count
      files++
    } catch {
      failed++
    }
  }
  const t = st().t
  if (links > 0) st().toast(t.linksUpdated(links, files))
  if (failed > 0) st().toast(t.linksFailed(failed), 'error')
}

export function promptRename(path: string) {
  if (needsServer()) return
  const t = st().t
  const isDir = st().byPath.get(path)?.dir === true
  st().openDialog({
    kind: 'prompt', title: t.rename, label: t.newPath, initial: path, confirm: t.ok,
    submit: async (value) => {
      const to = clean(value)
      if (!to) return t.errInvalid
      if (to === path) return null
      try {
        const active = getActiveDoc()
        const openPath = active?.getState().path
        if (isDir && active && openPath && under(path, openPath)) {
          await active.flush()
          if (active.getState().dirty || active.getState().conflict) return t.errConflict
        }
        const base = isDir ? '' : await versionOf(path)
        // What the vault looks like now, to repair links afterwards.
        const before = st().links
        const files = (st().entries ?? []).filter((e) => !e.dir).map((e) => e.path)
        const notes = await api.links().catch(() => [])
        await ensureFolder(dirName(to))
        const res = await api.rename(path, to, base)
        const moved = new Map<string, string>()
        if (isDir) for (const f of files) if (under(path, f)) moved.set(f, res.path + f.slice(path.length))
        if (!isDir) moved.set(path, res.path)
        await refreshTree()
        if (isDir) st().toggleExpanded(res.path, st().expanded.has(path))
        // Tabs on what was moved keep showing it, under its new name.
        remapTabs((p) => moved.get(p) ?? (isDir && under(path, p) ? res.path + p.slice(path.length) : undefined))
        if (openPath && moved.has(openPath)) await navigate(moved.get(openPath)!, { force: true, replace: true })
        else if (isDir && under(path, currentRoutePath())) await navigate(res.path + currentRoutePath().slice(path.length), { force: true, replace: true })
        await repairLinks(notes, before, moved)
        return null
      } catch (e) {
        return errorText(e)
      }
    },
  })
}

export function promptDelete(path: string) {
  const t = st().t
  if (st().byPath.get(path)?.dir) {
    if (needsServer()) return
    // The count shown here is sent along: if the folder holds anything else
    // by the time the request arrives, nothing is deleted.
    const inside = (st().entries ?? []).filter((e) => e.path.startsWith(path + '/'))
    const files = inside.filter((e) => !e.dir).length
    st().openDialog({
      kind: 'confirm', title: t.deleteFolderConfirm(baseName(path), files), confirm: t.delete, danger: true,
      submit: async () => {
        try {
          const active = getActiveDoc()
          if (active && under(path, active.getState().path)) {
            await active.flush()
            if (active.getState().dirty || active.getState().conflict) return t.errConflict
          }
          await api.removeFolder(path, inside.length)
          await refreshTree()
          remapTabs((p) => (under(path, p) ? null : undefined))
          if (under(path, currentRoutePath())) await navigate(dirName(path), { force: true, replace: true })
          return null
        } catch (e) {
          return errorText(e)
        }
      },
    })
    return
  }
  st().openDialog({
    kind: 'confirm', title: t.deleteConfirm(baseName(path)), confirm: t.delete, danger: true,
    submit: async () => {
      try {
        const doc = getActiveDoc()
        const wasOpen = doc?.getState().path === path
        try {
          if (offline.active() && !st().online) throw new ApiError(0, 'network', 'offline')
          const base = await versionOf(path)
          await api.remove(path, base)
        } catch (e) {
          if (!offline.active() || !offline.unreachable(e)) throw e
          // No server: remember the delete. It names the version the user
          // was looking at, and the server refuses it if the note has
          // changed by the time it gets there.
          if (wasOpen) getActiveSession()?.abandon()
          await offline.deleteLocal(path, wasOpen ? (doc?.getState().base?.hash ?? null) : null)
        }
        await refreshTree()
        remapTabs((p) => (p === path ? null : undefined))
        if (wasOpen) await navigate(dirName(path), { force: true, replace: true })
        return null
      } catch (e) {
        return errorText(e)
      }
    },
  })
}

/** A click on a link to a note that does not exist yet. */
export function promptCreateFromLink(target: string, source: string) {
  const t = st().t
  let name = clean(target)
  if (!name) return
  if (!isMarkdown(name)) name += '.md'
  const path = name.includes('/') ? name : join(dirName(source), name)
  st().openDialog({
    kind: 'confirm', title: t.createConfirm(path), confirm: t.create,
    submit: async () => {
      try {
        await createNote(path)
        return null
      } catch (e) {
        return errorText(e)
      }
    },
  })
}

/** Signs out, here or everywhere. Changes that were never sent exist only
 *  on this device and go with the sign-out, so the user is asked first. */
export async function signOut(everywhere: boolean) {
  const t = st().t
  const unsent = await offline.pendingCount()
  const go = async () => {
    try {
      await (everywhere ? api.logoutAll() : api.logout())
    } catch (e) {
      // The server was not told; tell it at the next start with a connection.
      if (offline.active() && offline.unreachable(e)) offline.rememberLogout()
    }
    if (offline.active()) {
      await offline.wipeAll()
      offline.announceSignOut()
    } else await offline.forgetLeftovers()
    st().setAuth('out')
    forgetTabs()
    forgetFolds()
    return null
  }
  if (!everywhere && unsent === 0) {
    await go()
    return
  }
  const title = (unsent > 0 ? t.signOutUnsent(unsent) + ' ' : '') + (everywhere ? t.logoutAllConfirm : '')
  st().openDialog({ kind: 'confirm', title: title.trim(), confirm: everywhere ? t.logoutAll : t.logout, danger: true, submit: go })
}

/** The "Available offline" switch. */
export async function setOffline(on: boolean) {
  const t = st().t
  if (on) {
    try {
      await offline.enable()
    } catch {
      st().toast(t.offlineEnableFailed, 'error')
    }
    return
  }
  const unsent = await offline.pendingCount()
  if (unsent === 0) {
    await offline.disable()
    return
  }
  st().openDialog({
    kind: 'confirm', title: t.offlineOffUnsent(unsent), confirm: t.offlineOff, danger: true,
    submit: async () => {
      await offline.disable()
      return null
    },
  })
}

/** Drops a change that was made on this device and not sent. */
export function promptDiscard(path: string) {
  const t = st().t
  st().openDialog({
    kind: 'confirm', title: t.discardConfirm(baseName(path)), confirm: t.discard, danger: true,
    submit: async () => {
      if (getActiveDoc()?.getState().path === path) {
        getActiveSession()?.abandon()
        await navigate(dirName(path), { force: true, replace: true })
      }
      await offline.discard(path)
      await refreshTree()
      return null
    },
  })
}
