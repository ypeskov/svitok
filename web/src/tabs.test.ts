import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_TABS, neighbour, parseSaved, remap, restore, type TabSet } from './tabs'

const saved: TabSet = { tabs: [{ id: 1, path: 'a.md' }, { id: 2, path: 'b.md' }, { id: 4, path: 'dir/c.md' }], active: 2, next: 5 }
const at = (path: string, tab: number | null = null, appStart = false) => ({ path, tab, appStart })

describe('stored tabs', () => {
  it('come back as they were stored', () => {
    expect(parseSaved(JSON.stringify(saved))).toEqual(saved)
  })
  it('are dropped when the stored value is not a list of tabs', () => {
    for (const raw of [null, '', 'x', '{}', '{"tabs":[]}', '{"tabs":[{"id":"1","path":"a"}]}', '{"tabs":[{"id":1}]}']) expect(parseSaved(raw), String(raw)).toBeNull()
  })
  it('lose broken and repeated entries, and never reuse an id', () => {
    const r = parseSaved(JSON.stringify({ tabs: [{ id: 3, path: 'a.md' }, { id: 3, path: 'b.md' }, null, { id: 7, path: 'c.md' }], active: 9, next: 2 }))
    expect(r).toEqual({ tabs: [{ id: 3, path: 'a.md' }, { id: 7, path: 'c.md' }], active: 3, next: 8 })
  })
  it('are cut to the most a tab bar holds', () => {
    const many = Array.from({ length: MAX_TABS + 5 }, (_, i) => ({ id: i + 1, path: `n${i}.md` }))
    expect(parseSaved(JSON.stringify({ tabs: many, active: 1, next: 99 }))!.tabs).toHaveLength(MAX_TABS)
  })
})

describe('the tabs a page starts with', () => {
  it('are one tab on the address when nothing was stored', () => {
    expect(restore(null, at('x.md'))).toEqual({ set: { tabs: [{ id: 1, path: 'x.md' }], active: 1, next: 2 }, goTo: null })
  })
  it('after a reload: the tab of the history entry, showing the address', () => {
    const r = restore(saved, at('other.md', 1))
    expect(r.set.active).toBe(1)
    expect(r.set.tabs[0]).toEqual({ id: 1, path: 'other.md' })
    expect(r.set.tabs.slice(1)).toEqual(saved.tabs.slice(1))
    expect(r.goTo).toBeNull()
  })
  it('for an address a tab already shows: that tab', () => {
    expect(restore(saved, at('dir/c.md')).set).toEqual({ ...saved, active: 4 })
    expect(restore(saved, at('b.md')).set).toEqual(saved)
  })
  it('for any other address: a new tab, the stored ones untouched', () => {
    const r = restore(saved, at('new.md'))
    expect(r.set).toEqual({ tabs: [...saved.tabs, { id: 5, path: 'new.md' }], active: 5, next: 6 })
    // Also for the vault root typed into a browser, and for the mark of a tab closed since.
    expect(restore(saved, at('')).set.tabs).toHaveLength(4)
    expect(restore(saved, at('new.md', 3)).set.active).toBe(5)
  })
  it('for the installed app opened at its start page: the tab it was left on', () => {
    expect(restore(saved, at('', null, true))).toEqual({ set: saved, goTo: 'b.md' })
    const onRoot: TabSet = { tabs: [{ id: 1, path: '' }], active: 1, next: 2 }
    expect(restore(onRoot, at('', null, true))).toEqual({ set: onRoot, goTo: null })
  })
  it('with the tab bar full: the address replaces the active tab', () => {
    const tabs = Array.from({ length: MAX_TABS }, (_, i) => ({ id: i + 1, path: `n${i}.md` }))
    const r = restore({ tabs, active: 3, next: 99 }, at('new.md'))
    expect(r.set.tabs).toHaveLength(MAX_TABS)
    expect(r.set.tabs[2]).toEqual({ id: 3, path: 'new.md' })
    expect(r.set.active).toBe(3)
  })
})

describe('closing and moving', () => {
  it('closing shows the tab to the right, else the one to the left', () => {
    expect(neighbour(saved.tabs, 1)?.id).toBe(2)
    expect(neighbour(saved.tabs, 4)?.id).toBe(2)
    expect(neighbour([{ id: 1, path: '' }], 1)).toBeNull()
  })
  it('a rename moves the tabs; a delete closes all but the active one', () => {
    expect(remap(saved.tabs, 2, (p) => (p === 'dir/c.md' ? 'd/c.md' : undefined))).toEqual([saved.tabs[0], saved.tabs[1], { id: 4, path: 'd/c.md' }])
    expect(remap(saved.tabs, 2, (p) => (p === 'a.md' ? null : undefined))).toEqual(saved.tabs.slice(1))
    expect(remap(saved.tabs, 2, (p) => (p === 'b.md' ? null : undefined))).toEqual(saved.tabs)
  })
})

describe('tabs on a page', () => {
  type Mods = { tabs: typeof import('./tabs'); route: typeof import('./route'); store: typeof import('./store') }
  async function page(url: string, stored?: TabSet): Promise<Mods> {
    localStorage.clear()
    if (stored) localStorage.setItem('svitok.tabs', JSON.stringify(stored))
    history.replaceState(null, '', url)
    vi.resetModules()
    const m = { store: await import('./store'), route: await import('./route'), tabs: await import('./tabs') }
    m.tabs.initTabs()
    return m
  }
  const state = (m: Mods) => {
    const s = m.store.useStore.getState()
    return { paths: s.tabs.map((t) => t.path), active: s.tabs.findIndex((t) => t.id === s.activeTab) }
  }
  const back = () =>
    new Promise<void>((done) => {
      window.addEventListener('popstate', () => setTimeout(done), { once: true })
      history.back()
    })

  beforeEach(() => localStorage.clear())

  it('a plain navigation changes the active tab; a new tab opens beside it', async () => {
    const m = await page('/v/a.md')
    await m.route.navigate('b.md')
    expect(state(m)).toEqual({ paths: ['b.md'], active: 0 })
    await m.tabs.openTab('c.md')
    await m.tabs.newTab()
    expect(state(m)).toEqual({ paths: ['b.md', 'c.md', ''], active: 2 })
    expect(window.location.pathname).toBe('/')
    // A new tab is placed to the right of the one it was opened from.
    await m.tabs.switchTab(m.store.useStore.getState().tabs[0]!.id)
    await m.tabs.openTab('d.md')
    expect(state(m)).toEqual({ paths: ['b.md', 'd.md', 'c.md', ''], active: 1 })
    expect(window.location.pathname).toBe('/v/d.md')
  })

  it('switching shows the other tab and leaves both as they were', async () => {
    const m = await page('/v/a.md')
    await m.tabs.openTab('b.md')
    const [a, b] = m.store.useStore.getState().tabs
    await m.tabs.switchTab(a!.id)
    expect(state(m)).toEqual({ paths: ['a.md', 'b.md'], active: 0 })
    expect(window.location.pathname).toBe('/v/a.md')
    await m.route.navigate('a2.md')
    await m.tabs.switchTab(b!.id)
    expect(state(m)).toEqual({ paths: ['a2.md', 'b.md'], active: 1 })
  })

  it('the same note can be open in two tabs', async () => {
    const m = await page('/v/a.md')
    await m.tabs.openTab('a.md')
    expect(state(m)).toEqual({ paths: ['a.md', 'a.md'], active: 1 })
    await m.tabs.switchTab(m.store.useStore.getState().tabs[0]!.id)
    expect(state(m).active).toBe(0)
    await m.tabs.closeTab(m.store.useStore.getState().tabs[0]!.id)
    expect(state(m)).toEqual({ paths: ['a.md'], active: 0 })
  })

  it('a tab stays when the note in it cannot be left', async () => {
    const m = await page('/v/a.md')
    await m.tabs.openTab('b.md')
    const [a, b] = m.store.useStore.getState().tabs
    m.route.setLeaveGuard(async () => false)
    await m.tabs.switchTab(a!.id)
    await m.tabs.openTab('c.md')
    await m.tabs.closeTab(b!.id)
    expect(state(m)).toEqual({ paths: ['a.md', 'b.md'], active: 1 })
    expect(window.location.pathname).toBe('/v/b.md')
    // A tab that is not shown holds no note: it closes whatever the guard says.
    await m.tabs.closeTab(a!.id)
    expect(state(m)).toEqual({ paths: ['b.md'], active: 0 })
    m.route.setLeaveGuard(null) // this page stays loaded beside the next test's
  })

  it('closing the active tab shows its neighbour; the last tab goes to the root instead', async () => {
    const m = await page('/v/a.md')
    await m.tabs.openTab('b.md')
    await m.tabs.openTab('c.md')
    const [, b, c] = m.store.useStore.getState().tabs
    await m.tabs.switchTab(b!.id)
    await m.tabs.closeTab(b!.id)
    expect(state(m)).toEqual({ paths: ['a.md', 'c.md'], active: 1 })
    expect(window.location.pathname).toBe('/v/c.md')
    await m.tabs.closeTab(c!.id)
    expect(state(m)).toEqual({ paths: ['a.md'], active: 0 })
    await m.tabs.closeTab(m.store.useStore.getState().activeTab)
    expect(state(m)).toEqual({ paths: [''], active: 0 })
    expect(window.location.pathname).toBe('/')
  })

  it('Back returns to the tab the entry was made in', async () => {
    const m = await page('/v/a.md')
    await m.route.navigate('a2.md')
    await m.tabs.openTab('b.md')
    await back()
    expect(state(m)).toEqual({ paths: ['a2.md', 'b.md'], active: 0 })
    await back()
    expect(state(m)).toEqual({ paths: ['a.md', 'b.md'], active: 0 })
  })

  it('the tabs come back after a reload, and are gone after signing out', async () => {
    let m = await page('/v/a.md')
    await m.tabs.openTab('b.md')
    await m.tabs.openTab('c.md')
    await m.tabs.switchTab(m.store.useStore.getState().tabs[1]!.id)
    const stored = parseSaved(localStorage.getItem('svitok.tabs'))!
    const mark: unknown = history.state
    // A reload: new modules, the same storage, address and history entry.
    vi.resetModules()
    m = { store: await import('./store'), route: await import('./route'), tabs: await import('./tabs') }
    history.replaceState(mark, '', '/v/b.md')
    m.tabs.initTabs()
    expect(state(m)).toEqual({ paths: ['a.md', 'b.md', 'c.md'], active: 1 })
    expect(m.store.useStore.getState().tabs).toEqual(stored.tabs)

    m.store.useStore.getState().setAuth('out')
    m.tabs.forgetTabs()
    expect(localStorage.getItem('svitok.tabs')).toBeNull()
    expect(state(m)).toEqual({ paths: ['b.md'], active: 0 })
    // Nothing is stored while signed out.
    await m.route.navigate('z.md')
    expect(localStorage.getItem('svitok.tabs')).toBeNull()
  })

  it('each tab keeps the view it was put in; a new tab starts in the last one chosen', async () => {
    const m = await page('/v/a.md')
    const mode = () => m.store.modeOf(m.store.useStore.getState())
    m.store.useStore.getState().setMode('preview')
    await m.tabs.openTab('a.md')
    expect(mode()).toBe('preview')
    m.store.useStore.getState().setMode('edit')
    const [first, second] = m.store.useStore.getState().tabs
    await m.tabs.switchTab(first!.id)
    expect(mode()).toBe('preview')
    await m.tabs.switchTab(second!.id)
    expect(mode()).toBe('edit')
    await m.tabs.openTab('b.md')
    expect(mode()).toBe('edit')
    // A closed tab's view is forgotten.
    await m.tabs.closeTab(first!.id)
    expect(m.store.useStore.getState().tabModes.has(first!.id)).toBe(false)
  })

  it('renames and deletes reach the tabs that are not shown', async () => {
    const m = await page('/v/a.md')
    await m.tabs.openTab('dir/b.md')
    await m.tabs.openTab('c.md')
    m.tabs.remapTabs((p) => (p.startsWith('dir/') ? 'moved/' + p.slice(4) : undefined))
    expect(state(m).paths).toEqual(['a.md', 'moved/b.md', 'c.md'])
    m.tabs.remapTabs((p) => (p === 'a.md' || p === 'c.md' ? null : undefined))
    expect(state(m)).toEqual({ paths: ['moved/b.md', 'c.md'], active: 1 })
  })
})
