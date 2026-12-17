/** IndexedDB behind the `Table` interface. Covered by the browser tests
 *  only; everything with logic in it works on `Table`. */
import type { Table } from './store'

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error ?? new Error('indexeddb'))
  })
}

/** One database with a fixed set of object stores. */
export class Database {
  private db: Promise<IDBDatabase> | null = null

  constructor(
    readonly name: string,
    private version: number,
    private stores: string[],
    /** Called for an upgrade from an older version, before missing stores
     *  are created; the mirror uses it to start empty. */
    private upgrade?: (db: IDBDatabase, oldVersion: number) => void,
  ) {}

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(this.name, this.version)
      r.onupgradeneeded = (e) => {
        this.upgrade?.(r.result, e.oldVersion)
        for (const s of this.stores) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s)
      }
      r.onsuccess = () => {
        const db = r.result
        // Another tab runs a newer build and wants to upgrade: let it.
        db.onversionchange = () => {
          db.close()
          this.db = null
        }
        db.onclose = () => {
          this.db = null
        }
        resolve(db)
      }
      r.onerror = () => reject(r.error ?? new Error('indexeddb'))
      r.onblocked = () => reject(new Error('indexeddb blocked'))
    })
    this.db.catch(() => {
      this.db = null
    })
    return this.db
  }

  table<T>(store: string): Table<T> {
    const run = async <R>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<R>): Promise<R> => {
      const db = await this.open()
      return new Promise<R>((resolve, reject) => {
        // strict: "stored" must mean on disk before the UI says so.
        const tx = db.transaction(store, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined)
        let result: R
        const r = fn(tx.objectStore(store))
        r.onsuccess = () => {
          result = r.result
        }
        tx.oncomplete = () => resolve(result)
        tx.onerror = () => reject(tx.error ?? new Error('indexeddb'))
        tx.onabort = () => reject(tx.error ?? new Error('indexeddb aborted'))
      })
    }
    return {
      get: (key) => run('readonly', (s) => s.get(key) as IDBRequest<T | undefined>),
      all: () => run('readonly', (s) => s.getAll() as IDBRequest<T[]>),
      keys: () => run('readonly', (s) => s.getAllKeys() as IDBRequest<string[]>),
      put: (key, value) => run('readwrite', (s) => s.put(value, key)).then(() => undefined),
      delete: (key) => run('readwrite', (s) => s.delete(key)).then(() => undefined),
      clear: () => run('readwrite', (s) => s.clear()).then(() => undefined),
      update: async (key, fn) => {
        const db = await this.open()
        return new Promise<boolean>((resolve, reject) => {
          // One transaction for the read and the write: IndexedDB runs
          // readwrite transactions on a store one after another, across
          // tabs too.
          const tx = db.transaction(store, 'readwrite', { durability: 'strict' })
          const os = tx.objectStore(store)
          let wrote = false
          const r = os.get(key) as IDBRequest<T | undefined>
          r.onsuccess = () => {
            let next: T | null | undefined
            try {
              next = fn(r.result)
            } catch (e) {
              tx.abort()
              reject(e)
              return
            }
            if (next === undefined) return
            wrote = true
            if (next === null) os.delete(key)
            else os.put(next, key)
          }
          tx.oncomplete = () => resolve(wrote)
          tx.onerror = () => reject(tx.error ?? new Error('indexeddb'))
          tx.onabort = () => reject(tx.error ?? new Error('indexeddb aborted'))
        })
      },
    }
  }

  /** Removes the database from the device. */
  async destroy(): Promise<void> {
    const db = await this.db?.catch(() => null)
    db?.close()
    this.db = null
    await request(indexedDB.deleteDatabase(this.name)).catch(() => {})
  }
}
