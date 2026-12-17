import { describe, expect, it } from 'vitest'
import { pushIndicator, type PushState } from './push'

const clean = { baseHash: 'h1', dirty: false, saving: false, conflict: false }
const st = (state: PushState['state'], version = 'h1'): PushState => ({ path: 'a.md', version, state })

describe('pushIndicator', () => {
  it('shows the state of the version in the editor', () => {
    expect(pushIndicator(true, st('pending'), clean)).toBe('pending')
    expect(pushIndicator(true, st('done'), clean)).toBe('done')
    expect(pushIndicator(true, st('deferred'), clean)).toBe('deferred')
    expect(pushIndicator(true, st('failed'), clean)).toBe('failed')
  })
  it('shows nothing when the feature is off or nothing is known', () => {
    expect(pushIndicator(false, st('done'), clean)).toBeNull()
    expect(pushIndicator(true, undefined, clean)).toBeNull()
    expect(pushIndicator(true, st(''), clean)).toBeNull()
  })
  it('never claims "in the cloud" for a version other than the one shown', () => {
    expect(pushIndicator(true, st('done', 'h0'), clean)).toBeNull()
    expect(pushIndicator(true, st('done'), { ...clean, baseHash: null })).toBeNull()
  })
  it('shows nothing while there are unsaved changes, a save in flight or a conflict', () => {
    expect(pushIndicator(true, st('done'), { ...clean, dirty: true })).toBeNull()
    expect(pushIndicator(true, st('done'), { ...clean, saving: true })).toBeNull()
    expect(pushIndicator(true, st('done'), { ...clean, conflict: true })).toBeNull()
  })
})
