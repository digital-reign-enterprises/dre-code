// High-speed background neural Voice Worker for DRE Code:
//  - Realistic Neural TTS: Kokoro-82M (`onnx-community/Kokoro-82M-v1.0-ONNX`) via `kokoro-js`
//  - Local Speech-to-Text: Quantized Whisper (`Xenova/whisper-tiny.en`) via `@huggingface/transformers`
//
// Supports two transports automatically:
//  1. `--stdio` child `node` process (preferred when `node` is on PATH): runs outside Electron's
//     V8 memory cage so native multi-core C++ AVX2 `onnxruntime-node` executes at ~4x WASM speed!
//  2. `node:worker_threads` inside Electron (fallback on machines without standalone `node`):
//     redirects `onnxruntime-node` to `onnxruntime-web/dist/ort.node.min.mjs` (WASM SIMD).

import { existsSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parentPort, workerData } from 'node:worker_threads'

const isStdioMode = process.argv.includes('--stdio')
const stdioIdx = process.argv.indexOf('--stdio')
const cfgCacheDir = isStdioMode ? process.argv[stdioIdx + 1] || '' : workerData?.cacheDir || ''
const cfgAppRoot = isStdioMode ? process.argv[stdioIdx + 2] || '' : workerData?.appRoot || ''

// In `--stdio` mode, keep stdout strictly clean for JSON-RPC responses by routing console logs to stderr.
if (isStdioMode) {
  const writeStderr = (...args) => {
    try {
      process.stderr.write(`${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`)
    } catch {
      // ignore
    }
  }
  console.log = writeStderr
  console.info = writeStderr
  console.warn = writeStderr
  console.table = writeStderr
}

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const requireFromWorker = createRequire(import.meta.url)

function resolveKokoroRoot() {
  const candidates = [
    cfgAppRoot ? join(cfgAppRoot, 'node_modules', 'kokoro-js') : null,
    join(__dirname, '..', 'node_modules', 'kokoro-js')
  ].filter(Boolean)

  for (const dir of candidates) {
    const unpacked = dir.replace('app.asar', 'app.asar.unpacked')
    if (existsSync(join(unpacked, 'package.json'))) return unpacked
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  return dirname(requireFromWorker.resolve('kokoro-js/package.json')).replace('app.asar', 'app.asar.unpacked')
}

const kokoroRoot = resolveKokoroRoot()
const requireFromKokoro = createRequire(join(kokoroRoot, 'package.json'))

function resolveOrtWebDistDir() {
  const candidates = [
    join(kokoroRoot, 'node_modules', 'onnxruntime-web', 'dist'),
    join(kokoroRoot, '..', 'onnxruntime-web', 'dist')
  ]
  for (const dir of candidates) {
    const unpacked = dir.replace('app.asar', 'app.asar.unpacked')
    if (existsSync(join(unpacked, 'ort.node.min.mjs'))) return unpacked
    if (existsSync(join(dir, 'ort.node.min.mjs'))) return dir
  }
  const pkgPath = requireFromKokoro.resolve('onnxruntime-web/package.json').replace('app.asar', 'app.asar.unpacked')
  return join(dirname(pkgPath), 'dist')
}

const isElectron = Boolean(process.versions.electron)
const ortWebDistDir = isElectron ? resolveOrtWebDistDir() : ''
const ortWebEsmUrl = isElectron ? pathToFileURL(join(ortWebDistDir, 'ort.node.min.mjs')).href : ''
const ortWebCjsPath = isElectron ? join(ortWebDistDir, 'ort.node.min.js') : ''

// Always stub `sharp` (Kokoro TTS & Whisper STT only process audio; `sharp` pulls optional native/detect-libc deps).
const origLoad = Module._load
Module._load = function patchedLoad(request, parent, isMain) {
  if (isElectron && request === 'onnxruntime-node') {
    return origLoad.call(this, ortWebCjsPath, parent, isMain)
  }
  if (request === 'sharp') {
    return function sharpStub() {}
  }
  return origLoad.call(this, request, parent, isMain)
}

try {
  const loaderSource = [
    'export async function resolve(specifier, context, nextResolve) {',
    `  if (${isElectron ? 'true' : 'false'} && specifier === 'onnxruntime-node') {`,
    `    return { shortCircuit: true, url: ${JSON.stringify(ortWebEsmUrl)} }`,
    '  }',
    "  if (specifier === 'sharp') {",
    "    return { shortCircuit: true, url: 'data:text/javascript,export default function sharpStub() {}' }",
    '  }',
    '  return nextResolve(specifier, context)',
    '}'
  ].join('\n')
  Module.register(`data:text/javascript,${encodeURIComponent(loaderSource)}`)
} catch {
  // Older Node runtimes without Module.register fall back cleanly via VoiceService.
}

let kokoroPromise = null
let whisperPromise = null

function resolveTransformersModuleUrl() {
  const candidates = [
    join(kokoroRoot, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs'),
    join(kokoroRoot, '..', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs')
  ]
  for (const file of candidates) {
    const unpacked = file.replace('app.asar', 'app.asar.unpacked')
    if (existsSync(unpacked)) return pathToFileURL(unpacked).href
    if (existsSync(file)) return pathToFileURL(file).href
  }
  return '@huggingface/transformers'
}

function configureTransformersEnv(tfEnv, modelSubpath) {
  if (!tfEnv) return
  if (process.versions.electron && tfEnv.backends?.onnx?.wasm) {
    const ortWebDistDir = resolveOrtWebDistDir()
    tfEnv.backends.onnx.wasm.wasmPaths = pathToFileURL(
      ortWebDistDir.endsWith('/') || ortWebDistDir.endsWith('\\') ? ortWebDistDir : `${ortWebDistDir}/`
    ).href
  }
  tfEnv.allowLocalModels = true
  tfEnv.allowRemoteModels = true

  const bundledCache = join(kokoroRoot, 'node_modules', '@huggingface', 'transformers', '.cache')
  const topCache = join(kokoroRoot, '..', '@huggingface', 'transformers', '.cache')
  if (modelSubpath && existsSync(join(bundledCache, modelSubpath))) {
    tfEnv.cacheDir = bundledCache
  } else if (modelSubpath && existsSync(join(topCache, modelSubpath))) {
    tfEnv.cacheDir = topCache
  } else if (cfgCacheDir) {
    tfEnv.cacheDir = cfgCacheDir
  }
}

async function getKokoro() {
  if (!kokoroPromise) {
    kokoroPromise = (async () => {
      const tfMod = await import(resolveTransformersModuleUrl())
      configureTransformersEnv(tfMod.env, join('onnx-community', 'Kokoro-82M-v1.0-ONNX'))

      const kokoroEntryUrl = pathToFileURL(join(kokoroRoot, 'dist', 'kokoro.js')).href
      const { KokoroTTS, env: kokoroEnv } = await import(kokoroEntryUrl)
      if (process.versions.electron) {
        const ortWebDistDir = resolveOrtWebDistDir()
        kokoroEnv.wasmPaths = pathToFileURL(
          ortWebDistDir.endsWith('/') || ortWebDistDir.endsWith('\\') ? ortWebDistDir : `${ortWebDistDir}/`
        ).href
      }

      const instance = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
        dtype: 'q8',
        device: 'cpu'
      })
      // Pre-allocate ONNX memory arena & initialize eSpeak-NG WASM phonemizer once
      await instance.generate('Hi.', { voice: 'af_heart', speed: 1.1 }).catch(() => {})
      return instance
    })().catch((err) => {
      kokoroPromise = null
      throw err
    })
  }
  return kokoroPromise
}

async function getWhisper() {
  if (!whisperPromise) {
    whisperPromise = (async () => {
      const tfMod = await import(resolveTransformersModuleUrl())
      configureTransformersEnv(tfMod.env, join('Xenova', 'whisper-tiny.en'))
      return tfMod.pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny.en', {
        dtype: 'q8',
        device: 'cpu'
      })
    })().catch((err) => {
      whisperPromise = null
      throw err
    })
  }
  return whisperPromise
}

function sendReply(payload) {
  if (isStdioMode) {
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  } else {
    parentPort?.postMessage(payload)
  }
}

let queue = Promise.resolve()

function handleIncomingMessage(msg) {
  if (!msg || typeof msg.id !== 'number') return

  queue = queue
    .then(async () => {
      if (msg.type === 'warmup') {
        await getKokoro()
        if (msg.includeWhisper) {
          await getWhisper().catch(() => {})
        }
        sendReply({
          id: msg.id,
          ok: true,
          result: { backend: process.versions.electron ? 'wasm' : 'native-onnx' }
        })
        return
      }

      if (msg.type === 'synthesize') {
        const tts = await getKokoro()
        const generated = await tts.generate(msg.text, {
          voice: msg.voiceId || 'af_heart',
          speed: typeof msg.speed === 'number' ? msg.speed : 1.07
        })
        const wavBuffer = Buffer.from(generated.toWav())
        sendReply({
          id: msg.id,
          ok: true,
          result: {
            audioBase64: wavBuffer.toString('base64'),
            mimeType: 'audio/wav'
          }
        })
        return
      }

      if (msg.type === 'transcribe') {
        const transcriber = await getWhisper()
        let floats
        if (typeof msg.pcm16Base64 === 'string') {
          const rawBuf = Buffer.from(msg.pcm16Base64, 'base64')
          const sampleCount = Math.floor(rawBuf.byteLength / 2)
          const pcmView = new DataView(rawBuf.buffer, rawBuf.byteOffset, sampleCount * 2)
          floats = new Float32Array(sampleCount)
          for (let i = 0; i < sampleCount; i++) {
            floats[i] = pcmView.getInt16(i * 2, true) / 32768
          }
        } else {
          floats = msg.floats instanceof Float32Array ? msg.floats : new Float32Array(msg.floats)
        }
        const output = await transcriber(floats, {
          chunk_length_s: 30,
          stride_length_s: 5
        })
        const rawText = Array.isArray(output) ? (output[0]?.text ?? '') : (output?.text ?? '')
        sendReply({
          id: msg.id,
          ok: true,
          result: { text: rawText }
        })
        return
      }

      throw new Error(`Unknown voice worker message type: ${String(msg.type)}`)
    })
    .catch((err) => {
      sendReply({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      })
    })
}

if (isStdioMode) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      handleIncomingMessage(JSON.parse(trimmed))
    } catch {
      // ignore malformed frame
    }
  })
  process.stdin.on('end', () => process.exit(0))
} else {
  parentPort?.on('message', handleIncomingMessage)
}
