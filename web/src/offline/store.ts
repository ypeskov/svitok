/** Storage for the offline copy. The logic is written against `Table`; the
 *  browser gets IndexedDB (idb.ts), the tests get memory. */

export interface Table<T> {
  get(key: string): Promise<T | undefined>
  all(): Promise<T[]>
  keys(): Promise<string[]>
  /** Resolves only when the value is durably stored. */
  put(key: string, value: T): Promise<void>
  delete(key: string): Promise<void>
  clear(): Promise<void>
  /** Looks at the value and changes it in one step that nothing else, in
   *  this tab or another, can get into. `fn` returns the new value, null
   *  to remove it, or undefined to leave it; the result says whether
   *  anything was written. */
  update(key: string, fn: (cur: T | undefined) => T | null | undefined): Promise<boolean>
}

export class MemoryTable<T> implements Table<T> {
  readonly map = new Map<string, T>()
  /** Set to make the next writes fail, like a full disk. */
  failWrites = false

  async get(key: string) {
    const v = this.map.get(key)
    return v === undefined ? undefined : structuredClone(v)
  }
  async all() {
    return [...this.map.values()].map((v) => structuredClone(v))
  }
  async keys() {
    return [...this.map.keys()]
  }
  async put(key: string, value: T) {
    if (this.failWrites) throw new Error('quota')
    this.map.set(key, structuredClone(value))
  }
  async delete(key: string) {
    if (this.failWrites) throw new Error('quota')
    this.map.delete(key)
  }
  async clear() {
    this.map.clear()
  }
  async update(key: string, fn: (cur: T | undefined) => T | null | undefined) {
    if (this.failWrites) throw new Error('quota')
    const cur = this.map.get(key)
    const next = fn(cur === undefined ? undefined : structuredClone(cur))
    if (next === undefined) return false
    if (next === null) this.map.delete(key)
    else this.map.set(key, structuredClone(next))
    return true
  }
}
