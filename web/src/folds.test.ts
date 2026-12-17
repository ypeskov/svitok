import { beforeEach, describe, expect, it } from 'vitest'
import { forgetFolds, openFolds, setFold } from './folds'
import { useStore } from './store'

beforeEach(() => {
  localStorage.clear()
  useStore.getState().setAuth('in')
})

describe('expanded groups of checked tasks', () => {
  it('are remembered per note; a folded group is not stored', () => {
    expect(openFolds('a.md').size).toBe(0)
    setFold('a.md', 'k1', true)
    setFold('a.md', 'k2', true)
    setFold('b.md', 'k1', true)
    expect([...openFolds('a.md')]).toEqual(['k1', 'k2'])
    expect([...openFolds('b.md')]).toEqual(['k1'])
    setFold('a.md', 'k1', false)
    expect([...openFolds('a.md')]).toEqual(['k2'])
    setFold('a.md', 'k2', false)
    setFold('b.md', 'k1', false)
    expect(localStorage.getItem('svitok.taskFolds')).toBeNull()
  })

  it('go on sign-out, and nothing is stored while signed out', () => {
    setFold('a.md', 'k', true)
    useStore.getState().setAuth('out')
    forgetFolds()
    expect(localStorage.getItem('svitok.taskFolds')).toBeNull()
    setFold('a.md', 'k', true)
    expect(localStorage.getItem('svitok.taskFolds')).toBeNull()
  })

  it('survive damaged storage and keep a bounded number of notes', () => {
    localStorage.setItem('svitok.taskFolds', '{"a.md":"x","b.md":[1,"k"],')
    expect(openFolds('a.md').size).toBe(0)
    localStorage.setItem('svitok.taskFolds', '{"a.md":"x","b.md":[1,"k"]}')
    expect([...openFolds('b.md')]).toEqual(['k'])
    for (let i = 0; i < 205; i++) setFold(`n${i}.md`, 'k', true)
    expect(openFolds('b.md').size).toBe(0)
    expect(openFolds('n3.md').size).toBe(0)
    expect(openFolds('n204.md').size).toBe(1)
    expect(Object.keys(JSON.parse(localStorage.getItem('svitok.taskFolds')!) as object).length).toBe(200)
  })
})
