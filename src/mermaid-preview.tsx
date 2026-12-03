import { Children, isValidElement, useEffect, useRef, useState, type ReactNode } from 'react'
import { t } from './i18n.js'
import { useSshLocale } from './use-ssh-locale.js'
import { SSH_API } from './client-api.js'

type Renderer = typeof import('./mermaid-renderer.js')
let renderer: Promise<Renderer> | undefined
function loadRenderer(): Promise<Renderer> {
  const url = `${SSH_API}/assets/mermaid-renderer.js`
  return renderer ??= import(/* @vite-ignore */ url).catch(error => { renderer = undefined; throw error }) as Promise<Renderer>
}
export function isMermaidLanguage(language: unknown): boolean {
  return typeof language === 'string' && language.trim().split(/\s+/)[0]?.toLowerCase() === 'mermaid'
}

/** Shared imperative view for React Markdown and ProseMirror's content DOM. */
export function createMermaidPreview(host: HTMLElement, onFailure: () => void = () => {}) {
  let source = '', generation = 0, destroyed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let result: Awaited<ReturnType<Renderer['renderMermaid']>> | undefined
  let frame: HTMLIFrameElement | undefined
  const resize = (): void => {
    if (result && frame) frame.style.height = `${Math.max(100, Math.min(1800, result.height * Math.min(host.clientWidth || result.width, result.width) / result.width + 8))}px`
  }
  const draw = async (): Promise<void> => {
    const request = ++generation
    const status = document.createElement('p'); status.className = 'dsh-ssh-mermaid-status'; status.role = 'status'; status.textContent = t('mermaid-preview.loading')
    host.replaceChildren(status)
    try {
      const rgb = getComputedStyle(host).color.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0]
      const dark = (rgb[0]! * .2126 + rgb[1]! * .7152 + rgb[2]! * .0722) > 150
      const next = await (await loadRenderer()).renderMermaid(source, dark, () => !destroyed && request === generation)
      if (destroyed || request !== generation) return
      result = next; frame = document.createElement('iframe')
      frame.className = 'dsh-ssh-mermaid-frame'; frame.title = t('mermaid-preview.diagram'); frame.setAttribute('sandbox', '')
      frame.srcdoc = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><style>html{color-scheme:${dark ? 'dark' : 'light'}}html,body{margin:0;background:transparent}svg{display:block;max-width:100%;height:auto;margin:auto}</style></head><body>${next.svg}</body></html>`
      host.replaceChildren(frame); resize()
    } catch {
      if (destroyed || request !== generation) return
      status.role = 'alert'; status.textContent = t('mermaid-preview.failed')
      const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'dsh-ssh-secondary-button'; retry.textContent = t('commands-panel.retry'); retry.onclick = () => { void draw() }
      host.replaceChildren(status, retry); onFailure()
    }
  }
  const schedule = (): void => { clearTimeout(timer); generation++; timer = setTimeout(() => { void draw() }, 150) }
  const observer = new MutationObserver(() => { if (generation > 0 && !destroyed) schedule() })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode'] })
  if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
  const sizing = new ResizeObserver(resize); sizing.observe(host)
  return {
    update(text: string): void { if (source === text && generation > 0) return; source = text; schedule() },
    destroy(): void { destroyed = true; generation++; clearTimeout(timer); observer.disconnect(); sizing.disconnect(); host.replaceChildren() },
  }
}

export function MermaidDiagram({ source }: { source: string }): JSX.Element {
  useSshLocale()
  const host = useRef<HTMLDivElement>(null)
  const [showSource, setShowSource] = useState(false)
  useEffect(() => {
    const preview = createMermaidPreview(host.current!, () => setShowSource(true)); preview.update(source)
    return () => preview.destroy()
  }, [source])
  return <div className="dsh-ssh-mermaid-block"><div className="dsh-ssh-mermaid-toolbar"><span>Mermaid</span><button type="button" onClick={() => setShowSource(value => !value)} aria-expanded={showSource}>{showSource ? t('mermaid-preview.hideSource') : t('mermaid-preview.showSource')}</button></div><div ref={host} className="dsh-ssh-mermaid-canvas" />{showSource && <pre><code className="language-mermaid">{source}</code></pre>}</div>
}

export function MarkdownCodeFence({ children }: { children?: ReactNode }): JSX.Element {
  const child = Children.toArray(children)[0]
  if (isValidElement<{ className?: string; children?: ReactNode }>(child) && /(?:^|\s)language-mermaid(?:\s|$)/i.test(child.props.className ?? '')) {
    return <MermaidDiagram source={Children.toArray(child.props.children).join('').replace(/\n$/, '')} />
  }
  return <pre>{children}</pre>
}
