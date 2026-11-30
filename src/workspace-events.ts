import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SshStore } from './store.js'

/** Revisions only: no host details, credentials, or conversation contents. */
export function streamWorkspaceEvents(
  _req: IncomingMessage, res: ServerResponse,
  store: Pick<SshStore, 'workspaceRevision' | 'subscribeWorkspaceRevision'>,
): Promise<void> {
  res.statusCode = 200
  res.setHeader('Cache-Control', 'no-cache, no-store, no-transform')
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.flushHeaders()
  return new Promise(resolve => {
    let finished = false
    const send = (event: string, revision: string): void => {
      if (finished || res.destroyed || res.writableEnded) return
      if (res.writableLength > 65_536) { res.end(); return }
      res.write(`event: ${event}\ndata: ${JSON.stringify({ revision })}\n\n`)
    }
    const unsubscribe = store.subscribeWorkspaceRevision(revision => send('workspace-changed', revision))
    const heartbeat = setInterval(() => { if (!finished) res.write(': keepalive\n\n') }, 15_000)
    const cleanup = (): void => {
      if (finished) return
      finished = true; clearInterval(heartbeat); unsubscribe(); resolve()
    }
    res.once('close', cleanup)
    res.once('finish', cleanup)
    send('ready', store.workspaceRevision())
  })
}
