import type { ReactNode } from 'react'

function Svg({ children, size = 18 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  )
}

export const IconMenu = () => <Svg><path d="M4 6h16M4 12h16M4 18h16" /></Svg>
export const IconX = ({ size }: { size?: number }) => <Svg size={size}><path d="M6 6l12 12M18 6L6 18" /></Svg>
export const IconSearch = () => <Svg><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></Svg>
export const IconFile = () => <Svg size={16}><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v4h4" /></Svg>
export const IconFolder = () => <Svg size={16}><path d="M3 6.5h6l2 2.5h10v10.500H3z" /></Svg>
export const IconChevron = ({ open }: { open: boolean }) => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform .1s' }}>
    <path d="M9 6l6 6-6 6" />
  </svg>
)
export const IconPlus = () => <Svg><path d="M12 5v14M5 12h14" /></Svg>
export const IconMinus = () => <Svg><path d="M5 12h14" /></Svg>
export const IconFolderPlus = () => <Svg><path d="M3 6.5h6l2 2.5h10v10.500H3z" /><path d="M12 12v5M9.500 14.500h5" /></Svg>
export const IconMore = () => <Svg><circle cx="5" cy="12" r="1.2" fill="currentColor" /><circle cx="12" cy="12" r="1.2" fill="currentColor" /><circle cx="19" cy="12" r="1.2" fill="currentColor" /></Svg>
export const IconLink = () => <Svg size={16}><path d="M10 14a4 4 0 0 0 5.700 0l3-3a4 4 0 0 0-5.700-5.700l-1 1" /><path d="M14 10a4 4 0 0 0-5.700 0l-3 3a4 4 0 0 0 5.700 5.700l1-1" /></Svg>
export const IconUndo = () => <Svg size={16}><path d="M9 7L4 12l5 5" /><path d="M4 12h10a6 6 0 0 1 0 12h-1" transform="translate(0 -5)" /></Svg>
export const IconRedo = () => <Svg size={16}><path d="M15 7l5 5-5 5" /><path d="M20 12H10a6 6 0 0 0 0 12h1" transform="translate(0 -5)" /></Svg>
/** Arrows pointing outwards (make wide) or inwards (back to a column). */
export const IconWidth = ({ wide }: { wide: boolean }) => (
  <Svg>
    {wide ? <path d="M3 12h6M6 9l3 3-3 3M21 12h-6M18 9l-3 3 3 3" /> : <path d="M9 12H3M6 9l-3 3 3 3M15 12h6M18 9l3 3-3 3" />}
  </Svg>
)
