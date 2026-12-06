// Incremental Markdown-to-speech boundaries. Keep unfinished lines and fences
// across deltas; the normal speech pipeline still performs Markdown cleanup.
export class SpeechBuffer {
  private pending = ""
  private atLineStart = true
  private fence: { char: string; length: number } | undefined

  push(delta: string, final = false): string[] {
    this.pending += delta
    const ready: string[] = []
    const emit = (s: string) => { if (s.trim()) ready.push(s) }
    while (this.pending.length) {
      const newline = this.pending.indexOf("\n")
      const completeLine = newline >= 0 || final
      const line = newline >= 0 ? this.pending.slice(0, newline) : this.pending
      const consumeLine = () => {
        this.pending = newline >= 0 ? this.pending.slice(newline + 1) : ""
        this.atLineStart = true
      }
      if (this.fence) {
        if (!completeLine) break
        const close = /^ {0,3}(`+|~+)[ \t\r]*$/.exec(line)
        if (close && close[1][0] === this.fence.char && close[1].length >= this.fence.length) this.fence = undefined
        consumeLine()
        continue
      }
      if (this.atLineStart) {
        // Wait for a possibly incomplete opening fence, even across token boundaries.
        if (!completeLine && /^ {0,3}(?:`{0,2}|~{1,2})$/.test(line)) break
        const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)
        if (open) {
          if (!completeLine) break
          this.fence = { char: open[1][0], length: open[1].length }
          consumeLine()
          continue
        }
        // Keep structural lines whole so the Markdown cleaner sees their markup.
        if (/^(?: {4,}|\t| {0,3}(?:[#>|]|[-*+]\s|\d+[.)]\s))/.test(line)) {
          if (!completeLine) break
          emit(line)
          consumeLine()
          continue
        }
      }
      let cut = 0
      // Whitespace after punctuation is required: a decimal, URL or partial
      // punctuation token must not immediately trigger a new speech request.
      for (const match of line.matchAll(/[.!?…]+["'”’)*_\]]*\s+/g)) {
        const end = match.index! + match[0].length
        const prefix = line.slice(0, end)
        if (/\b(?:e\.g|i\.e|Mr|Mrs|Ms|Dr|Prof|vs|etc|Fig|No)\.\s+$/i.test(prefix)) continue
        if (/\b[A-Z]\.\s+$/.test(prefix)) continue
        // Avoid splitting common unfinished inline Markdown.
        if ((prefix.match(/`/g)?.length ?? 0) % 2) continue
        if ((prefix.match(/\[/g)?.length ?? 0) > (prefix.match(/\]/g)?.length ?? 0)) continue
        if ((prefix.match(/\*\*/g)?.length ?? 0) % 2) continue
        cut = end
        break
      }
      if (cut) {
        emit(this.pending.slice(0, cut))
        this.pending = this.pending.slice(cut)
        this.atLineStart = false
        continue
      }
      if (!completeLine) break
      emit(line)
      consumeLine()
    }
    return ready
  }
}
