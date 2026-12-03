import mermaid from 'mermaid'
import DOMPurify from 'dompurify'

let queue: Promise<unknown> = Promise.resolve()
let sequence = 0

/** Separate browser asset: parsed only when a Markdown diagram is actually opened. */
export function renderMermaid(source: string, dark: boolean, isCurrent: () => boolean = () => true): Promise<{ svg: string; width: number; height: number }> {
  const operation = queue.catch(() => {}).then(async () => {
    if (!isCurrent()) throw new DOMException('Diagram view was replaced', 'AbortError')
    if (source.length > 50_000) throw new Error('Mermaid diagram is too large')
    const id = `dsh-ssh-mermaid-${++sequence}`
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default',
      maxTextSize: 50_000, maxEdges: 500, suppressErrorRendering: true, htmlLabels: false,
      secure: ['securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'secure', 'suppressErrorRendering', 'htmlLabels'],
      themeVariables: { fontFamily: 'system-ui, sans-serif' } })
    try {
      const result = await mermaid.render(id, source)
      const clean = DOMPurify.sanitize(result.svg, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['foreignObject', 'script'] })
      const document = new DOMParser().parseFromString(clean, 'image/svg+xml')
      const svg = document.documentElement
      if (svg.tagName.toLowerCase() !== 'svg' || document.querySelector('parsererror')) throw new Error('Invalid Mermaid SVG')
      for (const node of svg.querySelectorAll('*')) for (const attr of [...node.attributes]) {
        if (['href', 'xlink:href'].includes(attr.name) && !attr.value.startsWith('#')) node.removeAttribute(attr.name)
      }
      const box = svg.getAttribute('viewBox')?.split(/[ ,]+/).map(Number)
      return { svg: new XMLSerializer().serializeToString(svg), width: box?.[2] || 800, height: box?.[3] || 300 }
    } finally { document.getElementById(`d${id}`)?.remove() }
  })
  queue = operation
  return operation
}
