import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { z } from 'zod'
import type { WorkspaceToolDefinition } from './types'

const MAX_FETCH_CHARS = 60_000

export interface WebSearchResultItem {
  title: string
  url: string
  snippet: string
  source?: string
}

/** Blocks loopback, link-local, and RFC1918 private addresses to prevent SSRF into local services. */
function isPrivateIp(ip: string): boolean {
  const version = isIP(ip)
  if (version === 4) {
    const parts = ip.split('.').map(Number)
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true
    if (parts[0] === 169 && parts[1] === 254) return true
    if (parts[0] === 192 && parts[1] === 168) return true
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
    return false
  }
  if (version === 6) {
    const lower = ip.toLowerCase()
    if (lower === '::1' || lower === '::' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true
    }
    if (lower.startsWith('::ffff:')) return isPrivateIp(lower.slice(7))
  }
  return false
}

async function assertPublicUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// URLs are supported.')
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('Fetching localhost or local-network addresses is blocked.')
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Fetching private or loopback IP addresses is blocked.')
    return parsed
  }
  const resolved = await lookup(host, { all: true })
  if (resolved.some((entry) => isPrivateIp(entry.address))) {
    throw new Error('Target hostname resolves to a private or loopback IP address.')
  }
  return parsed
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
}

export function htmlToReadableText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<(h[1-6])[^>]*>([\s\S]*?)<\/\1>/gi, '\n\n## $2\n')
      .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
      .replace(/<(p|div|section|article|br|tr)[^>]*>/gi, '\n')
      .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function stripInlineHtml(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

/** Parses DuckDuckGo HTML search result blocks (title, decoded destination URL, and snippet). */
export function parseDuckDuckGoHtml(html: string): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = []
  const seen = new Set<string>()

  const linkRe = /<a[^>]+class="[^"]*\bresult__a\b[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = linkRe.exec(html)) && results.length < 8) {
    let href = decodeHtmlEntities(match[1]).trim()
    const uddg = /[?&]uddg=([^&]+)/.exec(href)
    if (uddg) {
      try {
        href = decodeURIComponent(uddg[1])
      } catch {
        // keep raw
      }
    }
    if (href.startsWith('//')) href = `https:${href}`
    if (!/^https?:\/\//i.test(href)) continue
    if (href.includes('duckduckgo.com/y.js') || href.includes('ad_provider=')) continue
    if (seen.has(href)) continue

    const title = stripInlineHtml(match[2])
    if (!title) continue

    // Look ahead up to 1600 chars after the title anchor for the matching `.result__snippet`
    const tail = html.slice(match.index + match[0].length, match.index + match[0].length + 1800)
    const snippetMatch = /class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span|td)>/i.exec(tail)
    const snippet = snippetMatch ? stripInlineHtml(snippetMatch[1]) : ''

    seen.add(href)
    results.push({ title, url: href, snippet, source: 'DuckDuckGo' })
  }

  return results
}

function formatSearchItems(query: string, items: WebSearchResultItem[]): string {
  if (items.length === 0) return `No web search results found for "${query}".`
  return [
    `Web search results for "${query}":`,
    '',
    ...items.slice(0, 8).map((item, idx) => {
      const lines = [`${idx + 1}. ${item.title}`, `   URL: ${item.url}`]
      if (item.snippet) lines.push(`   ${item.snippet}`)
      return lines.join('\n')
    })
  ].join('\n\n')
}

/**
 * Queries official zero-key public JSON APIs (DuckDuckGo Instant Answer, Wikipedia, StackOverflow,
 * Hacker News Algolia, GitHub) when standard HTML search is unavailable or rate-limited.
 */
async function searchPublicJsonFallbacks(query: string, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(9_000)])
  const headers = {
    'user-agent': 'DRE-Code/0.2 (+https://github.com/digital-reign-enterprises/dre-code)',
    accept: 'application/json'
  }

  const tasks = await Promise.allSettled([
    // 1. DuckDuckGo Instant Answer JSON API
    (async (): Promise<WebSearchResultItem[]> => {
      const url = new URL('https://api.duckduckgo.com/')
      url.searchParams.set('q', query)
      url.searchParams.set('format', 'json')
      url.searchParams.set('no_html', '1')
      url.searchParams.set('skip_disambig', '1')
      const res = await fetch(url, { signal: timeout, headers })
      if (!res.ok) return []
      const data = (await res.json()) as {
        Heading?: string
        AbstractText?: string
        AbstractURL?: string
        RelatedTopics?: { Text?: string; FirstURL?: string }[]
      }
      const out: WebSearchResultItem[] = []
      if (data.AbstractText && data.AbstractURL) {
        out.push({
          title: data.Heading || query,
          url: data.AbstractURL,
          snippet: data.AbstractText,
          source: 'DuckDuckGo Instant'
        })
      }
      for (const topic of (data.RelatedTopics ?? []).slice(0, 3)) {
        if (topic.Text && topic.FirstURL) {
          out.push({
            title: topic.Text.split(' - ')[0]?.slice(0, 90) || topic.FirstURL,
            url: topic.FirstURL,
            snippet: topic.Text,
            source: 'DuckDuckGo'
          })
        }
      }
      return out
    })(),

    // 2. Wikipedia MediaWiki Search API
    (async (): Promise<WebSearchResultItem[]> => {
      const url = new URL('https://en.wikipedia.org/w/api.php')
      url.searchParams.set('action', 'query')
      url.searchParams.set('list', 'search')
      url.searchParams.set('srsearch', query)
      url.searchParams.set('srlimit', '4')
      url.searchParams.set('utf8', '1')
      url.searchParams.set('format', 'json')
      const res = await fetch(url, { signal: timeout, headers })
      if (!res.ok) return []
      const data = (await res.json()) as {
        query?: { search?: { title?: string; snippet?: string }[] }
      }
      return (data.query?.search ?? [])
        .filter((s) => s.title)
        .map((s) => ({
          title: `${s.title} — Wikipedia`,
          url: `https://en.wikipedia.org/wiki/${encodeURIComponent((s.title ?? '').replace(/ /g, '_'))}`,
          snippet: stripInlineHtml(s.snippet ?? ''),
          source: 'Wikipedia'
        }))
    })(),

    // 3. StackOverflow Public Search API
    (async (): Promise<WebSearchResultItem[]> => {
      const url = new URL('https://api.stackexchange.com/2.3/search/advanced')
      url.searchParams.set('order', 'desc')
      url.searchParams.set('sort', 'relevance')
      url.searchParams.set('q', query)
      url.searchParams.set('pagesize', '3')
      url.searchParams.set('site', 'stackoverflow')
      const res = await fetch(url, { signal: timeout, headers })
      if (!res.ok) return []
      const data = (await res.json()) as {
        items?: { title?: string; link?: string; is_answered?: boolean; score?: number; tags?: string[] }[]
      }
      return (data.items ?? [])
        .filter((item) => item.title && item.link)
        .map((item) => ({
          title: stripInlineHtml(item.title ?? ''),
          url: item.link ?? '',
          snippet: `StackOverflow${item.is_answered ? ' (Answered)' : ''} · Score ${item.score ?? 0}${item.tags?.length ? ` · Tags: ${item.tags.join(', ')}` : ''}`,
          source: 'StackOverflow'
        }))
    })(),

    // 4. Hacker News Algolia Public Search API
    (async (): Promise<WebSearchResultItem[]> => {
      const url = new URL('https://hn.algolia.com/api/v1/search')
      url.searchParams.set('query', query)
      url.searchParams.set('hitsPerPage', '3')
      const res = await fetch(url, { signal: timeout, headers })
      if (!res.ok) return []
      const data = (await res.json()) as {
        hits?: { title?: string; url?: string; objectID?: string; points?: number; created_at?: string }[]
      }
      return (data.hits ?? [])
        .filter((h) => h.title && (h.url || h.objectID))
        .map((h) => ({
          title: h.title ?? '',
          url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
          snippet: `Hacker News · ${h.points ?? 0} pts${h.created_at ? ` · ${h.created_at.slice(0, 10)}` : ''}`,
          source: 'Hacker News'
        }))
    })(),

    // 5. GitHub Public Repositories Search API
    (async (): Promise<WebSearchResultItem[]> => {
      const url = new URL('https://api.github.com/search/repositories')
      url.searchParams.set('q', query)
      url.searchParams.set('per_page', '3')
      const res = await fetch(url, { signal: timeout, headers })
      if (!res.ok) return []
      const data = (await res.json()) as {
        items?: { full_name?: string; html_url?: string; description?: string; stargazers_count?: number }[]
      }
      return (data.items ?? [])
        .filter((r) => r.full_name && r.html_url)
        .map((r) => ({
          title: `${r.full_name} (GitHub)`,
          url: r.html_url ?? '',
          snippet: `${r.description ?? 'Repository'}${typeof r.stargazers_count === 'number' ? ` · ★ ${r.stargazers_count}` : ''}`,
          source: 'GitHub'
        }))
    })()
  ])

  const combined: WebSearchResultItem[] = []
  const seen = new Set<string>()
  for (const settled of tasks) {
    if (settled.status !== 'fulfilled') continue
    for (const item of settled.value) {
      if (!item.url || seen.has(item.url)) continue
      seen.add(item.url)
      combined.push(item)
    }
  }
  return combined
}

export function createWebTools(): WorkspaceToolDefinition[] {
  const webFetchTool: WorkspaceToolDefinition = {
    name: 'WebFetch',
    description: 'Fetch a public web page, documentation URL, or JSON/text endpoint and return readable contents.',
    schema: z.object({
      url: z.string().describe('Full http:// or https:// URL to fetch.'),
      prompt: z.string().optional().describe('Optional note on what information to look for.')
    }),
    async execute(input, ctx) {
      let target: URL
      try {
        target = await assertPublicUrl(String(input.url ?? '').trim())
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }

      try {
        const res = await fetch(target, {
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20_000)]),
          redirect: 'manual',
          headers: {
            'user-agent': 'DRE-Code/0.2 (+https://github.com/digital-reign-enterprises/dre-code)',
            accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5'
          }
        })
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          const redirected = new URL(res.headers.get('location') as string, target)
          await assertPublicUrl(redirected.toString())
          const follow = await fetch(redirected, {
            signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20_000)]),
            redirect: 'error',
            headers: { 'user-agent': 'DRE-Code/0.2 (+https://github.com/digital-reign-enterprises/dre-code)' }
          })
          return formatResponse(follow)
        }
        return formatResponse(res)
      } catch (err) {
        return { text: `Fetch failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }
  }

  const webSearchTool: WorkspaceToolDefinition = {
    name: 'WebSearch',
    description:
      'Search the live web for documentation, libraries, APIs, current events, error messages, or facts. Returns titles, URLs, and summary snippets.',
    schema: z.object({
      query: z.string().describe('Search query string.')
    }),
    async execute(input, ctx) {
      const query = String(input.query ?? '').trim()
      if (!query) return { text: 'query is required.', isError: true }
      const env = { ...process.env, ...ctx.extraEnv }

      // 1. Optional Tavily Search API if configured
      if (env.TAVILY_API_KEY?.trim()) {
        try {
          const res = await fetch('https://api.tavily.com/search', {
            method: 'POST',
            signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(15_000)]),
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ api_key: env.TAVILY_API_KEY.trim(), query, max_results: 7 })
          })
          if (res.ok) {
            const json = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] }
            const items: WebSearchResultItem[] = (json.results ?? [])
              .filter((r) => r.url)
              .map((r) => ({ title: r.title ?? 'Result', url: r.url ?? '', snippet: r.content ?? '' }))
            if (items.length > 0) return { text: formatSearchItems(query, items), structured: { query, results: items } }
          }
        } catch {
          // fall through
        }
      }

      // 2. Optional Brave Search API if configured
      if (env.BRAVE_API_KEY?.trim()) {
        try {
          const url = new URL('https://api.search.brave.com/res/v1/web/search')
          url.searchParams.set('q', query)
          url.searchParams.set('count', '7')
          const res = await fetch(url, {
            signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(15_000)]),
            headers: { 'X-Subscription-Token': env.BRAVE_API_KEY.trim(), accept: 'application/json' }
          })
          if (res.ok) {
            const json = (await res.json()) as { web?: { results?: { title?: string; url?: string; description?: string }[] } }
            const items: WebSearchResultItem[] = (json.web?.results ?? [])
              .filter((r) => r.url)
              .map((r) => ({ title: r.title ?? 'Result', url: r.url ?? '', snippet: r.description ?? '' }))
            if (items.length > 0) return { text: formatSearchItems(query, items), structured: { query, results: items } }
          }
        } catch {
          // fall through
        }
      }

      // 3. Optional SearXNG instance (Settings -> Agent -> SearXNG URL or SEARXNG_URL env var)
      const searxBase = (ctx.searxngUrl || env.SEARXNG_URL || '').trim().replace(/\/+$/, '')
      if (searxBase && /^https?:\/\//i.test(searxBase)) {
        try {
          const url = new URL(`${searxBase}/search`)
          url.searchParams.set('q', query)
          url.searchParams.set('format', 'json')
          const res = await fetch(url, {
            signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(12_000)]),
            headers: { accept: 'application/json' }
          })
          if (res.ok) {
            const json = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] }
            const items: WebSearchResultItem[] = (json.results ?? [])
              .filter((r) => r.url)
              .slice(0, 8)
              .map((r) => ({ title: r.title ?? 'Result', url: r.url ?? '', snippet: stripInlineHtml(r.content ?? '') }))
            if (items.length > 0) return { text: formatSearchItems(query, items), structured: { query, results: items } }
          }
        } catch {
          // fall through
        }
      }

      // 4. Zero-key DuckDuckGo HTML search (titles + URLs + snippets)
      try {
        const body = new URLSearchParams({ q: query }).toString()
        const res = await fetch('https://html.duckduckgo.com/html/', {
          method: 'POST',
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(12_000)]),
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            accept: 'text/html,application/xhtml+xml',
            'accept-language': 'en-US,en;q=0.9'
          },
          body
        })
        if (res.status === 200) {
          const html = await res.text()
          const ddgItems = parseDuckDuckGoHtml(html)
          if (ddgItems.length > 0) {
            return { text: formatSearchItems(query, ddgItems), structured: { query, results: ddgItems } }
          }
        }
      } catch {
        // fall through to public JSON APIs
      }

      // 5. Official Public JSON APIs fallback (Wikipedia, DDG Instant, StackOverflow, HN Algolia, GitHub)
      try {
        const fallbackItems = await searchPublicJsonFallbacks(query, ctx.signal)
        if (fallbackItems.length > 0) {
          return { text: formatSearchItems(query, fallbackItems), structured: { query, results: fallbackItems } }
        }
        return { text: `No web search results found for "${query}".` }
      } catch (err) {
        return { text: `Web search failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }
  }

  return [webFetchTool, webSearchTool]
}

async function formatResponse(res: Response): Promise<{ text: string; isError?: boolean }> {
  if (!res.ok) return { text: `HTTP ${res.status} ${res.statusText}`, isError: true }
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
  const raw = await res.text()
  const cleaned = contentType.includes('html') ? htmlToReadableText(raw) : raw
  const clipped = cleaned.length > MAX_FETCH_CHARS ? `${cleaned.slice(0, MAX_FETCH_CHARS)}\n... (truncated)` : cleaned
  return { text: clipped || '(empty response)' }
}
