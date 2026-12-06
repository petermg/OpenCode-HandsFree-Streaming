import { onCleanup } from "solid-js"
import { createKeyed } from "@opencode/plugin/gui"
import type { Ctx } from "../context"
import { readFlags } from "../flags"
import type { Speak } from "./speech"
import { SpeechBuffer } from "./stream-text"

type Block = { raw: string; buffer: SpeechBuffer; emitted: boolean; nextSegment: number }

/** Queue completed sentences as they arrive; flush the tail at block end. */
export function subscribeReplies(ctx: Ctx, speak: Speak) {
  createKeyed(
    () => ctx.servers.get("sidecar")?.data,
    (data) => {
      const blocks = new Map<string, Block>()
      const key = (e: { sessionID: string; assistantMessageID: string; ordinal: number }) =>
        `${e.sessionID}:${e.assistantMessageID}:${e.ordinal}`
      const flags = (sessionID: string) => {
        if (data.session.root(sessionID) !== sessionID) return undefined
        const session = ctx.sessions.list().find((item) => item.id === sessionID && item.server.id === "sidecar")
        return session ? readFlags(ctx, session) : undefined
      }
      const send = (block: Block, pieces: string[], id: string) => {
        for (const piece of pieces) {
          block.emitted = true
          // Distinct segment IDs prevent main-process deduplication from dropping sentences.
          // Use a dot, not a colon, so cancel() still extracts the original reply prefix.
          void speak(piece, `${id}.${block.nextSegment++}`)
        }
      }
      const offDelta = data.on("session.text.delta", (event) => {
        const e = event.data
        const id = key(e)
        const state = flags(e.sessionID)
        // Leave the experimental microphone/conversation loop unchanged for now.
        if (!state?.output || state.conversation) return
        let block = blocks.get(id)
        if (!block) {
          block = { raw: "", buffer: new SpeechBuffer(), emitted: false, nextSegment: 0 }
          blocks.set(id, block)
        }
        block.raw += e.delta
        send(block, block.buffer.push(e.delta), id)
      })
      const offEnd = data.on("session.text.ended", (event) => {
        const e = event.data
        const id = key(e)
        const block = blocks.get(id)
        blocks.delete(id)
        if (!flags(e.sessionID)?.output || !e.text.trim()) return
        if (!block) {
          // Compatibility fallback if the server did not send delta events.
          void speak(e.text, id)
          return
        }
        if (e.text.startsWith(block.raw)) {
          send(block, block.buffer.push(e.text.slice(block.raw.length), true), id)
        } else if (!block.emitted) {
          // Recover if a subscription began in the middle of a block.
          void speak(e.text, id)
        } else {
          // Don't reread the entire block if the final text differs from deltas.
          send(block, block.buffer.push("", true), id)
        }
      })
      onCleanup(() => {
        offDelta()
        offEnd()
        blocks.clear()
      })
    },
  )
}
