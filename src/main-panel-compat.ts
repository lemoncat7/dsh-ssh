import { useEffect } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'

export type WorkspaceProps = Pick<PropsRuntime<'conversation'>, 'useSessions' | 'useWorkspaces'>

/** Keep host-version differences at the navigation boundary, not in pages. */
export function registerMainPanel(
  ctx: Context,
  _id: string,
  priority: number,
  render: (props: WorkspaceProps) => JSX.Element,
  onHidden: () => void = () => {},
): () => void {
  const layout = ctx.layout as unknown as { selectPanel?: (id: string | null) => void }
  if (typeof layout.selectPanel !== 'function') {
    return ctx.slots.register({ name: 'conversation', priority }, render)
  }
  const slots = ctx.slots
  let disposed = false
  let generation = 0
  const Body = (props: WorkspaceProps): JSX.Element => {
    useEffect(() => {
      const current = ++generation
      return () => {
        // Ignore StrictMode's effect replay and our own explicit removal.
        queueMicrotask(() => { if (!disposed && generation === current) onHidden() })
      }
    }, [])
    return render(props)
  }
  // The host remounts main.conversation on each session switch. While SSH is
  // open, use the same conversation selection one level up, where the host
  // keeps the component alive and supplies the global session/workspace hooks.
  const main = slots.spec?.('main')
  const remove = main?.kind === 'keyed' && main.scope === 'root' && slots.spec('main.conversation')?.scope === 'session-maybe'
    ? slots.inject('main', () => slots.register({ name: 'main', key: 'conversation', priority }, Body))
    : slots.inject('main.conversation', () => slots.register({ name: 'main.conversation', priority }, Body))
  const dispose = (): void => { if (disposed) return; disposed = true; remove() }
  try { layout.selectPanel(null) } catch (error) { dispose(); throw error }
  // Removing our override restores the conversation. Never navigate during
  // disposal, which could close another plugin's newer panel.
  return dispose
}
