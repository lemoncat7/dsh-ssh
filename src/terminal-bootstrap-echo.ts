/** A comparison-only view. Raw bytes are retained until an exact bootstrap match. */
function echoView(raw: string): { text: string; offsets: number[]; incomplete: number; redraws: Set<number> } {
  let text = '', incomplete = raw.length
  const offsets: number[] = []
  const redraws = new Set<number>()
  for (let i = 0; i < raw.length;) {
    // Readline can force a right-margin wrap by writing an extra blank then CR.
    // CRLF is an ordinary newline and must not consume a real preceding space.
    if (raw[i] === ' ' && raw[i + 1] === '\r') {
      if (i + 2 === raw.length) { incomplete = i; break }
      if (raw[i + 2] !== '\n') { redraws.add(text.length); i += 2; continue }
    }
    if (raw[i] === '\x1b') {
      const tail = raw.slice(i)
      const csi = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(tail)
      if (csi) { i += csi[0].length; continue }
      if (tail === '\x1b' || /^\x1b\[[0-?]*[ -/]*$/.test(tail)) { incomplete = i; break }
    }
    if (raw[i] === '\r' && raw[i + 1] !== '\n') redraws.add(text.length)
    if (raw[i] !== '\r' && raw[i] !== '\n') { text += raw[i]; offsets.push(i) }
    i++
  }
  return { text, offsets, incomplete, redraws }
}

/** Readline may replay a suffix at a soft wrap, or repaint an earlier row.
 * Only exact characters from the known command are accepted at those boundaries.
 */
function matchesEcho(view: ReturnType<typeof echoView>, begin: number, end: number, expected: string, prefix = false): boolean {
  let positions = new Set([0])
  for (let i = begin; i < end; i++) {
    if (view.redraws.has(i)) {
      const furthest = Math.max(...positions)
      positions = new Set(Array.from({ length: furthest + 1 }, (_, n) => n))
    }
    const next = new Set<number>()
    for (const position of positions) if (expected[position] === view.text[i]) next.add(position + 1)
    if (next.size === 0) return false
    if (prefix && next.has(expected.length)) return true
    positions = next
  }
  return prefix ? positions.size > 0 : positions.has(expected.length)
}

/** Removes only exact, uniquely tagged bootstrap echoes, never execution output.
 * A mismatch/timeout is fail-open: original bytes are displayed unchanged.
 */
export class TerminalBootstrapEcho {
  private pending = ''
  private done = false
  constructor(private readonly command: string, private readonly start: string, private readonly end: string, private readonly completed: string) {}

  push(text: string): string {
    if (this.done) return text
    this.pending += text
    let output = ''
    while (!this.done) {
      const view = echoView(this.pending)
      // Search with the same redraw rules: even the unique start tag can wrap.
      let start = view.text.indexOf(this.start[0]!)
      while (start >= 0 && !matchesEcho(view, start, view.text.length, this.start, true)) start = view.text.indexOf(this.start[0]!, start + 1)
      const completed = view.text.indexOf(this.completed)
      if (completed >= 0 && (start < 0 || completed < start)) {
        const begin = view.offsets[completed]!, end = view.offsets[completed + this.completed.length - 1]! + 1
        output += this.pending.slice(0, begin) + this.pending.slice(end)
        this.pending = ''; this.done = true
        return output
      }
      if (start < 0) {
        let keep = Math.min(Math.max(this.start.length, this.completed.length) - 1, view.text.length)
        while (keep > 0 && !this.start.startsWith(view.text.slice(-keep)) && !this.completed.startsWith(view.text.slice(-keep))) keep--
        const cutoff = keep ? view.offsets[view.text.length - keep]! : view.incomplete
        output += this.pending.slice(0, cutoff)
        this.pending = this.pending.slice(cutoff)
        return output
      }
      const begin = view.offsets[start]!
      // Wait for the submitted line boundary. Matching only the first end tag
      // leaves a subsequent readline repaint of the same tail visible.
      const newline = this.pending.indexOf('\n', begin)
      const completedOffset = completed < 0 ? -1 : view.offsets[completed]!
      let boundary = newline < 0 ? completedOffset : completedOffset < 0 ? newline : Math.min(newline, completedOffset)
      if (boundary < 0) {
        output += this.pending.slice(0, begin); this.pending = this.pending.slice(begin)
        return output + (this.pending.length > 65_536 ? this.flush() : '')
      }
      if (this.pending[boundary - 1] === '\r') boundary--
      const echo = echoView(this.pending.slice(begin, boundary))
      if (!matchesEcho(echo, 0, echo.text.length, this.command)) return output + this.flush()
      output += this.pending.slice(0, begin)
      this.pending = this.pending.slice(boundary)
    }
    return output
  }

  flush(): string {
    const text = this.pending
    this.pending = ''; this.done = true
    return text
  }
}
