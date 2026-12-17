/** One open note: loading, autosave, and what happens when the file changes
 *  on disk underneath the editor. No UI code here. */
import { ApiError, type ChangeEvent, type FileDTO, type Version } from './api'
import { merge3 } from './lib/merge'

export interface Snapshot {
  content: string
  hash: string
}

export type Conflict =
  | {
      kind: 'changed'
      theirs: Snapshot
      /** "Mine" with every non-overlapping change from disk already applied. */
      merged: string
      conflicts: number
    }
  | { kind: 'deleted' }

export interface DocState {
  path: string
  status: 'loading' | 'ready' | 'missing' | 'binary' | 'error'
  /** What the editor shows. */
  text: string
  /** The disk version `text` is based on. */
  base: Snapshot | null
  dirty: boolean
  saving: boolean
  conflict: Conflict | null
  /** Code of the last failed save (network, too_large, ...), cleared on success. */
  saveError: string | null
  /** Bumped whenever `text` is replaced by something other than typing. */
  externalRev: number
  /** The last such replacement was the user's own action (a checkbox
   *  click), so it belongs in the editor's undo history; a reload or merge
   *  from disk does not. */
  externalByUser: boolean
  /** Counters the UI turns into notices. */
  merges: number
  reloads: number
}

export interface DocApi {
  read(path: string): Promise<FileDTO>
  save(path: string, content: string, base: string, keepalive?: boolean): Promise<{ path: string; version: Version }>
  /** Text of this note that was typed earlier and never reached the
   *  server, with the version it was based on (offline mode). A base with
   *  an empty hash is a note the server does not have yet. */
  draft?(path: string): Promise<{ text: string; base: Snapshot } | null>
  /** Whether `content` is an earlier text of this note that this device
   *  sent to the server without getting an answer (offline mode). If the
   *  disk holds it, that save arrived and the editor's text continues it. */
  sentEarlier?(content: string): boolean
}

export interface DocTimings {
  autosaveMs: number // quiet time after the last keystroke
  maxWaitMs: number // a save happens at least this often while typing
  soonMs: number // delay before saving the result of a merge
  retryMs: number // delay before retrying a failed save
  unstableMs: number // delay before re-reading a file caught mid-write
}

export const defaultTimings: DocTimings = { autosaveMs: 1200, maxWaitMs: 8000, soonMs: 250, retryMs: 5000, unstableMs: 150 }

const snap = (f: FileDTO): Snapshot => ({ content: f.content, hash: f.version.hash })

export class DocController {
  private state: DocState
  private listeners = new Set<() => void>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private dirtySince = 0
  private pendingRemote = false
  private refreshing = false
  private refreshAgain = false
  private disposed = false
  private inflight: Promise<void> | null = null

  constructor(
    path: string,
    private api: DocApi,
    readonly readOnly = false,
    private timings: DocTimings = defaultTimings,
  ) {
    this.state = {
      path, status: 'loading', text: '', base: null, dirty: false, saving: false,
      conflict: null, saveError: null, externalRev: 0, externalByUser: false, merges: 0, reloads: 0,
    }
    void this.load()
  }

  getState = (): DocState => this.state
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private set(patch: Partial<DocState>) {
    if (this.disposed) return
    this.state = { ...this.state, ...patch }
    for (const fn of this.listeners) fn()
  }

  private sleep(ms: number) {
    return new Promise<void>((r) => setTimeout(r, ms))
  }

  /** Reads the file, waiting out a writer that is in the middle of it. */
  private async readSettled(): Promise<FileDTO> {
    let f = await this.api.read(this.state.path)
    for (let i = 0; i < 3 && f.unstable; i++) {
      await this.sleep(this.timings.unstableMs)
      f = await this.api.read(this.state.path)
    }
    return f
  }

  private async load() {
    if (this.api.draft) {
      // Unsent text from an earlier session: continue from it. It goes out
      // as an ordinary save against the version it was based on; if the
      // disk has moved on, the answer starts the usual merge.
      const d = await this.api.draft(this.state.path).catch(() => null)
      if (d) {
        this.dirtySince = Date.now()
        this.set({ status: 'ready', text: d.text, base: d.base, dirty: true, conflict: null, saveError: null, externalRev: this.state.externalRev + 1, externalByUser: false })
        this.schedule(this.timings.soonMs)
        return
      }
    }
    try {
      const f = await this.readSettled()
      this.set({ status: 'ready', text: f.content, base: snap(f), dirty: false, conflict: null, saveError: null, externalRev: this.state.externalRev + 1, externalByUser: false })
    } catch (e) {
      const status = e instanceof ApiError ? (e.status === 404 ? 'missing' : e.status === 415 ? 'binary' : 'error') : 'error'
      this.set({ status })
    }
  }

  /** The user changed the text. `external` marks a change made outside the
   *  editor component (a checkbox click in the preview), which the editor
   *  must pick up. */
  edit(text: string, external = false) {
    const s = this.state
    if (this.readOnly || s.status !== 'ready' || !s.base || s.conflict || text === s.text) return
    if (!s.dirty) this.dirtySince = Date.now()
    // A note the server does not have yet (empty base hash) is unsaved
    // whatever its text, also when it is empty.
    this.set({ text, dirty: text !== s.base.content || s.base.hash === '', externalRev: s.externalRev + (external ? 1 : 0), externalByUser: external })
    const waited = Date.now() - this.dirtySince
    this.schedule(Math.max(0, Math.min(this.timings.autosaveMs, this.timings.maxWaitMs - waited)))
  }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.save(), ms)
  }

  private canSave() {
    const s = this.state
    return !this.disposed && s.status === 'ready' && !!s.base && !s.conflict && s.dirty
  }

  /** Saves now if there is anything to save. Every save, automatic or not,
   *  goes through here and carries the version it is based on. */
  save(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.inflight) return this.inflight
    if (!this.canSave()) return Promise.resolve()
    this.inflight = this.doSave().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async doSave() {
    const sent = this.state.text
    const base = this.state.base!
    this.set({ saving: true })
    let retry = false
    try {
      const res = await this.api.save(this.state.path, sent, base.hash)
      this.set({ saving: false, saveError: null, base: { content: sent, hash: res.version.hash }, dirty: this.state.text !== sent })
      this.dirtySince = Date.now()
    } catch (e) {
      this.set({ saving: false })
      if (e instanceof ApiError && e.code === 'conflict') {
        if (e.deleted) this.gone()
        else if (e.current) this.integrate(snap(e.current))
        else this.pendingRemote = true
      } else {
        this.set({ saveError: e instanceof ApiError ? e.code : 'unknown' })
        retry = !(e instanceof ApiError) || e.status === 0 || e.status >= 500
      }
    }
    if (this.pendingRemote) {
      this.pendingRemote = false
      await this.refresh()
    }
    if (this.canSave()) {
      if (retry) this.schedule(this.timings.retryMs)
      else if (!this.state.saveError) this.schedule(this.timings.soonMs)
    }
  }

  /** Saves until nothing is left to save or something needs the user. */
  async flush() {
    for (let i = 0; i < 4 && this.canSave() && !this.state.saveError; i++) await this.save()
  }

  /** Last-chance save when the page is being closed. */
  flushOnExit() {
    const s = this.state
    if (!this.canSave() || s.saving) return
    void this.api.save(s.path, s.text, s.base!.hash, s.text.length < 30_000).catch(() => {})
  }

  /** The watcher reported a change in the vault. */
  onRemote(ev: ChangeEvent) {
    const s = this.state
    if (this.disposed || ev.path !== s.path) return
    if (s.status === 'missing') {
      if (ev.type !== 'deleted') void this.load()
      return
    }
    if (s.status !== 'ready' || !s.base) return
    if (ev.hash && ev.hash === s.base.hash && !s.conflict) return // our own save, or nothing new
    if (s.saving) this.pendingRemote = true
    else void this.refresh()
  }

  /** Re-reads the file and reconciles it with the editor. */
  async refresh() {
    if (this.disposed || this.state.status !== 'ready') return
    if (this.state.base?.hash === '') {
      // Not on the server yet, so there is nothing to re-read; creating it
      // is what finds out whether somebody else made a note of this name.
      if (!this.state.conflict) void this.save()
      return
    }
    if (this.refreshing) {
      this.refreshAgain = true
      return
    }
    this.refreshing = true
    try {
      const f = await this.readSettled()
      this.integrate(snap(f))
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) this.gone()
    } finally {
      this.refreshing = false
    }
    if (this.refreshAgain) {
      this.refreshAgain = false
      await this.refresh()
    }
  }

  private gone() {
    const s = this.state
    if (s.conflict?.kind === 'deleted') return
    if (s.dirty) this.set({ conflict: { kind: 'deleted' } })
    else this.set({ status: 'missing', conflict: null })
  }

  /** Reconciles the editor with a newer disk version. */
  private integrate(theirs: Snapshot) {
    const s = this.state
    if (!s.base || s.status !== 'ready') return
    if (s.saving) {
      this.pendingRemote = true
      return
    }
    if (theirs.hash === s.base.hash) {
      // The disk is (back) at our base: nothing to reconcile.
      if (s.conflict) {
        this.set({ conflict: null })
        this.schedule(this.timings.soonMs)
      }
      return
    }
    if (s.text === theirs.content) {
      this.set({ base: theirs, dirty: false, conflict: null })
      return
    }
    if (!s.dirty) {
      this.set({ text: theirs.content, base: theirs, conflict: null, externalRev: s.externalRev + 1, externalByUser: false, reloads: s.reloads + 1 })
      return
    }
    if (this.api.sentEarlier?.(theirs.content)) {
      // The disk holds what this editor itself sent before: not another
      // writer's change to merge with, but the version my text is based on.
      this.set({ base: theirs, conflict: null })
      if (this.canSave()) this.schedule(this.timings.soonMs)
      return
    }
    const m = merge3(s.text, s.base.content, theirs.content)
    if (m.clean) {
      this.set({
        text: m.text, base: theirs, dirty: m.text !== theirs.content, conflict: null,
        externalRev: s.externalRev + 1, externalByUser: false, merges: s.merges + 1,
      })
      if (this.canSave()) this.schedule(this.timings.soonMs)
    } else {
      this.set({ conflict: { kind: 'changed', theirs, merged: m.text, conflicts: m.conflicts } })
    }
  }

  /** The user's decision in the conflict view.
   *  - disk:   drop my text, show what is on disk
   *  - mine:   save my text over the disk version shown in the view
   *  - merged: save the text the user put together by hand
   *  "mine" and "merged" are ordinary saves against the version the user
   *  was shown; if the disk moves again, they conflict again. */
  async resolve(choice: 'disk' | 'mine' | 'merged', mergedText?: string) {
    const s = this.state
    const c = s.conflict
    if (!c) return
    if (c.kind === 'deleted') {
      if (choice === 'disk') {
        this.set({ status: 'missing', conflict: null, dirty: false })
        return
      }
      const text = choice === 'merged' && mergedText !== undefined ? mergedText : s.text
      this.set({ saving: true })
      try {
        const res = await this.api.save(s.path, text, '')
        this.set({ saving: false, conflict: null, saveError: null, text, base: { content: text, hash: res.version.hash }, dirty: false, externalRev: s.externalRev + 1, externalByUser: false })
      } catch (e) {
        this.set({ saving: false })
        if (e instanceof ApiError && (e.code === 'exists' || e.code === 'conflict')) {
          // Somebody re-created the note in the meantime: compare with that.
          try {
            const theirs = snap(await this.readSettled())
            this.set({ conflict: { kind: 'changed', theirs, merged: text, conflicts: 1 } })
          } catch {
            this.set({ saveError: 'unknown' })
          }
        } else {
          this.set({ saveError: e instanceof ApiError ? e.code : 'unknown' })
        }
      }
      return
    }
    if (choice === 'disk') {
      this.set({ text: c.theirs.content, base: c.theirs, dirty: false, conflict: null, externalRev: s.externalRev + 1, externalByUser: false })
      return
    }
    const text = choice === 'merged' && mergedText !== undefined ? mergedText : s.text
    this.set({ text, base: c.theirs, dirty: text !== c.theirs.content, conflict: null, externalRev: s.externalRev + 1, externalByUser: false })
    await this.save()
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer)
    this.disposed = true
    this.listeners.clear()
  }
}
