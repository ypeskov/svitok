import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { getDocument, GlobalWorkerOptions, type PDFDocumentLoadingTask, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs'
import workerSrc from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import { canvasDensity, fitScale, pageAt, stepZoom, ZOOM_MAX, ZOOM_MIN } from '../lib/pdfLayout'
import { useStore } from '../store'
import { IconMinus, IconPlus } from './Icons'

// A PDF drawn by pdf.js, page by page, onto canvases. The file is one more
// answer of GET /api/raw, fetched by the page: nothing of it is handed to
// the browser's own viewer, which a phone does not have inside a page and
// which the sandbox policy of that answer would stop.
//
// The "legacy" build is the one for browsers a few years old. This module
// is loaded only when a PDF is opened (NoteView's FileView).

GlobalWorkerOptions.workerSrc = workerSrc

/** Where pdf.js finds its picture decoders (tools/pdf-plugin.mjs). */
const DECODERS = '/pdfjs/'
/** Space kept around the pages, in CSS pixels. */
const PAD = 16

interface Shown {
  task: PDFDocumentLoadingTask
  doc: PDFDocumentProxy
  /** The first page in points: the size of a page nobody has looked at yet. */
  first: { w: number; h: number }
}

/** The nearest element above `el` that scrolls its content. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if (o === 'auto' || o === 'scroll') return p
  }
  return null
}

/** `src` is the address of the file's bytes; a new one means a new version
 *  of the same file (FileView mounts this anew for another file). */
export default function PdfView({ src, onFail }: { src: string; onFail: (failed: boolean) => void }) {
  const t = useStore((s) => s.t)
  const [shown, setShown] = useState<Shown | null>(null)
  const [zoom, setZoom] = useState(1)
  const [avail, setAvail] = useState(0)
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const [current, setCurrent] = useState(1)
  const box = useRef<HTMLDivElement>(null)
  const pages = useRef<HTMLDivElement>(null)

  // The document. The one on screen stays there until the next one can be
  // drawn, so a file that is replaced does not blink.
  useEffect(() => {
    let gone = false
    let adopted = false
    let task: PDFDocumentLoadingTask | null = null
    void (async () => {
      try {
        const res = await fetch(src, { credentials: 'same-origin' })
        if (!res.ok) throw new Error('HTTP ' + res.status)
        const data = new Uint8Array(await res.arrayBuffer())
        if (gone) return
        // No WebAssembly: the Content-Security-Policy does not allow it,
        // and pdf.js has plain JavaScript for the same work.
        task = getDocument({ data, useWasm: false, wasmUrl: DECODERS })
        const doc = await task.promise
        const size = (await doc.getPage(1)).getViewport({ scale: 1 })
        if (gone) return
        adopted = true
        setShown({ task, doc, first: { w: size.width, h: size.height } })
        onFail(false)
      } catch {
        if (gone) return
        setShown(null)
        onFail(true)
      } finally {
        if (!adopted) void task?.destroy()
      }
    })()
    return () => {
      gone = true
      if (!adopted) void task?.destroy()
    }
  }, [src, onFail])
  // Ends the worker of a document that left the screen.
  useEffect(() => {
    if (!shown) return
    return () => void shown.task.destroy()
  }, [shown])

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    setRoot(scrollerOf(el))
    const measure = () => setAvail(Math.max(0, el.clientWidth - 2 * PAD))
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const scale = shown ? fitScale(shown.first.w, avail) * zoom : 0

  // A change of size keeps the place: the same share of the document is
  // above the top edge afterwards.
  const share = useRef(0)
  useLayoutEffect(() => {
    if (root && root.scrollHeight > 0) root.scrollTop = share.current * root.scrollHeight
  }, [root, scale])

  useEffect(() => {
    if (!root) return
    let frame = 0
    const look = () => {
      frame = 0
      share.current = root.scrollHeight > 0 ? root.scrollTop / root.scrollHeight : 0
      const list = pages.current
      if (!list) return
      // The page under a line a third of the way down the window.
      const line = root.getBoundingClientRect().top + root.clientHeight / 3
      const top = list.getBoundingClientRect().top
      const bottoms = [...list.children].map((c) => (c as HTMLElement).offsetTop + (c as HTMLElement).offsetHeight)
      setCurrent(pageAt(bottoms, line - top + list.offsetTop))
    }
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(look)
    }
    root.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      root.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [root])

  const total = shown?.doc.numPages ?? 0
  return (
    <div ref={box} className="pdf-view">
      {shown && avail > 0 && (
        <>
          <div className="pdf-bar" role="toolbar" aria-label={t.pdfPages}>
            <button type="button" className="icon-btn" aria-label={t.zoomOut} title={t.zoomOut} disabled={zoom <= ZOOM_MIN} onClick={() => setZoom((z) => stepZoom(z, -1))}>
              <IconMinus />
            </button>
            <span className="pdf-count" data-testid="pdf-page">
              {t.pdfPage(Math.min(current, total), total)}
            </span>
            <button type="button" className="icon-btn" aria-label={t.zoomIn} title={t.zoomIn} disabled={zoom >= ZOOM_MAX} onClick={() => setZoom((z) => stepZoom(z, 1))}>
              <IconPlus />
            </button>
          </div>
          <div ref={pages} className="pdf-pages" style={{ padding: PAD }}>
            {Array.from({ length: total }, (_, i) => (
              <PdfPage key={i} doc={shown.doc} n={i + 1} scale={scale} first={shown.first} root={root} />
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/** One page: a box of the page's size, and its picture while the box is on
 *  screen or near it. A document of a thousand pages is a thousand boxes
 *  and a few canvases. */
function PdfPage({ doc, n, scale, first, root }: { doc: PDFDocumentProxy; n: number; scale: number; first: { w: number; h: number }; root: HTMLElement | null }) {
  const box = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(false)
  const [size, setSize] = useState(first)

  useEffect(() => {
    const el = box.current
    if (!el) return
    // One window's height above and below counts as near.
    const io = new IntersectionObserver((seen) => setNear(seen[seen.length - 1]!.isIntersecting), { root, rootMargin: '100% 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [root])

  const blank = () => {
    const el = box.current
    if (!el) return
    for (const c of el.querySelectorAll('canvas')) c.width = c.height = 0 // gives the memory back at once
    el.replaceChildren()
  }
  useEffect(() => {
    if (!near) blank()
  }, [near])
  useEffect(() => blank, [])

  // Draws on a canvas of its own and then puts it in place of the last
  // one, which meanwhile is stretched to the new size.
  useEffect(() => {
    if (!near || !(scale > 0)) return
    let gone = false
    let task: RenderTask | null = null
    void (async () => {
      try {
        const page = await doc.getPage(n)
        if (gone) return
        const base = page.getViewport({ scale: 1 })
        setSize((s) => (s.w === base.width && s.h === base.height ? s : { w: base.width, h: base.height }))
        const density = canvasDensity(base.width * scale, base.height * scale, window.devicePixelRatio)
        const viewport = page.getViewport({ scale: scale * density })
        const canvas = document.createElement('canvas')
        canvas.width = Math.floor(viewport.width)
        canvas.height = Math.floor(viewport.height)
        task = page.render({ canvas, viewport })
        await task.promise
        if (gone) {
          canvas.width = canvas.height = 0
          return
        }
        blank()
        box.current?.append(canvas)
      } catch {
        /* cancelled, or a page pdf.js cannot draw: its box stays empty */
      }
    })()
    return () => {
      gone = true
      task?.cancel()
    }
  }, [near, doc, n, scale])

  return <div ref={box} className="pdf-page" data-page={n} style={{ width: size.w * scale, height: size.h * scale }} />
}
