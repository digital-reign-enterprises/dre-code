import {
  ArrowUp,
  AtSign,
  AudioLines,
  Blocks,
  BookMarked,
  ChevronDown,
  Cpu,
  Crosshair,
  FileText,
  Folder,
  Gauge,
  Globe,
  Layers,
  Mic,
  Paperclip,
  Plus,
  ShieldCheck,
  Square,
  SquareSlash,
  Volume2,
  X
} from 'lucide-react'
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent
} from 'react'
import {
  VOICE_PRESETS,
  type ContextFileAttachment,
  type EffortLevel,
  type ImageAttachment,
  type ImageMediaType,
  type ModelInfo,
  type SlashCommand,
  type VoiceId
} from '@shared/types'
import { invoke } from '../../lib/api'
import { bytes, cost, tokens } from '../../lib/format'
import { EFFORT_LABELS, modeLabel, modeOptions } from '../../lib/modes'
import {
  createLiveSpeechStream,
  speakTextAloud,
  startMicrophoneCapture,
  stopSpeaking,
  warmupVoiceEngine,
  type ActiveVoiceCapture,
  type LiveSpeechStreamSession
} from '../../lib/voice'
import { folderName, useApp, useSession } from '../../store/app'
import { Button, IconButton, Spinner } from '../../ui/Button'
import { Menu, type MenuEntry } from '../../ui/Menu'
import './Composer.css'

const IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
const MAX_IMAGES = 8
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_TEXT_FILE_BYTES = 512 * 1024
const ALL_EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

const DEFAULT_SLASH_COMMANDS: SlashCommand[] = [
  { name: 'search', description: 'Search the live web and ground the response in current sources' },
  { name: 'map', description: 'Show the compact Workspace Repo Map injected for this session' },
  { name: 'review', description: 'Review uncommitted git changes or specified files' },
  { name: 'test', description: 'Run the project test suite and diagnose any failures' },
  { name: 'fix', description: 'Diagnose and fix an error, failing test, or build issue' },
  { name: 'commit', description: 'Audit changes, draft a commit message, and commit' },
  { name: 'skills', description: 'List discovered .dre/skills/ and slash commands' },
  { name: 'compact', description: 'Summarise earlier turns to free up context window space' },
  { name: 'clear', description: 'Clear earlier conversation context' },
  { name: 'plan', description: 'Switch to Plan mode and draft an implementation plan first' },
  { name: 'ask', description: 'Ask clarifying questions before making changes' }
]

interface PendingImage extends ImageAttachment {
  key: number
  previewUrl: string
}

interface PendingTextFile extends ContextFileAttachment {
  key: number
  size: number
}

interface Suggestion {
  value: string
  label: string
  hint?: string
}

let attachmentCounter = 0

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result)
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file.'))
    reader.readAsDataURL(file)
  })
}

function modelHint(model: ModelInfo): string {
  if (model.description) return model.description
  const tags: string[] = []
  if (model.supportsReasoning) tags.push('Reasoning')
  if (model.supportsImages) tags.push('Vision')
  if (model.contextWindow > 0) tags.push(`${tokens(model.contextWindow)} ctx`)
  return tags.join(' · ')
}

export function Composer({ sessionId }: { sessionId: string }) {
  const session = useSession(sessionId)
  const draft = useApp((state) => state.drafts[sessionId] ?? '')
  const setDraft = useApp((state) => state.setDraft)
  const send = useApp((state) => state.send)
  const interrupt = useApp((state) => state.interrupt)
  const setPermissionMode = useApp((state) => state.setPermissionMode)
  const setModel = useApp((state) => state.setModel)
  const setEffort = useApp((state) => state.setEffort)
  const toast = useApp((state) => state.toast)
  const sendWithEnter = useApp((state) => state.settings.sendWithEnter)
  const allowBypass = useApp((state) => state.settings.allowBypassMode)
  const webSearchEnabled = useApp((state) => state.settings.webSearchEnabled)
  const voiceMode = useApp((state) => state.settings.voiceMode)
  const voiceId = useApp((state) => state.settings.voiceId)
  const contextWindowOverride = useApp((state) => state.settings.contextWindowOverride)
  const mcpClients = useApp((state) => state.mcp?.clientServers ?? [])
  const transcriptItems = useApp((state) => state.views[sessionId]?.transcript.items ?? [])
  const updateSettings = useApp((state) => state.updateSettings)
  const updateSession = useApp((state) => state.updateSession)
  const openSettings = useApp((state) => state.openSettings)
  const openPromptLibrary = useApp((state) => state.openPromptLibrary)
  const promptTemplateCount = useApp((state) => state.settings.promptTemplates.length)
  const setUi = useApp((state) => state.setUi)
  const focusTick = useApp((state) => state.ui.focusComposerTick)
  const capabilities = useApp((state) => state.views[sessionId]?.capabilities ?? null)
  const globalModels = useApp((state) => state.models)
  const queuedAttachments = useApp((state) => state.queuedAttachments[sessionId])
  const drainComposerAttachments = useApp((state) => state.drainComposerAttachments)

  const [images, setImages] = useState<PendingImage[]>([])
  const [textFiles, setTextFiles] = useState<PendingTextFile[]>([])
  const [contextUrls, setContextUrls] = useState<string[]>([])
  const [urlBarOpen, setUrlBarOpen] = useState(false)
  const [urlDraft, setUrlDraft] = useState('')
  const [caret, setCaret] = useState(0)
  const [highlight, setHighlight] = useState(0)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [mentions, setMentions] = useState<{ query: string; paths: string[] }>({ query: '', paths: [] })
  const [dragging, setDragging] = useState(false)
  const [sending, setSending] = useState(false)

  // Voice recording & TTS state
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [micLevel, setMicLevel] = useState(0)
  const [synthesizing, setSynthesizing] = useState(false)
  const [speaking, setSpeaking] = useState(false)

  const textarea = useRef<HTMLTextAreaElement>(null)
  const urlInputRef = useRef<HTMLInputElement>(null)
  const pendingCaret = useRef<number | null>(null)
  const imagesRef = useRef(images)
  imagesRef.current = images
  const activeCaptureRef = useRef<ActiveVoiceCapture | null>(null)
  const liveSpeechStreamRef = useRef<LiveSpeechStreamSession | null>(null)
  const seenSpokenIdsRef = useRef<Set<string>>(new Set())

  // ------------------------------------------------------------ suggestions

  const slashQuery = /^\/([^\s]*)$/.exec(draft)?.[1] ?? null
  const mentionMatch = /(^|\s)@([^\s@]*)$/.exec(draft.slice(0, caret))
  const mentionQuery = slashQuery === null && mentionMatch ? mentionMatch[2] : null

  useEffect(() => {
    if (mentionQuery === null) return
    let live = true
    const timer = setTimeout(() => {
      invoke('fs.searchFiles', sessionId, mentionQuery, 20)
        .then((paths) => {
          if (live) setMentions({ query: mentionQuery, paths })
        })
        .catch(() => {})
    }, 150)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [mentionQuery, sessionId])

  const availableCommands = capabilities?.commands.length ? capabilities.commands : DEFAULT_SLASH_COMMANDS

  const suggestion = useMemo((): { key: string; kind: 'slash' | 'mention'; items: Suggestion[] } | null => {
    if (slashQuery !== null) {
      const prefix = slashQuery.toLowerCase()
      const items = availableCommands
        .filter((command) => command.name.toLowerCase().startsWith(prefix))
        .slice(0, 12)
        .map((command) => ({ value: command.name, label: `/${command.name}`, hint: command.description }))
      const key = `slash:${slashQuery}`
      return items.length > 0 && dismissed !== key ? { key, kind: 'slash', items } : null
    }
    if (mentionQuery !== null && mentions.query === mentionQuery) {
      const items = mentions.paths.map((path) => ({ value: path, label: path }))
      const key = `mention:${mentionQuery}`
      return items.length > 0 && dismissed !== key ? { key, kind: 'mention', items } : null
    }
    return null
  }, [slashQuery, mentionQuery, mentions, availableCommands, dismissed])

  const suggestionKey = suggestion?.key ?? null
  useEffect(() => setHighlight(0), [suggestionKey])

  const applySuggestion = (choice: Suggestion): void => {
    if (!suggestion) return
    if (suggestion.kind === 'slash') {
      const next = `/${choice.value} `
      pendingCaret.current = next.length
      setDraft(sessionId, next)
      return
    }
    const start = caret - (mentionQuery?.length ?? 0) - 1
    const next = `${draft.slice(0, start)}${choice.value} ${draft.slice(caret)}`
    pendingCaret.current = start + choice.value.length + 1
    setDraft(sessionId, next)
  }

  // ------------------------------------------------------------ textarea & cleanup

  useLayoutEffect(() => {
    const el = textarea.current
    if (!el) return
    el.style.height = 'auto'
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 20
    const max = lineHeight * 12 + 14
    el.style.height = `${Math.min(el.scrollHeight, max)}px`
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden'
    if (pendingCaret.current !== null) {
      const position = pendingCaret.current
      pendingCaret.current = null
      el.setSelectionRange(position, position)
      setCaret(position)
    }
  }, [draft])

  useEffect(() => {
    textarea.current?.focus()
  }, [focusTick])

  useEffect(() => {
    if (!queuedAttachments || queuedAttachments.length === 0) return
    const items = drainComposerAttachments(sessionId)
    if (items.length === 0) return

    const addedImages: PendingImage[] = []
    const addedFiles: PendingTextFile[] = []
    for (const item of items) {
      if (item.kind === 'image' && item.image) {
        if (imagesRef.current.length + addedImages.length >= MAX_IMAGES) {
          toast(`At most ${MAX_IMAGES} images can go with one message.`, 'error')
          continue
        }
        addedImages.push({
          key: ++attachmentCounter,
          name: item.image.name,
          mediaType: item.image.mediaType,
          dataBase64: item.image.dataBase64,
          previewUrl: `data:${item.image.mediaType};base64,${item.image.dataBase64}`
        })
      } else if (item.kind === 'contextFile' && item.contextFile) {
        addedFiles.push({
          key: ++attachmentCounter,
          name: item.contextFile.name,
          path: item.contextFile.path,
          content: item.contextFile.content,
          size: item.contextFile.size
        })
      }
    }

    if (addedImages.length > 0) {
      setImages((prev) => [...prev, ...addedImages].slice(0, MAX_IMAGES))
    }
    if (addedFiles.length > 0) {
      setTextFiles((prev) => {
        const next = [...prev]
        for (const f of addedFiles) {
          if (!next.some((existing) => existing.name === f.name && existing.content === f.content)) {
            next.push(f)
          }
        }
        return next.slice(0, 12)
      })
    }
  }, [queuedAttachments, drainComposerAttachments, sessionId, toast])

  useEffect(() => {
    if (urlBarOpen) urlInputRef.current?.focus()
  }, [urlBarOpen])

  useEffect(
    () => () => {
      for (const image of imagesRef.current) URL.revokeObjectURL(image.previewUrl)
      activeCaptureRef.current?.cancel()
      liveSpeechStreamRef.current?.cancel()
      stopSpeaking()
    },
    []
  )

  // Snapshot existing finished messages when switching sessions or turning on Voice Mode
  // so we never unexpectedly read old history aloud — only live incoming replies!
  useEffect(() => {
    if (voiceMode) warmupVoiceEngine()
    for (const item of transcriptItems) {
      if (item.kind === 'text' && !item.streaming) {
        seenSpokenIdsRef.current.add(item.id)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, voiceMode])

  // Stream AI replies aloud sentence-by-sentence WHILE tokens arrive when Voice Mode is active!
  useEffect(() => {
    if (!voiceMode) return

    for (let i = transcriptItems.length - 1; i >= 0; i--) {
      const item = transcriptItems[i]
      if (item.kind === 'user') break
      if (item.kind === 'text' && item.text.trim()) {
        if (seenSpokenIdsRef.current.has(item.id)) break

        if (!liveSpeechStreamRef.current || liveSpeechStreamRef.current.itemId !== item.id) {
          liveSpeechStreamRef.current = createLiveSpeechStream({
            itemId: item.id,
            onSynthesizingChange: setSynthesizing,
            onSpeakingChange: setSpeaking,
            onError: (msg) => toast(`Voice output failed: ${msg}`, 'error')
          })
        }

        liveSpeechStreamRef.current.pushMarkdown(item.text, item.streaming)

        if (!item.streaming) {
          seenSpokenIdsRef.current.add(item.id)
          liveSpeechStreamRef.current = null
        }
        break
      }
    }
  }, [voiceMode, transcriptItems, toast])

  const syncCaret = (): void => setCaret(textarea.current?.selectionStart ?? 0)

  const submitText = async (overrideText?: string): Promise<void> => {
    if (sending) return
    const text = overrideText !== undefined ? overrideText : draft
    if (!text.trim() && images.length === 0 && textFiles.length === 0 && contextUrls.length === 0) return
    liveSpeechStreamRef.current?.cancel()
    liveSpeechStreamRef.current = null
    stopSpeaking()
    setSynthesizing(false)
    setSpeaking(false)
    setSending(true)
    const sentImages = images
    const sentFiles = textFiles
    const sentUrls = contextUrls
    const ok = await send(sessionId, {
      text,
      images: sentImages.map(({ name, mediaType, dataBase64 }) => ({ name, mediaType, dataBase64 })),
      contextFiles: sentFiles.map(({ name, path, content }) => ({ name, path, content })),
      contextUrls: sentUrls
    })
    setSending(false)
    if (!ok) return
    if (overrideText === undefined && (useApp.getState().drafts[sessionId] ?? '') === text) {
      setDraft(sessionId, '')
    }
    const sentImgKeys = new Set(sentImages.map((image) => image.key))
    for (const image of sentImages) URL.revokeObjectURL(image.previewUrl)
    setImages((previous) => previous.filter((image) => !sentImgKeys.has(image.key)))
    const sentFileKeys = new Set(sentFiles.map((f) => f.key))
    setTextFiles((previous) => previous.filter((f) => !sentFileKeys.has(f.key)))
    setContextUrls((previous) => previous.filter((u) => !sentUrls.includes(u)))
    setDismissed(null)
    textarea.current?.focus()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (suggestion) {
      const count = suggestion.items.length
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setHighlight((value) => (value + 1) % count)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setHighlight((value) => (value - 1 + count) % count)
        return
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey)) {
        event.preventDefault()
        applySuggestion(suggestion.items[Math.min(highlight, count - 1)])
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setDismissed(suggestion.key)
        return
      }
    }
    if (event.key === 'Enter') {
      const modified = event.ctrlKey || event.metaKey
      const sends = sendWithEnter ? modified || !event.shiftKey : modified
      if (sends) {
        event.preventDefault()
        void submitText()
      }
    }
  }

  // ------------------------------------------------------------ Add Context actions (+ menu, drag/drop, paste)

  const pickFilesFromDisk = async (): Promise<void> => {
    const picked = await invoke('app.pickFiles').catch(() => [])
    if (picked.length === 0) return

    const newImages: PendingImage[] = []
    const newTextFiles: PendingTextFile[] = []

    for (const item of picked) {
      if (item.kind === 'image' && item.mediaType && item.dataBase64) {
        if (imagesRef.current.length + newImages.length >= MAX_IMAGES) {
          toast(`At most ${MAX_IMAGES} images can go with one message.`, 'error')
          continue
        }
        newImages.push({
          key: ++attachmentCounter,
          name: item.name,
          mediaType: item.mediaType,
          dataBase64: item.dataBase64,
          previewUrl: `data:${item.mediaType};base64,${item.dataBase64}`
        })
      } else if (item.kind === 'text' && typeof item.text === 'string') {
        newTextFiles.push({
          key: ++attachmentCounter,
          name: item.name,
          path: item.path,
          content: item.text,
          size: item.size
        })
      } else if (item.kind === 'too_large') {
        toast(`${item.name} is too large (${bytes(item.size)}). Attach its folder instead so the agent can read sections.`, 'error')
      } else {
        toast(`${item.name} is a binary file and cannot be attached as text.`, 'error')
      }
    }

    if (newImages.length > 0) setImages((prev) => [...prev, ...newImages].slice(0, MAX_IMAGES))
    if (newTextFiles.length > 0) setTextFiles((prev) => [...prev, ...newTextFiles].slice(0, 12))
  }

  const pickFoldersFromDisk = async (): Promise<void> => {
    if (!session) return
    const picked = await invoke('app.pickDirectories').catch(() => [])
    if (picked.length === 0) return
    const existing = new Set([session.cwd.toLowerCase(), ...(session.additionalDirs ?? []).map((d) => d.toLowerCase())])
    const toAdd = picked.filter((dir) => {
      const k = dir.toLowerCase()
      if (existing.has(k)) return false
      existing.add(k)
      return true
    })
    if (toAdd.length === 0) {
      toast('Selected folder is already in this session.')
      return
    }
    await updateSession(sessionId, { additionalDirs: [...(session.additionalDirs ?? []), ...toAdd] })
    setUi({ rightPane: 'files' })
    toast(toAdd.length === 1 ? `Added folder ${folderName(toAdd[0])}` : `Added ${toAdd.length} folders to session`)
  }

  const triggerMentionPicker = (): void => {
    const prefix = draft && !draft.endsWith(' ') && !draft.endsWith('\n') ? `${draft} @` : `${draft}@`
    pendingCaret.current = prefix.length
    setDismissed(null)
    setDraft(sessionId, prefix)
    textarea.current?.focus()
  }

  const triggerActionsPicker = (): void => {
    pendingCaret.current = 1
    setDismissed(null)
    setDraft(sessionId, '/')
    textarea.current?.focus()
  }

  const addUrlChip = (): void => {
    const raw = urlDraft.trim()
    if (!raw) return
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    try {
      const parsed = new URL(normalized)
      const href = parsed.toString()
      setContextUrls((prev) => (prev.includes(href) ? prev : [...prev, href].slice(0, 6)))
      if (!webSearchEnabled) void updateSettings({ webSearchEnabled: true })
      setUrlDraft('')
      setUrlBarOpen(false)
      textarea.current?.focus()
    } catch {
      toast('Enter a valid website address, e.g. example.com', 'error')
    }
  }

  const addDroppedOrPastedFiles = async (files: File[]): Promise<void> => {
    const acceptedImages: PendingImage[] = []
    const acceptedTexts: PendingTextFile[] = []

    for (const file of files) {
      if (IMAGE_TYPES.includes(file.type)) {
        if (file.size > MAX_IMAGE_BYTES) {
          toast(`${file.name || 'That image'} is larger than 8 MB.`, 'error')
          continue
        }
        if (imagesRef.current.length + acceptedImages.length >= MAX_IMAGES) {
          toast(`At most ${MAX_IMAGES} images can go with one message.`, 'error')
          continue
        }
        try {
          acceptedImages.push({
            key: ++attachmentCounter,
            name: file.name || 'pasted image',
            mediaType: file.type as ImageMediaType,
            dataBase64: await readAsBase64(file),
            previewUrl: URL.createObjectURL(file)
          })
        } catch {
          toast(`Could not read ${file.name || 'that image'}.`, 'error')
        }
        continue
      }

      if (file.size <= MAX_TEXT_FILE_BYTES) {
        try {
          const content = await file.text()
          if (!content.includes('\0')) {
            acceptedTexts.push({
              key: ++attachmentCounter,
              name: file.name || 'attached.txt',
              content,
              size: file.size
            })
            continue
          }
        } catch {
          // fall through
        }
      }
      toast(`${file.name || 'That file'} could not be attached directly (larger than 512 KB or binary).`, 'error')
    }

    if (acceptedImages.length > 0) setImages((previous) => [...previous, ...acceptedImages].slice(0, MAX_IMAGES))
    if (acceptedTexts.length > 0) setTextFiles((previous) => [...previous, ...acceptedTexts].slice(0, 12))
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = [...event.clipboardData.files]
    if (files.length === 0) return
    if (!event.clipboardData.getData('text/plain')) event.preventDefault()
    void addDroppedOrPastedFiles(files)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    setDragging(false)
    void addDroppedOrPastedFiles([...event.dataTransfer.files])
  }

  const removeImage = (key: number): void => {
    setImages((previous) => {
      const gone = previous.find((image) => image.key === key)
      if (gone && gone.previewUrl.startsWith('blob:')) URL.revokeObjectURL(gone.previewUrl)
      return previous.filter((image) => image.key !== key)
    })
  }

  // ------------------------------------------------------------ Voice dictation & Voice Mode

  const finishVoiceCapture = async (): Promise<void> => {
    const capture = activeCaptureRef.current
    if (!capture) return
    activeCaptureRef.current = null
    setRecording(false)
    setMicLevel(0)
    setTranscribing(true)
    try {
      const res = await capture.stopAndTranscribe()
      const spoken = res.text.trim()
      if (!spoken) {
        toast('No speech detected. Try speaking closer to your microphone.')
        return
      }
      const latestVoiceMode = useApp.getState().settings.voiceMode
      if (latestVoiceMode) {
        await submitText(draft.trim() ? `${draft.trim()} ${spoken}` : spoken)
        if (draft.trim()) setDraft(sessionId, '')
      } else {
        const next = draft.trim() ? `${draft.trim()} ${spoken}` : spoken
        pendingCaret.current = next.length
        setDraft(sessionId, next)
        textarea.current?.focus()
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Voice transcription failed.', 'error')
    } finally {
      setTranscribing(false)
    }
  }

  const toggleMicRecording = async (): Promise<void> => {
    if (transcribing) return
    if (recording) {
      await finishVoiceCapture()
      return
    }
    liveSpeechStreamRef.current?.cancel()
    liveSpeechStreamRef.current = null
    stopSpeaking()
    setSynthesizing(false)
    setSpeaking(false)
    try {
      const capture = await startMicrophoneCapture({
        autoStopOnSilence: true,
        onLevel: (lvl) => setMicLevel(lvl),
        onAutoStop: () => {
          void finishVoiceCapture()
        }
      })
      activeCaptureRef.current = capture
      setRecording(true)
    } catch {
      toast('Could not access microphone. Check your OS microphone permissions.', 'error')
    }
  }

  const toggleVoiceMode = (): void => {
    const next = !voiceMode
    if (!next) {
      liveSpeechStreamRef.current?.cancel()
      liveSpeechStreamRef.current = null
      stopSpeaking()
      setSynthesizing(false)
      setSpeaking(false)
    } else {
      warmupVoiceEngine()
    }
    void updateSettings({ voiceMode: next })
    if (next && !recording && !transcribing) {
      toast('Voice mode active — click the mic to speak, and replies will stream aloud live.')
    }
  }

  const selectVoiceCharacter = (id: VoiceId, label: string): void => {
    void updateSettings({ voiceId: id, voiceMode: true })
    setSynthesizing(true)
    setSpeaking(true)
    const ok = speakTextAloud(
      `Hi, I'm ${label}. Voice mode is ready.`,
      {
        onStart: () => setSynthesizing(false),
        onEnd: () => {
          setSynthesizing(false)
          setSpeaking(false)
        },
        onError: (msg) => {
          setSynthesizing(false)
          setSpeaking(false)
          toast(`Voice preview failed: ${msg}`, 'error')
        }
      },
      id
    )
    if (!ok) {
      setSynthesizing(false)
      setSpeaking(false)
    }
  }

  const activeVoicePreset = VOICE_PRESETS.find((v) => v.id === voiceId) ?? VOICE_PRESETS[0]
  const voiceMenuItems: MenuEntry[] = [
    { heading: 'Realistic Neural Voice (Kokoro)' },
    {
      id: 'toggle-voice',
      label: voiceMode ? 'Turn off Hands-Free Voice Mode' : 'Enable Hands-Free Voice Mode',
      hint: 'Auto-sends spoken prompts & reads replies aloud',
      checked: voiceMode,
      onSelect: toggleVoiceMode
    },
    { separator: true },
    { heading: 'Choose Voice Character' },
    ...VOICE_PRESETS.map((preset) => ({
      id: preset.id,
      label: preset.label,
      hint: preset.hint,
      checked: voiceId === preset.id,
      onSelect: () => selectVoiceCharacter(preset.id, preset.label)
    }))
  ]

  // ------------------------------------------------------------ toolbar menus

  if (!session) return null
  const busy = session.status === 'running' || session.status === 'awaiting_input'
  const models = capabilities?.models.length ? capabilities.models : globalModels
  const currentModel = models.find((m) => m.value === session.model || m.modelId === session.model)
  const modelLabel = session.model ? (currentModel?.displayName ?? session.model) : 'Auto model'
  const efforts: EffortLevel[] = currentModel?.supportsReasoning === false ? [] : ALL_EFFORTS
  const extraDirs = session.additionalDirs ?? []
  const connectedMcpCount = mcpClients.filter((s) => s.status === 'connected').length

  const addContextItems: MenuEntry[] = [
    { heading: 'Add Context' },
    {
      id: 'ctx-files',
      label: 'Files',
      icon: <Paperclip size={14} />,
      onSelect: () => void pickFilesFromDisk()
    },
    {
      id: 'ctx-folder',
      label: 'Folder',
      icon: <Folder size={14} />,
      onSelect: () => void pickFoldersFromDisk()
    },
    {
      id: 'ctx-mentions',
      label: 'Mentions',
      icon: <AtSign size={14} />,
      onSelect: triggerMentionPicker
    },
    {
      id: 'ctx-actions',
      label: 'Actions',
      icon: <SquareSlash size={14} />,
      onSelect: triggerActionsPicker
    },
    {
      id: 'ctx-templates',
      label: 'Prompt Library',
      icon: <BookMarked size={14} />,
      actionLabel: `${promptTemplateCount} saved`,
      onSelect: openPromptLibrary
    },
    {
      id: 'ctx-browser',
      label: 'Browser',
      icon: <Globe size={14} />,
      onSelect: () => setUrlBarOpen((v) => !v)
    },
    {
      id: 'ctx-connectors',
      label: 'Connectors',
      icon: <Blocks size={14} />,
      actionLabel: connectedMcpCount > 0 ? `${connectedMcpCount} ready` : 'Set up',
      onSelect: () => openSettings('mcp')
    }
  ]

  const modeItems: MenuEntry[] = [
    { heading: 'Approval mode' },
    ...modeOptions(allowBypass).map((mode) => ({
      id: mode.id,
      label: mode.label,
      hint: mode.hint,
      checked: session.permissionMode === mode.id,
      onSelect: () => void setPermissionMode(sessionId, mode.id)
    }))
  ]

  const groupedModels = new Map<string, ModelInfo[]>()
  for (const m of models) {
    if (m.value === 'default') continue
    const group = groupedModels.get(m.providerName) ?? []
    group.push(m)
    groupedModels.set(m.providerName, group)
  }

  const modelItems: MenuEntry[] = [
    {
      id: '__default',
      label: 'Auto (Default provider)',
      hint: 'Picks your configured default model or first ready provider',
      checked: session.model === null,
      onSelect: () => void setModel(sessionId, null)
    }
  ]
  for (const [providerName, list] of groupedModels.entries()) {
    modelItems.push({ separator: true }, { heading: providerName })
    for (const m of list) {
      modelItems.push({
        id: m.value,
        label: m.displayName,
        hint: modelHint(m),
        checked: session.model === m.value || session.model === m.modelId,
        onSelect: () => void setModel(sessionId, m.value)
      })
    }
  }
  if (models.length === 0) {
    modelItems.push({ id: '__wait', label: 'Configure a provider in Settings > Providers', disabled: true, onSelect: () => {} })
  }

  const effortItems: MenuEntry[] = [
    { heading: 'Reasoning effort' },
    {
      id: '__default',
      label: 'Model default',
      checked: session.effort === null,
      onSelect: () => void setEffort(sessionId, null)
    },
    ...efforts.map((level) => ({
      id: level,
      label: EFFORT_LABELS[level],
      checked: session.effort === level,
      onSelect: () => void setEffort(sessionId, level)
    }))
  ]

  const CONTEXT_PRESETS: { value: number | null; label: string; hint: string }[] = [
    { value: null, label: 'Auto (Detected)', hint: 'Uses live loaded context length from LM Studio / Ollama or model default' },
    { value: 8192, label: '8K tokens', hint: 'Standard local 8,192 context window' },
    { value: 16384, label: '16K tokens', hint: 'Recommended medium context window' },
    { value: 32768, label: '32K tokens', hint: 'Large local / cloud context window' },
    { value: 65536, label: '64K tokens', hint: 'Extended multi-file context window' },
    { value: 131072, label: '128K tokens', hint: 'Full long-context window' }
  ]

  const contextItems: MenuEntry[] = [
    { heading: 'Context window budget' },
    ...CONTEXT_PRESETS.map((preset) => ({
      id: String(preset.value ?? 'auto'),
      label: preset.label,
      hint: preset.hint,
      checked: contextWindowOverride === preset.value,
      onSelect: () => void updateSettings({ contextWindowOverride: preset.value })
    }))
  ]

  const stats = session.stats
  const effectiveCtxWin = contextWindowOverride ?? stats.contextWindow
  const contextPct =
    stats.contextTokens && effectiveCtxWin ? Math.min(100, Math.round((stats.contextTokens / effectiveCtxWin) * 100)) : null
  const ctxBadgeLabel = contextWindowOverride ? `${Math.round(contextWindowOverride / 1024)}K` : 'Auto ctx'
  const hasAttachments = images.length > 0 || textFiles.length > 0 || contextUrls.length > 0
  const canSend = (draft.trim().length > 0 || hasAttachments) && !sending

  return (
    <div className="composer">
      <div
        className={dragging ? 'composer__box is-dragging' : 'composer__box'}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) {
            event.preventDefault()
            setDragging(true)
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
        }}
        onDrop={onDrop}
      >
        {suggestion ? (
          <div className="composer__suggest" role="listbox" aria-label={suggestion.kind === 'slash' ? 'Commands' : 'Files'}>
            {suggestion.items.map((item, index) => (
              <button
                key={item.value}
                type="button"
                role="option"
                aria-selected={index === highlight}
                className={index === highlight ? 'menu__item is-highlighted' : 'menu__item'}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setHighlight(index)}
                onClick={() => applySuggestion(item)}
              >
                <span className="menu__item-text">
                  <span className={suggestion.kind === 'mention' ? 'truncate mono' : 'truncate'}>{item.label}</span>
                  {item.hint ? <span className="menu__item-hint truncate">{item.hint}</span> : null}
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {urlBarOpen ? (
          <div className="composer__urlbar">
            <Globe size={14} className="muted" />
            <input
              ref={urlInputRef}
              className="input composer__url-input"
              placeholder="Attach website URL to inspect (e.g. example.com)…"
              value={urlDraft}
              onChange={(event) => setUrlDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  addUrlChip()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  setUrlBarOpen(false)
                }
              }}
            />
            <Button size="sm" variant="primary" disabled={!urlDraft.trim()} onClick={addUrlChip}>
              Attach
            </Button>
            <IconButton label="Close URL bar" size="sm" onClick={() => setUrlBarOpen(false)}>
              <X size={13} />
            </IconButton>
          </div>
        ) : null}

        {extraDirs.length > 0 || textFiles.length > 0 || contextUrls.length > 0 ? (
          <div className="composer__chips">
            {extraDirs.map((dir) => (
              <span key={dir} className="composer__ctx-pill" title={dir}>
                <Folder size={12} />
                <span className="truncate">{folderName(dir)}</span>
                <button
                  type="button"
                  className="composer__ctx-remove"
                  aria-label={`Remove folder ${folderName(dir)}`}
                  onClick={() =>
                    void updateSession(sessionId, { additionalDirs: extraDirs.filter((d) => d !== dir) })
                  }
                >
                  <X size={11} />
                </button>
              </span>
            ))}
            {textFiles.map((file) => {
              const isElement = file.name.startsWith('Element: ')
              return (
                <span
                  key={file.key}
                  className={isElement ? 'composer__ctx-pill composer__ctx-pill--element' : 'composer__ctx-pill'}
                  title={`${file.path ?? file.name} (${bytes(file.size)})`}
                >
                  {isElement ? <Crosshair size={12} /> : <FileText size={12} />}
                  <span className="truncate">{file.name}</span>
                  <button
                    type="button"
                    className="composer__ctx-remove"
                    aria-label={`Remove ${file.name}`}
                    onClick={() => setTextFiles((prev) => prev.filter((f) => f.key !== file.key))}
                  >
                    <X size={11} />
                  </button>
                </span>
              )
            })}
            {contextUrls.map((url) => {
              let label = url
              try {
                label = new URL(url).hostname + (new URL(url).pathname !== '/' ? new URL(url).pathname : '')
              } catch {
                // keep raw
              }
              return (
                <span key={url} className="composer__ctx-pill" title={url}>
                  <Globe size={12} />
                  <span className="truncate">{label}</span>
                  <button
                    type="button"
                    className="composer__ctx-remove"
                    aria-label={`Remove ${url}`}
                    onClick={() => setContextUrls((prev) => prev.filter((u) => u !== url))}
                  >
                    <X size={11} />
                  </button>
                </span>
              )
            })}
          </div>
        ) : null}

        {images.length > 0 ? (
          <div className="composer__images">
            {images.map((image) => (
              <div key={image.key} className="composer__image" title={image.name}>
                <img src={image.previewUrl} alt={image.name} />
                <button
                  type="button"
                  className="composer__image-remove"
                  aria-label={`Remove ${image.name}`}
                  onClick={() => removeImage(image.key)}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <textarea
          ref={textarea}
          className="composer__input"
          data-testid="composer-input"
          rows={1}
          value={draft}
          spellCheck
          placeholder={
            recording
              ? 'Listening… speak naturally (pauses auto-transcribe, or click Mic to finish)'
              : transcribing
                ? 'Transcribing speech…'
                : busy
                  ? 'Send a follow-up; the agent picks it up as soon as it can'
                  : 'Describe what you want done. + to add context, / for actions, @ to mention a file'
          }
          onChange={(event) => {
            setDraft(sessionId, event.target.value)
            setCaret(event.target.selectionStart ?? event.target.value.length)
            if (dismissed) setDismissed(null)
          }}
          onKeyDown={onKeyDown}
          onKeyUp={syncCaret}
          onClick={syncCaret}
          onSelect={syncCaret}
          onPaste={onPaste}
        />

        <div className="composer__bar">
          <Menu
            direction="up"
            width={220}
            items={addContextItems}
            trigger={(props) => (
              <button
                type="button"
                className="composer__plus"
                data-testid="composer-add-context"
                aria-label="Add context"
                title="Add context (Files, Folder, Mentions, Actions, Browser, Connectors)"
                {...props}
              >
                <Plus size={16} />
              </button>
            )}
          />
          <Menu
            direction="up"
            width={320}
            items={modeItems}
            trigger={(props) => (
              <button type="button" className={`composer__chip composer__chip--${session.permissionMode}`} title="Approval mode" {...props}>
                <ShieldCheck size={13} />
                {modeLabel(session.permissionMode)}
                <ChevronDown size={12} />
              </button>
            )}
          />
          <Menu
            direction="up"
            width={330}
            items={modelItems}
            trigger={(props) => (
              <button type="button" className="composer__chip" data-testid="composer-model-picker" title="Model" {...props}>
                <Cpu size={13} />
                <span className="truncate">{modelLabel}</span>
                <ChevronDown size={12} />
              </button>
            )}
          />
          <Menu
            direction="up"
            width={240}
            items={effortItems}
            trigger={(props) => (
              <button type="button" className="composer__chip" title="Reasoning effort" {...props}>
                <Gauge size={13} />
                {session.effort ? EFFORT_LABELS[session.effort] : 'Default effort'}
                <ChevronDown size={12} />
              </button>
            )}
          />
          <Menu
            direction="up"
            width={270}
            items={contextItems}
            trigger={(props) => (
              <button
                type="button"
                className="composer__chip"
                title="Choose context window size"
                {...props}
              >
                <Layers size={13} />
                {ctxBadgeLabel}
                <ChevronDown size={12} />
              </button>
            )}
          />
          <button
            type="button"
            className={webSearchEnabled ? 'composer__chip composer__chip--web' : 'composer__chip'}
            data-testid="composer-web-toggle"
            aria-pressed={webSearchEnabled}
            title={
              webSearchEnabled
                ? 'Web search enabled (click to go offline)'
                : 'Web search disabled (click to enable live web search & fetch)'
            }
            onClick={() => void updateSettings({ webSearchEnabled: !webSearchEnabled })}
          >
            <Globe size={13} />
            Web
          </button>
          <Menu
            direction="up"
            width={270}
            items={voiceMenuItems}
            trigger={(props) => (
              <button
                type="button"
                className={voiceMode ? 'composer__chip composer__chip--web' : 'composer__chip'}
                data-testid="composer-voice-mode"
                title="Choose realistic neural voice character & toggle Voice Mode"
                {...props}
              >
                <AudioLines size={13} />
                {synthesizing ? 'Synthesizing…' : voiceMode ? activeVoicePreset.label : 'Voice'}
                <ChevronDown size={12} />
              </button>
            )}
          />
          <span className="grow" />
          <span className="composer__usage" title="Share of the context window in use, and the session's estimated cost so far">
            {contextPct !== null ? `${contextPct}% context · ` : ''}
            {cost(stats.costUsd)}
          </span>
          {speaking ? (
            <IconButton
              label="Stop speaking"
              title={synthesizing ? 'Preparing neural voice… (click to cancel)' : 'Stop reading aloud'}
              className="is-active"
              onClick={() => {
                stopSpeaking()
                setSynthesizing(false)
                setSpeaking(false)
              }}
            >
              {synthesizing ? <Spinner /> : <Volume2 size={15} />}
            </IconButton>
          ) : null}
          <button
            type="button"
            className={recording ? 'composer__mic is-recording' : 'composer__mic'}
            data-testid="composer-mic"
            aria-label={recording ? 'Stop voice input' : 'Speak into microphone'}
            title={recording ? 'Listening… click to finish' : 'Dictate with microphone (Local Whisper)'}
            style={
              recording
                ? { boxShadow: `0 0 0 ${Math.round(2 + micLevel * 6)}px color-mix(in srgb, var(--danger) 35%, transparent)` }
                : undefined
            }
            disabled={transcribing}
            onClick={() => void toggleMicRecording()}
          >
            {transcribing ? <Spinner /> : <Mic size={15} />}
          </button>
          {busy ? (
            <IconButton label="Stop" className="composer__stop" data-testid="composer-stop" onClick={() => void interrupt(sessionId)}>
              <Square size={13} fill="currentColor" />
            </IconButton>
          ) : null}
          <button
            type="button"
            className="composer__send"
            data-testid="composer-send"
            aria-label="Send"
            title={sendWithEnter ? 'Send (Enter)' : 'Send (Ctrl+Enter)'}
            disabled={!canSend}
            onClick={() => void submitText()}
          >
            <ArrowUp size={16} />
          </button>
        </div>
      </div>
    </div>
  )
}
