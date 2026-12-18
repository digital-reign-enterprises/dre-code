// Low-Latency Neural Voice Service for DRE Code (Speech-to-Text + Realistic Neural Text-to-Speech).
//  - Prefers a persistent native `node` sidecar (`scripts/voice-worker.mjs --stdio`) when `node`
//    is on PATH so multi-core C++ AVX2 `onnxruntime-node` executes ~4x faster than WASM!
//  - Falls back automatically to an in-Electron `node:worker_threads` WASM SIMD worker on machines
//    without standalone Node.js installed.
//  - Includes background model pre-warming + an LRU audio cache for instant voice previews.

import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { VOICE_PRESETS, type VoiceId } from '@shared/types'
import { paths } from '../paths'
import type { SettingsStore } from '../settings'

export interface VoiceTranscriptionResult {
  text: string
  engine: 'whisper-api' | 'local-whisper' | 'silence'
}

export interface VoiceSynthesisResult {
  audioBase64: string
  mimeType: 'audio/wav' | 'audio/mpeg'
  engine: 'kokoro-neural' | 'elevenlabs' | 'openai-tts'
}

const VALID_VOICE_IDS = new Set<string>(VOICE_PRESETS.map((v) => v.id))

const HALLUCINATED_SILENCE_RE =
  /^(?:\[blank_audio\]|\(blank audio\)|\[silence\]|\(silence\)|\[music\]|\(music\)|\[inaudible\]|\(inaudible\)|\[clicking\]|\(clicking\)|thank you\.?|thanks for watching\.?|you)$/i

/** Wraps raw 16-bit mono 16kHz little-endian PCM bytes in a standard 44-byte RIFF WAV header. */
export function buildWavBufferFromPcm16Mono(pcmBytes: Buffer, sampleRate = 16_000): Buffer {
  const header = Buffer.alloc(44)
  const byteRate = sampleRate * 2
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcmBytes.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcmBytes.length, 40)
  return Buffer.concat([header, pcmBytes])
}

function resolveVoiceWorkerScript(): { scriptPath: string; appRoot: string } {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, '..', '..', 'scripts', 'voice-worker.mjs'),
    resolve(here, '..', '..', '..', 'scripts', 'voice-worker.mjs'),
    resolve(process.cwd(), 'scripts', 'voice-worker.mjs')
  ]

  for (const raw of candidates) {
    const unpacked = raw.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
    if (existsSync(unpacked)) {
      return { scriptPath: unpacked, appRoot: resolve(dirname(unpacked), '..') }
    }
    if (existsSync(raw)) {
      return { scriptPath: raw, appRoot: resolve(dirname(raw), '..') }
    }
  }

  const fallback = candidates[0].replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  return { scriptPath: fallback, appRoot: resolve(dirname(fallback), '..') }
}

let cachedSystemNodeBinary: string | null | undefined

function findSystemNodeBinary(): string | null {
  if (cachedSystemNodeBinary !== undefined) return cachedSystemNodeBinary
  const bin = process.platform === 'win32' ? 'node.exe' : 'node'
  try {
    const res = spawnSync(bin, ['-e', 'process.exit(0)'], {
      timeout: 1500,
      windowsHide: true
    })
    if (res.status === 0) {
      cachedSystemNodeBinary = bin
      return bin
    }
  } catch {
    // ignore
  }
  cachedSystemNodeBinary = null
  return null
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

export class VoiceService {
  private stdioProc: ChildProcessByStdio<Writable, Readable, null> | null = null
  private threadWorker: Worker | null = null
  private disableStdioSidecar = false
  private nextRequestId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly audioCache = new Map<string, VoiceSynthesisResult>()

  constructor(private readonly settings: SettingsStore) {
    // If Voice Mode was already enabled from a previous session, pre-warm Kokoro in the background!
    try {
      if (this.settings.get().voiceMode) {
        setTimeout(() => {
          void this.warmup(true).catch(() => {})
        }, 800)
      }
    } catch {
      // ignore during early boot
    }
  }

  private handleWorkerResponse(msg: { id?: number; ok?: boolean; result?: unknown; error?: string }): void {
    if (!msg || typeof msg.id !== 'number') return
    const entry = this.pending.get(msg.id)
    if (!entry) return
    this.pending.delete(msg.id)
    if (msg.ok) {
      entry.resolve(msg.result)
    } else {
      entry.reject(new Error(msg.error || 'Voice worker error'))
    }
  }

  private failAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      entry.reject(err)
    }
    this.pending.clear()
  }

  private ensureBackendStarted(): (payload: Record<string, unknown>) => void {
    if (this.stdioProc && this.stdioProc.stdin.writable) {
      const proc = this.stdioProc
      return (payload) => {
        proc.stdin.write(`${JSON.stringify(payload)}\n`)
      }
    }
    if (this.threadWorker) {
      const w = this.threadWorker
      return (payload) => {
        w.postMessage(payload)
      }
    }

    const cacheDir = join(paths.userData(), 'models')
    const { scriptPath, appRoot } = resolveVoiceWorkerScript()
    const nodeBin = this.disableStdioSidecar ? null : findSystemNodeBinary()

    // 1. Prefer native multi-core C++ `node` sidecar (~4x faster AVX2 ONNX Runtime!)
    if (nodeBin) {
      try {
        const proc = spawn(nodeBin, [scriptPath, '--stdio', cacheDir, appRoot], {
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true
        })
        proc.unref()

        const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
        rl.on('line', (line) => {
          const trimmed = line.trim()
          if (!trimmed) return
          try {
            this.handleWorkerResponse(JSON.parse(trimmed))
          } catch {
            // ignore non-JSON output
          }
        })

        proc.on('error', (err) => {
          if (this.stdioProc === proc) this.stdioProc = null
          this.failAllPending(err instanceof Error ? err : new Error(String(err)))
        })
        proc.on('exit', (code) => {
          if (this.stdioProc === proc) this.stdioProc = null
          if (code !== 0 && code !== null) {
            this.failAllPending(new Error(`Voice sidecar exited (code ${code})`))
          }
        })

        this.stdioProc = proc
        return (payload) => {
          proc.stdin.write(`${JSON.stringify(payload)}\n`)
        }
      } catch {
        // Fall back to in-Electron WASM worker thread
      }
    }

    // 2. Fallback: in-Electron WASM SIMD `worker_threads` worker
    const worker = new Worker(scriptPath, {
      workerData: { cacheDir, appRoot }
    })
    worker.unref()
    worker.on('message', (msg) => this.handleWorkerResponse(msg))
    worker.on('error', (err) => {
      if (this.threadWorker === worker) this.threadWorker = null
      this.failAllPending(err instanceof Error ? err : new Error(String(err)))
    })
    worker.on('exit', (code) => {
      if (this.threadWorker === worker) this.threadWorker = null
      if (code !== 0) {
        this.failAllPending(new Error(`Voice worker exited unexpectedly (code ${code})`))
      }
    })
    this.threadWorker = worker
    return (payload) => {
      worker.postMessage(payload)
    }
  }

  private sendToWorker<T>(payload: Record<string, unknown>): Promise<T> {
    const send = this.ensureBackendStarted()
    const id = this.nextRequestId++
    return new Promise<T>((resolveReq, rejectReq) => {
      this.pending.set(id, {
        resolve: (val) => resolveReq(val as T),
        reject: rejectReq
      })
      send({ ...payload, id })
    })
  }

  private async callWorker<T>(payload: Record<string, unknown>): Promise<T> {
    try {
      return await this.sendToWorker<T>(payload)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const isSidecarStartupFailure =
        !this.disableStdioSidecar &&
        (this.stdioProc !== null ||
          /ERR_MODULE_NOT_FOUND|Cannot find module|Voice sidecar exited/i.test(msg))
      if (!isSidecarStartupFailure) throw err

      this.disableStdioSidecar = true
      if (this.stdioProc) {
        const p = this.stdioProc
        this.stdioProc = null
        try {
          p.stdin.end()
          p.kill()
        } catch {
          // ignore
        }
      }
      return this.sendToWorker<T>(payload)
    }
  }

  async warmup(includeWhisper = true): Promise<{ ok: boolean }> {
    await this.callWorker({ type: 'warmup', includeWhisper })
    return { ok: true }
  }

  async dispose(): Promise<void> {
    if (this.stdioProc) {
      const p = this.stdioProc
      this.stdioProc = null
      try {
        p.stdin.end()
        p.kill()
      } catch {
        // ignore
      }
    }
    if (this.threadWorker) {
      const w = this.threadWorker
      this.threadWorker = null
      await w.terminate().catch(() => {})
    }
  }

  private rememberAudio(cacheKey: string, res: VoiceSynthesisResult): void {
    if (cacheKey.length > 180 || res.audioBase64.length > 900_000) return
    if (this.audioCache.size >= 28) {
      const oldest = this.audioCache.keys().next().value
      if (oldest) this.audioCache.delete(oldest)
    }
    this.audioCache.set(cacheKey, res)
  }

  async synthesizeSpeech(rawText: string, requestedVoiceId?: string): Promise<VoiceSynthesisResult> {
    const text = rawText.replace(/\s+/g, ' ').trim().slice(0, 1500)
    if (!text) {
      return { audioBase64: '', mimeType: 'audio/wav', engine: 'kokoro-neural' }
    }

    const cfg = this.settings.get()
    const env = { ...process.env, ...cfg.extraEnv }
    const voiceId: VoiceId =
      requestedVoiceId && VALID_VOICE_IDS.has(requestedVoiceId)
        ? (requestedVoiceId as VoiceId)
        : cfg.voiceId || 'af_heart'

    const cacheKey = `${voiceId}::${text}`
    const hit = this.audioCache.get(cacheKey)
    if (hit && !env.ELEVENLABS_API_KEY?.trim()) {
      return hit
    }

    // 1. Optional ElevenLabs API override if ELEVENLABS_API_KEY is configured in Environment
    if (env.ELEVENLABS_API_KEY?.trim()) {
      try {
        const elevenVoice = env.ELEVENLABS_VOICE_ID?.trim() || 'JBFqnCBsd6RMkjVDRZzb'
        const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(elevenVoice)}`, {
          method: 'POST',
          signal: AbortSignal.timeout(15_000),
          headers: {
            'xi-api-key': env.ELEVENLABS_API_KEY.trim(),
            'content-type': 'application/json',
            accept: 'audio/mpeg'
          },
          body: JSON.stringify({
            text,
            model_id: 'eleven_turbo_v2_5'
          })
        })
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer())
          if (buf.byteLength > 0) {
            return { audioBase64: buf.toString('base64'), mimeType: 'audio/mpeg', engine: 'elevenlabs' }
          }
        }
      } catch {
        // Fall through to local Kokoro-82M Neural TTS
      }
    }

    // 2. Built-in Realistic Kokoro-82M Local Neural TTS via native Node sidecar / worker
    const workerRes = await this.callWorker<{ audioBase64: string; mimeType: 'audio/wav' }>({
      type: 'synthesize',
      text,
      voiceId,
      speed: 1.07
    })
    const out: VoiceSynthesisResult = {
      audioBase64: workerRes.audioBase64,
      mimeType: workerRes.mimeType,
      engine: 'kokoro-neural'
    }
    this.rememberAudio(cacheKey, out)
    return out
  }

  async transcribePcm16k(pcm16Base64: string): Promise<VoiceTranscriptionResult> {
    const rawBuf = Buffer.from(pcm16Base64, 'base64')
    const sampleCount = Math.floor(rawBuf.byteLength / 2)
    if (sampleCount < 2800) {
      return { text: '', engine: 'silence' }
    }

    const pcmView = new DataView(rawBuf.buffer, rawBuf.byteOffset, sampleCount * 2)
    let sumSq = 0
    for (let i = 0; i < sampleCount; i++) {
      const s = pcmView.getInt16(i * 2, true) / 32768
      sumSq += s * s
    }
    const rms = Math.sqrt(sumSq / sampleCount)
    if (rms < 0.0025) {
      return { text: '', engine: 'silence' }
    }

    const cfg = this.settings.get()
    const env = { ...process.env, ...cfg.extraEnv }
    const openaiProfile = cfg.providers.find((p) => p.id === 'openai' && p.enabled)
    const openaiKey = openaiProfile ? this.settings.effectiveApiKey(openaiProfile).key : null

    const apiTarget = env.WHISPER_API_URL?.trim()
      ? {
          url: env.WHISPER_API_URL.trim(),
          key: env.WHISPER_API_KEY?.trim() || openaiKey || 'local',
          model: env.WHISPER_MODEL?.trim() || 'whisper-1'
        }
      : env.GROQ_API_KEY?.trim()
        ? {
            url: 'https://api.groq.com/openai/v1/audio/transcriptions',
            key: env.GROQ_API_KEY.trim(),
            model: 'whisper-large-v3-turbo'
          }
        : openaiKey && !openaiProfile?.baseUrl
          ? {
              url: 'https://api.openai.com/v1/audio/transcriptions',
              key: openaiKey,
              model: 'whisper-1'
            }
          : null

    if (apiTarget) {
      try {
        const wav = buildWavBufferFromPcm16Mono(rawBuf.subarray(0, sampleCount * 2), 16_000)
        const form = new FormData()
        form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'speech.wav')
        form.append('model', apiTarget.model)
        const res = await fetch(apiTarget.url, {
          method: 'POST',
          signal: AbortSignal.timeout(15_000),
          headers: { Authorization: `Bearer ${apiTarget.key}` },
          body: form
        })
        if (res.ok) {
          const json = (await res.json()) as { text?: string }
          const cleaned = (json.text ?? '').trim()
          if (cleaned && !HALLUCINATED_SILENCE_RE.test(cleaned)) {
            return { text: cleaned, engine: 'whisper-api' }
          }
        }
      } catch {
        // Fall through seamlessly to built-in local ONNX Whisper
      }
    }

    const workerRes = await this.callWorker<{ text: string }>({
      type: 'transcribe',
      pcm16Base64
    })
    const cleaned = (workerRes.text ?? '')
      .replace(/\[(?:BLANK_AUDIO|MUSIC|SILENCE|INAUDIBLE)\]/gi, '')
      .replace(/\s+/g, ' ')
      .trim()

    if (!cleaned || HALLUCINATED_SILENCE_RE.test(cleaned)) {
      return { text: '', engine: 'silence' }
    }
    return { text: cleaned, engine: 'local-whisper' }
  }
}
