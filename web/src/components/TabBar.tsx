import { useEffect, useRef } from 'react'
import { baseName, isMarkdown, noteTitle } from '../lib/links'
import { useStore } from '../store'
import { closeTab, newTab, switchTab } from '../tabs'
import { IconPlus, IconX } from './Icons'

/** The open tabs, above the note: click to switch, × or the middle button
 *  to close, + for a new one (it stays in sight when the tabs scroll). */
export function TabBar() {
  const t = useStore((s) => s.t)
  const tabs = useStore((s) => s.tabs)
  const active = useStore((s) => s.activeTab)
  const bar = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // With more tabs than fit, keep the active one in sight.
    bar.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [active, tabs.length])

  return (
    <div
      ref={bar}
      role="tablist"
      aria-label={t.tabs}
      data-testid="tab-bar"
      className="box-content flex h-9 shrink-0 items-end gap-0.5 overflow-x-auto border-b border-line bg-panel px-1 pt-[env(safe-area-inset-top)] [scrollbar-width:none]"
    >
      {tabs.map((tab) => {
        const name = tab.path === '' ? t.appName : isMarkdown(tab.path) ? noteTitle(tab.path) : baseName(tab.path)
        const on = tab.id === active
        return (
          <div
            key={tab.id}
            data-testid="tab"
            data-active={on}
            className={
              '-mb-px flex h-8 max-w-52 min-w-24 flex-1 basis-0 items-center rounded-t-md border border-b-0 text-sm ' +
              (on ? 'border-line bg-bg' : 'border-transparent text-muted hover:bg-hover hover:text-fg')
            }
            onAuxClick={(e) => {
              if (e.button !== 1) return
              e.preventDefault()
              void closeTab(tab.id)
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={on}
              title={tab.path || t.appName}
              onClick={() => void switchTab(tab.id)}
              className="h-full min-w-0 flex-1 truncate pr-1 pl-2.5 text-left"
            >
              {name}
            </button>
            <button
              type="button"
              aria-label={t.closeTab + ': ' + name}
              title={t.closeTab}
              onClick={() => void closeTab(tab.id)}
              className="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg"
            >
              <IconX size={14} />
            </button>
          </div>
        )
      })}
      <button type="button" className="icon-btn sticky right-0 mb-0.5 h-7! min-w-7! shrink-0 bg-panel" data-testid="new-tab" aria-label={t.newTab} title={t.newTab} onClick={() => void newTab()}>
        <IconPlus />
      </button>
    </div>
  )
}
