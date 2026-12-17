import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ChangeEvent } from './api'
import { useStore } from './store'

describe('the end of a session', () => {
  it('is still reported when several requests are refused at once', () => {
    const s = useStore.getState()
    s.setAuth('in')
    // A reload after the session ended on the server: every request of the
    // page gets 401, and each one reports it.
    useStore.getState().setUnauthorized()
    useStore.getState().setUnauthorized()
    useStore.getState().setUnauthorized()
    expect(useStore.getState().auth).toBe('out')
    expect(useStore.getState().sessionEnded).toBe(true)
  })
  it('is not reported after signing out on purpose', () => {
    useStore.getState().setAuth('in')
    useStore.getState().setAuth('out')
    useStore.getState().setUnauthorized()
    useStore.getState().setUnauthorized()
    expect(useStore.getState().sessionEnded).toBe(false)
  })
  it('is still reported after a reload of the page that was told first', async () => {
    useStore.getState().setAuth('in')
    // The open page hears that the session ended (the server's event, then
    // a 401) and shows the notice.
    useStore.getState().setUnauthorized()
    expect(useStore.getState().sessionEnded).toBe(true)
    // A reload: a new page with the same localStorage, and a 401 again.
    vi.resetModules()
    const reloaded = (await import('./store')).useStore
    expect(reloaded).not.toBe(useStore)
    reloaded.getState().setUnauthorized()
    expect(reloaded.getState().sessionEnded).toBe(true)
    // Signing in clears it for good.
    reloaded.getState().setAuth('in')
    reloaded.getState().setAuth('out')
    vi.resetModules()
    const again = (await import('./store')).useStore
    again.getState().setUnauthorized()
    expect(again.getState().sessionEnded).toBe(false)
  })
  it('is not reported on a first visit', async () => {
    localStorage.clear()
    vi.resetModules()
    const fresh = (await import('./store')).useStore
    fresh.getState().setUnauthorized()
    expect(fresh.getState().sessionEnded).toBe(false)
  })
})

describe('the version of an attachment', () => {
  const entry = (path: string, mtimeNs: number, size: number, dir = false) => ({ path, dir, mtimeNs, size })
  // The tests above start the module anew; these use one copy of it.
  let store: typeof import('./store')
  beforeAll(async () => {
    vi.resetModules()
    store = await import('./store')
  })
  const setEntries = (entries: ReturnType<typeof entry>[]) => store.useStore.getState().setEntries(entries)
  const versions = () => store.useStore.getState().rawVersions
  const fileChanged = (ev: ChangeEvent) => store.fileChanged(ev)

  it('is known for files that are not notes, and changes with the time or the length of the file', () => {
    setEntries([entry('img', 1, 0, true), entry('img/a.png', 1000, 10), entry('img/b.png', 1000, 10), entry('n.md', 1000, 10)])
    const first = versions()
    expect([...first.keys()]).toEqual(['img/a.png', 'img/b.png'])
    expect(first.get('img/a.png')).toBeTruthy()

    setEntries([entry('img', 1, 0, true), entry('img/a.png', 2000, 10), entry('img/b.png', 1000, 11), entry('n.md', 1000, 10)])
    expect(versions().get('img/a.png')).not.toBe(first.get('img/a.png'))
    expect(versions().get('img/b.png')).not.toBe(first.get('img/b.png'))
  })

  it('stays the same object while no attachment changed, whatever else did', () => {
    setEntries([entry('a.png', 1000, 10), entry('n.md', 1000, 10)])
    const first = versions()
    setEntries([entry('a.png', 1000, 10), entry('n.md', 5000, 99), entry('new.md', 1, 1)])
    expect(versions()).toBe(first)
  })

  it('changes when the server reports other content under the same time and length, once the listing is in', () => {
    const listing = [entry('a.png', 1000, 10), entry('b.png', 1000, 10), entry('big.bin', 1000, 10)]
    setEntries(listing)
    const first = versions()

    fileChanged({ type: 'changed', path: 'a.png', hash: 'aaaaaaaaaaaaaaaaaaaaaaaa' })
    expect(versions()).toBe(first) // one change, one new address: with the listing
    setEntries(listing)
    expect(versions().get('a.png')).not.toBe(first.get('a.png'))
    expect(versions().get('b.png')).toBe(first.get('b.png'))

    // The same content reported again is not a new version; other content is.
    const second = versions()
    fileChanged({ type: 'changed', path: 'a.png', hash: 'aaaaaaaaaaaaaaaaaaaaaaaa' })
    setEntries(listing)
    expect(versions()).toBe(second)
    fileChanged({ type: 'changed', path: 'a.png', hash: 'bbbbbbbbbbbbbbbbbbbbbbbb' })
    setEntries(listing)
    expect(versions().get('a.png')).not.toBe(second.get('a.png'))

    // A file too large to hash is reported without a hash, every time it changes.
    fileChanged({ type: 'changed', path: 'big.bin' })
    setEntries(listing)
    const third = versions().get('big.bin')
    expect(third).not.toBe(first.get('big.bin'))
    fileChanged({ type: 'changed', path: 'big.bin' })
    setEntries(listing)
    expect(versions().get('big.bin')).not.toBe(third)
  })

  it('changes for a file that was shown from the copy on the device, once the server is back and the listing is in', () => {
    const listing = [entry('copy.png', 1000, 10), entry('other.png', 1000, 10)]
    setEntries(listing)
    const first = versions()
    store.servedFromCopy('copy.png')
    setEntries(listing) // still no server: the copy is all there is
    expect(versions()).toBe(first)
    store.serverBack()
    expect(versions()).toBe(first)
    setEntries(listing)
    expect(versions().get('copy.png')).not.toBe(first.get('copy.png'))
    expect(versions().get('other.png')).toBe(first.get('other.png'))
    // Once: the next reconnect leaves it alone.
    const second = versions()
    store.serverBack()
    setEntries(listing)
    expect(versions()).toBe(second)
  })

  it('is part of the address the file is fetched from, and only when known', async () => {
    const { api } = await import('./api')
    expect(api.rawUrl('d/a b.png')).toBe('/api/raw?path=d%2Fa%20b.png')
    expect(api.rawUrl('d/a b.png', false, 'x.y')).toBe('/api/raw?path=d%2Fa%20b.png&v=x.y')
    expect(api.rawUrl('d/a b.png', true)).toBe('/api/raw?path=d%2Fa%20b.png&download=1')
  })
})
