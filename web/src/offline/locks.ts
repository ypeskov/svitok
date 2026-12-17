/** Named locks shared by every tab of this origin (Web Locks API). They
 *  decide which tab keeps the offline copy current and which tab owns the
 *  unsent text of a note. */

export interface Locks {
  /** Takes the lock if nobody holds it. Returns the function that releases
   *  it, or null. */
  tryAcquire(name: string): Promise<(() => void) | null>
  /** Waits for the lock for as long as it takes. */
  acquire(name: string): Promise<() => void>
  /** Waits for the lock for at most `ms`; null if it is still held then. */
  acquireWithin(name: string, ms: number): Promise<(() => void) | null>
}

export const docLock = (path: string) => 'svitok-doc:' + path
export const LEADER_LOCK = 'svitok-leader'

export class WebLocks implements Locks {
  private request(name: string, ifAvailable: boolean): Promise<(() => void) | null> {
    return new Promise((resolve, reject) => {
      navigator.locks
        .request(name, { ifAvailable }, (lock) => {
          if (!lock) {
            resolve(null)
            return
          }
          return new Promise<void>((release) => resolve(release))
        })
        .catch(reject)
    })
  }
  tryAcquire(name: string) {
    return this.request(name, true)
  }
  async acquire(name: string) {
    return (await this.request(name, false))!
  }
  acquireWithin(name: string, ms: number): Promise<(() => void) | null> {
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), ms)
    return new Promise((resolve) => {
      navigator.locks
        .request(name, { signal: abort.signal }, () => {
          clearTimeout(timer)
          return new Promise<void>((release) => resolve(release))
        })
        .catch(() => resolve(null)) // gave up waiting
    })
  }
}

/** For tests: one instance plays every tab. */
export class MemoryLocks implements Locks {
  private held = new Set<string>()
  private waiting = new Map<string, (() => void)[]>()

  private take(name: string): () => void {
    this.held.add(name)
    let released = false
    return () => {
      if (released) return
      released = true
      this.held.delete(name)
      this.waiting.get(name)?.shift()?.()
    }
  }
  async tryAcquire(name: string) {
    return this.held.has(name) ? null : this.take(name)
  }
  acquire(name: string): Promise<() => void> {
    if (!this.held.has(name)) return Promise.resolve(this.take(name))
    return new Promise((resolve) => {
      const q = this.waiting.get(name) ?? []
      q.push(() => resolve(this.take(name)))
      this.waiting.set(name, q)
    })
  }
  acquireWithin(name: string, ms: number): Promise<(() => void) | null> {
    if (!this.held.has(name)) return Promise.resolve(this.take(name))
    return new Promise((resolve) => {
      const q = this.waiting.get(name) ?? []
      let done = false
      const grant = () => {
        if (done) {
          // Gave up meanwhile: pass the turn on.
          this.waiting.get(name)?.shift()?.()
          return
        }
        done = true
        clearTimeout(timer)
        resolve(this.take(name))
      }
      const timer = setTimeout(() => {
        if (done) return
        done = true
        const i = q.indexOf(grant)
        if (i >= 0) q.splice(i, 1)
        resolve(null)
      }, ms)
      q.push(grant)
      this.waiting.set(name, q)
    })
  }
  isHeld(name: string) {
    return this.held.has(name)
  }
}
