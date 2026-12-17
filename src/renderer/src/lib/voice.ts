// Low-latency client-side WebAudio microphone capture (16 kHz mono PCM) +
// live streaming sentence-by-sentence WebAudio PCM playback for Kokoro-82M neural TTS.

import { invoke } from './api'

export interface ActiveVoiceCapture {
  stopAndTranscribe(): Promise<{ text: string; engine: string }>
  cancel(): void
}

export function warmupVoiceEngine(): void {
  void invoke('voice.warmup').catch(() => {})
}

function downsampleTo16k(input: Float32Array, inputRate: number): Int16Array {
  if (inputRate === 16_000) {
    const out = new Int16Array(input.length)
    for (let i = 0; i < input.length; i++) {
      const clamped = Math.max(-1, Math.min(1, input[i]))
      out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff
    }
    return out
  }
  const ratio = inputRate / 16_000
  const outLength = Math.floor(input.length / ratio)
  const out = new Int16Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio)
    const end = Math.min(input.length, Math.floor((i + 1) * ratio))
    let sum = 0
    let count = 0
    for (let j = start; j < end; j++) {
      sum += input[j]
      count += 1
    }
    const avg = count > 0 ? sum / count : input[start] ?? 0
    const clamped = Math.max(-1, Math.min(1, avg))
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff
  }
  return out
}

function int16ChunksToBase64(chunks: Int16Array[]): string {
  const totalSamples = chunks.reduce((acc, c) => acc + c.length, 0)
  const merged = new Int16Array(totalSamples)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  const bytes = new Uint8Array(merged.buffer)
  const CHUNK_SIZE = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE))
  }
  return btoa(binary)
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

export async function startMicrophoneCapture(options: {
  autoStopOnSilence: boolean
  onLevel?: (level: number) => void
  onAutoStop?: () => void
}): Promise<ActiveVoiceCapture> {
  // Pre-warm Whisper + Kokoro while user speaks so transcription starts with zero cold-load!
  warmupVoiceEngine()

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1
    }
  })

  const audioCtx = new AudioContext()
  if (audioCtx.state === 'suspended') await audioCtx.resume().catch(() => {})
  const source = audioCtx.createMediaStreamSource(stream)
  const processor = audioCtx.createScriptProcessor(2048, 1, 1)
  const pcmChunks: Int16Array[] = []

  let closed = false
  let heardSpeech = false
  let lastVoiceAt = performance.now()
  const startedAt = performance.now()

  processor.onaudioprocess = (event) => {
    if (closed) return
    const channel = event.inputBuffer.getChannelData(0)
    let sumSq = 0
    for (let i = 0; i < channel.length; i++) sumSq += channel[i] * channel[i]
    const rms = Math.sqrt(sumSq / channel.length)
    const normalized = Math.min(1, rms * 8)
    options.onLevel?.(normalized)

    pcmChunks.push(downsampleTo16k(channel, audioCtx.sampleRate))

    const now = performance.now()
    if (rms > 0.014) {
      heardSpeech = true
      lastVoiceAt = now
    } else if (
      options.autoStopOnSilence &&
      heardSpeech &&
      now - startedAt > 700 &&
      now - lastVoiceAt > 820
    ) {
      closed = true
      options.onAutoStop?.()
    }
  }

  source.connect(processor)
  processor.connect(audioCtx.destination)

  const cleanup = async (): Promise<void> => {
    closed = true
    options.onLevel?.(0)
    try {
      processor.disconnect()
      source.disconnect()
    } catch {
      // ignore
    }
    for (const track of stream.getTracks()) track.stop()
    await audioCtx.close().catch(() => {})
  }

  return {
    async stopAndTranscribe() {
      await cleanup()
      if (pcmChunks.length === 0) return { text: '', engine: 'silence' }
      const b64 = int16ChunksToBase64(pcmChunks)
      return invoke('voice.transcribe', b64)
    },
    cancel() {
      void cleanup()
    }
  }
}

/** Strips completed code blocks & markdown syntax; hides any unclosed trailing ``` fence while streaming. */
function cleanMarkdownForSpeech(markdown: string, isStreaming: boolean): string {
  let working = markdown.replace(/```[\s\S]*?```/g, ' Code updated. ')
  if (isStreaming) {
    const unclosedFence = working.indexOf('```')
    if (unclosedFence !== -1) {
      working = working.slice(0, unclosedFence)
    }
    // Also hold back an incomplete markdown link `[label](http...` at the very tail
    working = working.replace(/\[[^\]]*\]\([^)]*$/, '')
  }
  return working
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/[^\s)]+/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>|]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
}

/** Converts markdown assistant text into clean spoken prose (skipping raw code dumps). */
export function markdownToSpeechText(markdown: string): string {
  return cleanMarkdownForSpeech(markdown, false).replace(/\s+/g, ' ').trim().slice(0, 1400)
}

/**
 * Splits prose into speech chunks with a short "fast-start" first phrase (~20-55 chars)
 * so the first words play in ~0.8s while longer follow-up sentences synthesize in parallel.
 */
function splitIntoSpeechChunks(cleanText: string, fastFirstChunk = true): string[] {
  const sentences = cleanText.match(/[^.!?\n]+[.!?\n]+|[^.!?\n]+$/g) ?? [cleanText]
  const chunks: string[] = []
  let buffer = ''

  for (const raw of sentences) {
    const s = raw.replace(/\s+/g, ' ').trim()
    if (!s) continue

    // Fast-start: if this is the very first chunk and the opening sentence is long (> 65 chars),
    // split at the first natural clause break (comma / semicolon / colon / dash) after 16 chars!
    if (fastFirstChunk && chunks.length === 0 && !buffer && s.length > 65) {
      const clauseMatch = /^(.{16,58}?[,;:\u2014-])\s+(.+)$/.exec(s)
      if (clauseMatch) {
        chunks.push(clauseMatch[1].trim())
        buffer = clauseMatch[2].trim()
        continue
      }
    }

    const maxLen = chunks.length === 0 ? 75 : 165
    if (buffer && buffer.length + s.length + 1 > maxLen) {
      chunks.push(buffer)
      buffer = s
    } else {
      buffer = buffer ? `${buffer} ${s}` : s
    }
  }
  if (buffer) chunks.push(buffer)
  return chunks.slice(0, 9)
}

let playbackSessionId = 0
let sharedOutputCtx: AudioContext | null = null
let activeBufferSource: AudioBufferSourceNode | null = null

function getOutputAudioContext(): AudioContext {
  if (!sharedOutputCtx || sharedOutputCtx.state === 'closed') {
    sharedOutputCtx = new AudioContext()
  }
  return sharedOutputCtx
}

export function stopSpeaking(): void {
  playbackSessionId += 1
  if (activeBufferSource) {
    try {
      activeBufferSource.onended = null
      activeBufferSource.stop()
      activeBufferSource.disconnect()
    } catch {
      // ignore
    }
    activeBufferSource = null
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel()
  }
}

async function playAudioBase64ViaWebAudio(audioBase64: string, token: number): Promise<void> {
  if (token !== playbackSessionId || !audioBase64) return
  const ctx = getOutputAudioContext()
  if (ctx.state === 'suspended') {
    await ctx.resume()
  }
  const rawBuffer = base64ToArrayBuffer(audioBase64)
  const decoded = await ctx.decodeAudioData(rawBuffer.slice(0))
  if (token !== playbackSessionId) return

  await new Promise<void>((resolve) => {
    const src = ctx.createBufferSource()
    src.buffer = decoded
    src.connect(ctx.destination)
    activeBufferSource = src
    src.onended = () => {
      if (activeBufferSource === src) activeBufferSource = null
      resolve()
    }
    src.start(0)
  })
}

export function speakTextAloud(
  markdown: string,
  callbacks?: (() => void) | { onStart?: () => void; onEnd?: () => void; onError?: (message: string) => void },
  voiceOverride?: string
): boolean {
  const onEnd = typeof callbacks === 'function' ? callbacks : callbacks?.onEnd
  const onStart = typeof callbacks === 'object' ? callbacks?.onStart : undefined
  const onError = typeof callbacks === 'object' ? callbacks?.onError : undefined

  const clean = markdownToSpeechText(markdown)
  if (!clean) {
    onEnd?.()
    return false
  }
  stopSpeaking()
  const myToken = playbackSessionId
  const chunks = splitIntoSpeechChunks(clean, true)

  const ctx = getOutputAudioContext()
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {})
  }

  void (async () => {
    try {
      // Prefetch up to 2 chunks ahead so sentence transitions are completely instant!
      const synthPromises = new Map<number, ReturnType<typeof invoke<'voice.synthesize'>>>()
      const ensurePrefetch = (idx: number): void => {
        if (idx < chunks.length && !synthPromises.has(idx)) {
          synthPromises.set(idx, invoke('voice.synthesize', chunks[idx], voiceOverride))
        }
      }
      ensurePrefetch(0)
      ensurePrefetch(1)

      for (let i = 0; i < chunks.length; i++) {
        if (myToken !== playbackSessionId) return
        ensurePrefetch(i + 1)
        ensurePrefetch(i + 2)
        const currentRes = await synthPromises.get(i)!
        if (myToken !== playbackSessionId) return

        if (i === 0) onStart?.()

        if (currentRes.audioBase64) {
          await playAudioBase64ViaWebAudio(currentRes.audioBase64, myToken)
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      onError?.(msg)
    }
    if (myToken === playbackSessionId) onEnd?.()
  })()

  return true
}

export interface LiveSpeechStreamSession {
  readonly itemId: string
  pushMarkdown(markdown: string, isStreaming: boolean): void
  cancel(): void
}

/**
 * Streams assistant tokens into Kokoro TTS sentence-by-sentence WHILE the LLM is still
 * generating its reply, cutting perceived response latency from ~12s down to ~1s.
 */
export function createLiveSpeechStream(options: {
  itemId: string
  voiceOverride?: string
  onSynthesizingChange?: (synthesizing: boolean) => void
  onSpeakingChange?: (speaking: boolean) => void
  onError?: (message: string) => void
}): LiveSpeechStreamSession {
  stopSpeaking()
  const myToken = playbackSessionId
  const ctx = getOutputAudioContext()
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {})
  }

  let consumedChars = 0
  let emittedChunks = 0
  let totalQueuedChars = 0
  let finalized = false
  let startedAudio = false
  let activeCount = 0
  let playbackChain = Promise.resolve()

  const enqueuePhrase = (rawPhrase: string): void => {
    const phrase = rawPhrase.replace(/\s+/g, ' ').trim()
    if (!phrase || myToken !== playbackSessionId || totalQueuedChars >= 1400) return
    if (!/[a-zA-Z0-9]/.test(phrase)) return

    emittedChunks += 1
    totalQueuedChars += phrase.length
    if (activeCount === 0 && !startedAudio) {
      options.onSynthesizingChange?.(true)
      options.onSpeakingChange?.(true)
    }
    activeCount += 1

    // Kick off synthesis IMMEDIATELY in parallel with whatever audio is currently playing!
    const synthPromise = invoke('voice.synthesize', phrase, options.voiceOverride)

    playbackChain = playbackChain
      .then(async () => {
        if (myToken !== playbackSessionId) return
        const res = await synthPromise
        if (myToken !== playbackSessionId) return
        if (!startedAudio) {
          startedAudio = true
          options.onSynthesizingChange?.(false)
        }
        if (res.audioBase64) {
          await playAudioBase64ViaWebAudio(res.audioBase64, myToken)
        }
      })
      .catch((err) => {
        if (myToken === playbackSessionId) {
          options.onError?.(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        activeCount = Math.max(0, activeCount - 1)
        if (myToken === playbackSessionId && finalized && activeCount === 0) {
          options.onSynthesizingChange?.(false)
          options.onSpeakingChange?.(false)
        }
      })
  }

  return {
    itemId: options.itemId,
    pushMarkdown(markdown: string, isStreaming: boolean) {
      if (myToken !== playbackSessionId || finalized) return
      const clean = cleanMarkdownForSpeech(markdown, isStreaming)
      if (clean.length < consumedChars) {
        consumedChars = 0
      }

      while (consumedChars < clean.length && totalQueuedChars < 1400) {
        const pending = clean.slice(consumedChars)
        if (emittedChunks === 0) {
          // First phrase: emit as soon as we hit the first sentence OR natural clause break!
          const firstMatch = /^(\s*.{10,75}?[.!?](?=\s|\n|$)|\s*.{18,65}?[,;:](?=\s)|\s*.{12,80}?\n)/.exec(pending)
          if (firstMatch) {
            consumedChars += firstMatch[1].length
            enqueuePhrase(firstMatch[1])
            continue
          }
          break
        } else {
          // Subsequent chunks: emit full sentences (~25-170 chars) as they complete
          const nextMatch = /^(\s*.{22,175}?[.!?](?=\s|\n|$)|\s*.{25,160}?\n)/.exec(pending)
          if (nextMatch) {
            consumedChars += nextMatch[1].length
            enqueuePhrase(nextMatch[1])
            continue
          }
          break
        }
      }

      if (!isStreaming) {
        finalized = true
        const remainder = clean.slice(consumedChars).replace(/\s+/g, ' ').trim()
        consumedChars = clean.length
        if (remainder) {
          for (const tailChunk of splitIntoSpeechChunks(remainder, emittedChunks === 0)) {
            enqueuePhrase(tailChunk)
          }
        }
        if (activeCount === 0) {
          options.onSynthesizingChange?.(false)
          options.onSpeakingChange?.(false)
        }
      }
    },
    cancel() {
      finalized = true
      if (myToken === playbackSessionId) {
        stopSpeaking()
        options.onSynthesizingChange?.(false)
        options.onSpeakingChange?.(false)
      }
    }
  }
}
