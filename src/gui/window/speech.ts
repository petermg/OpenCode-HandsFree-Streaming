import { createSignal } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import { Voice } from "../contract"
import type { Ctx } from "../context"
import type { definition } from "../definition"
import { chunk, plainText } from "../text"
import { createPlayer } from "./player"

export type Speak = (text: string, id: string) => Promise<void>

export interface Speech {
  readonly speak: Speak
  /** True while a reply is being synthesized or played, for the stop pill. */
  readonly speaking: () => boolean
  /** Lowers the reply while the user talks, so it does not cover their voice. */
  duck(): void
  /** Puts the reply back to its volume, when the sound was a cough. */
  restore(): void
  cancel(): void
}

/** Characters per spoken chunk: short enough to stop quickly, long enough to sound natural. */
const CHUNK_SIZE = 600

/** How quiet the reply gets while the user is talking over it: audible, but not covering. */
const DUCKED_VOLUME = 0.3

/**
 * Speaks text chunks one after another. The main process synthesizes each chunk and
 * the window plays it, so the chosen output device applies to both engines. Blocks
 * from different assistant messages are queued instead of talking over each other.
 */
export function createSpeech(ctx: Ctx): Speech {
  const [speaking, setSpeaking] = createSignal(false)
  const player = createPlayer()

  let generation = 0
  let synthesisTail: Promise<void> = Promise.resolve()
  let playbackTail: Promise<void> = Promise.resolve()
  // A new synthesis waits until the playback TWO positions before it ends.
  // This bounds buffered audio to one lookahead chunk across speak() calls.
  let prefetchGate: Promise<void> = Promise.resolve()
  let pending = 0
  let lastError = ""
  let inFlight: AbortController | undefined
  let hushed = ""
  let currentID = ""

  const report = (error: unknown, ticket: number) => {
    if (ticket !== generation) return
    const failure = String(error)
    if (failure === lastError) return
    lastError = failure
    ctx.toast.show({ title: ctx.t("status.speakFailed"), description: failure, variant: "error" })
  }

  const enqueue = (part: string, id: string, index: number, ticket: number): Promise<void> => {
    pending++
    setSpeaking(true)
    const previousPlayback = playbackTail
    const gate = prefetchGate
    const ready = Promise.all([synthesisTail, gate]).then(async () => {
      if (ticket !== generation) return
      const controller = new AbortController()
      inFlight = controller
      try {
        const settings = ctx.stores.settings.value
        const spoken = await ctx.main(Voice).speak({
          text: part,
          id: `${id}:${index}`,
          engine: settings.outputEngine,
          providerID: settings.speak.provider || undefined,
          local: {
            voice: settings.speak.localVoice,
            rate: settings.speak.localRate,
          },
          cloud: {
            url: settings.speak.cloudURL,
            model: settings.speak.cloudModel,
            voice: settings.speak.cloudVoice,
            format: settings.speak.format,
          },
        }, { signal: controller.signal })
        if (ticket !== generation || !spoken.audio) return
        return { spoken, device: settings.speak.outputDevice }
      } catch (error) {
        report(error, ticket)
      } finally {
        if (inFlight === controller) inFlight = undefined
      }
    })
    synthesisTail = ready.then(() => {}, () => {})
    const played = previousPlayback.then(async () => {
      if (ticket !== generation) return
      // The stop button must target the audible reply, not the prefetched reply.
      currentID = id
      const result = await ready
      if (ticket !== generation || !result) return
      await player.play(result.spoken.audio, result.spoken.mime, result.device)
    }).catch((error) => report(error, ticket)).finally(() => {
      if (ticket !== generation) return
      pending--
      if (pending === 0) {
        currentID = ""
        setSpeaking(false)
      }
    })
    playbackTail = played.then(() => {}, () => {})
    prefetchGate = previousPlayback
    return played
  }

  const speak: Speak = (text, id) => {
    if (hushed && id.startsWith(hushed)) return Promise.resolve()
    if (hushed) hushed = ""
    const clean = plainText(text)
    if (!clean) return Promise.resolve()
    const ticket = generation
    const jobs = chunk(clean, CHUNK_SIZE).map((part, index) => enqueue(part, id, index, ticket))
    return Promise.all(jobs).then(() => {})
  }
  const cancel = () => {
    if (currentID) {
      const cut = currentID.lastIndexOf(":")
      hushed = cut > 0 ? currentID.slice(0, cut) : currentID
    }
    generation++
    inFlight?.abort()
    inFlight = undefined
    // Keep synthesisTail so an old request can settle before a new one begins.
    playbackTail = Promise.resolve()
    prefetchGate = Promise.resolve()
    pending = 0
    lastError = ""
    currentID = ""
    player.stop()
    setSpeaking(false)
  }

  return {
    speak,
    speaking,
    duck: () => player.setVolume(DUCKED_VOLUME),
    restore: () => player.setVolume(1),
    cancel,
  }
}

let shared: Speech | undefined

/** One speech queue per window, shared by replies, the stop pill and the test button. */
export function getSpeech(ctx: Ctx): Speech {
  shared ??= createSpeech(ctx)
  return shared
}

/** The same queue, read from a settings component. */
export function useSpeech(): Speech {
  return getSpeech(usePlugin<typeof definition>())
}
