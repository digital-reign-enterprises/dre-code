// Extracts interactive user-selectable options from assistant replies when a model
// presents a numbered/lettered choice menu in plain markdown instead of calling `AskUserQuestion`.

export interface ExtractedChoiceOption {
  key: string
  label: string
  description: string
}

export interface ExtractedChoicePrompt {
  question: string
  options: ExtractedChoiceOption[]
}

const INVITE_CUE_RE =
  /\?|(?:\bwould you like\b|\bwhich (?:one|option|direction|approach|feature|style|way|path)\b|\bchoose\b|\bselect\b|\bpick\b|\blet me know (?:which|what|if)\b|\bwhat would you (?:like|prefer)\b|\bprefer\b|\bdo you want\b|\bnext improvements\b)/i

const PAST_SUMMARY_HEADING_RE =
  /\b(?:changes made|what i built|files created|completed the following|steps taken|project summary|here is what i did)\b/i

function cleanInlineMarkdown(raw: string): string {
  return raw
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function extractChoicesFromAssistantText(rawText: string): ExtractedChoicePrompt | null {
  if (!rawText || rawText.length < 20) return null

  const withoutFences = rawText.replace(/```[\s\S]*?```/g, '\n').trim()
  const tail = withoutFences.slice(-2200)
  if (!INVITE_CUE_RE.test(tail)) return null

  const lines = tail.split(/\r?\n/)
  const itemRe = /^\s*(?:(\d{1,2})|([A-H]))[.)]\s+(.+)$/

  // Find groups of numbered / lettered items and inspect the LAST group near the end of the reply.
  interface RawGroup {
    startLine: number
    endLine: number
    items: { key: string; body: string }[]
  }

  const groups: RawGroup[] = []
  let current: RawGroup | null = null

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed) continue

    const m = itemRe.exec(lines[i])
    if (m) {
      const key: string = m[1] ?? m[2] ?? String((current?.items.length ?? 0) + 1)
      const body = m[3].trim()
      if (!current || i - current.endLine > 3) {
        current = { startLine: i, endLine: i, items: [{ key, body }] }
        groups.push(current)
      } else {
        current.endLine = i
        current.items.push({ key, body })
      }
    }
  }

  const candidate = [...groups].reverse().find((g) => g.items.length >= 2 && g.items.length <= 8)
  if (!candidate) return null

  // The choice list must appear near the end of the message (at most 5 non-empty lines after it).
  const trailingLines = lines
    .slice(candidate.endLine + 1)
    .map((l) => l.trim())
    .filter(Boolean)
  if (trailingLines.length > 5) return null

  // Look at 1-3 non-empty lines before the list and after the list to verify choice intent.
  const precedingLines = lines
    .slice(Math.max(0, candidate.startLine - 4), candidate.startLine)
    .map((l) => l.trim())
    .filter(Boolean)

  const leadLine = precedingLines[precedingLines.length - 1] ?? ''
  if (PAST_SUMMARY_HEADING_RE.test(leadLine) && !INVITE_CUE_RE.test(trailingLines.join(' '))) {
    return null
  }
  const contextAroundList = [...precedingLines.slice(-2), ...trailingLines].join(' ')
  if (!INVITE_CUE_RE.test(contextAroundList)) return null

  const options: ExtractedChoiceOption[] = []
  for (const item of candidate.items) {
    // Parse `**Label:** Description` or `**Label** - Description`
    const boldSplit =
      /^\*\*([^*]{2,80}?)\*\*\s*(?::|—|–|-)\s*(.+)$/.exec(item.body) ??
      /^\*\*([^*]{2,80}?):\*\*\s*(.+)$/.exec(item.body)
    if (boldSplit) {
      const label = cleanInlineMarkdown(boldSplit[1]).replace(/:$/, '').trim()
      const description = cleanInlineMarkdown(boldSplit[2])
      if (label) {
        options.push({ key: item.key, label, description })
        continue
      }
    }

    const colonIdx = item.body.indexOf(':')
    if (colonIdx > 1 && colonIdx <= 48 && !item.body.slice(0, colonIdx).includes('//')) {
      const label = cleanInlineMarkdown(item.body.slice(0, colonIdx))
      const description = cleanInlineMarkdown(item.body.slice(colonIdx + 1))
      if (label) {
        options.push({ key: item.key, label, description })
        continue
      }
    }

    const plain = cleanInlineMarkdown(item.body)
    if (plain) {
      options.push({
        key: item.key,
        label: plain.length > 72 ? `${plain.slice(0, 69)}…` : plain,
        description: plain.length > 72 ? plain : ''
      })
    }
  }

  if (options.length < 2) return null

  const rawQuestion = cleanInlineMarkdown(leadLine.replace(/^#{1,6}\s*/, ''))
  const question =
    rawQuestion && rawQuestion.length >= 6
      ? rawQuestion
      : cleanInlineMarkdown(trailingLines[trailingLines.length - 1] ?? 'Choose what to do next:')

  return { question, options }
}
