// How a PDF is laid out on the page (components/PdfView.tsx). Sizes of a
// PDF page are in points, 72 to an inch; the page counts 96 CSS pixels to
// an inch.

const CSS_PER_POINT = 96 / 72
/** A page that fits the column is not blown up further than this. */
const MAX_FIT = 1.5
export const ZOOM_MIN = 0.5
export const ZOOM_MAX = 4
const ZOOM_STEP = 1.25
/** The largest canvas drawn, in pixels. iOS refuses one over 16.7 million. */
export const MAX_CANVAS_PIXELS = 12_000_000

/** CSS pixels per point at which a page `points` wide fills a column
 *  `available` CSS pixels wide, at zoom 1. */
export function fitScale(points: number, available: number): number {
  if (!(points > 0) || !(available > 0)) return CSS_PER_POINT
  return Math.min(available / points, CSS_PER_POINT * MAX_FIT)
}

/** The next zoom up (dir 1) or down (dir -1), within the limits. */
export function stepZoom(zoom: number, dir: 1 | -1): number {
  const next = dir > 0 ? zoom * ZOOM_STEP : zoom / ZOOM_STEP
  // Steps there and back end where they started, not a rounding error away.
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(next * 1000) / 1000))
}

/** Canvas pixels per CSS pixel for a page drawn `width` by `height` CSS
 *  pixels: the screen's density, less for a page that would make the
 *  canvas larger than `limit`. */
export function canvasDensity(width: number, height: number, density: number, limit = MAX_CANVAS_PIXELS): number {
  const d = density > 0 ? density : 1
  const pixels = width * height * d * d
  return pixels > limit ? d * Math.sqrt(limit / pixels) : d
}

/** The page (from 1) that is at `line`, a distance from the top of the
 *  scrolled content, given where each page's box ends. */
export function pageAt(bottoms: number[], line: number): number {
  let lo = 0
  let hi = bottoms.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (bottoms[mid]! > line) hi = mid
    else lo = mid + 1
  }
  return bottoms.length === 0 ? 0 : lo + 1
}
