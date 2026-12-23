#!/usr/bin/env node
/**
 * Apple Machine Learning Research companion MCP server (stdio, zero deps).
 *
 * Covers https://machinelearning.apple.com — research publications, updates
 * (events / news), and video pages by direct fetch.  The dsh-apple-doc-mcp
 * bundle only reaches developer.apple.com/documentation, so this fills the
 * other half: Apple's ML research papers and updates.
 *
 * Data comes from the site's own next.js payload (__NEXT_DATA__) and its
 * sitemap/RSS.  One cached index is built from /research/ and /updates/.
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const SERVER_NAME = 'apple-research'
const SERVER_VERSION = '1.0.0'
const PROTOCOL_VERSION = '2024-11-05'
const SITE = 'https://machinelearning.apple.com'

const CACHE_DIR = process.env.APPLE_RESEARCH_CACHE || join(homedir(), '.dsh', 'apple-research')
const INDEX_PATH = join(CACHE_DIR, 'index.json')
const PAGES_DIR = join(CACHE_DIR, 'pages')
const INDEX_TTL_MS = 7 * 24 * 3600 * 1000
const PAGE_TTL_MS = 24 * 3600 * 1000

mkdirSync(PAGES_DIR, { recursive: true })

// ------------------------------------------------------------------ helpers

const stripTags = (s) =>
  String(s ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()

async function httpGet(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(45000),
    headers: {
      'user-agent': 'dsh-apple-research/1.0 (local DeepSeek Harness MCP companion)',
      accept: 'text/html,application/xhtml+xml',
    },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  return res.text()
}

function parseNextData(html) {
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)
  if (!m) throw new Error('no __NEXT_DATA__ payload in page (page layout may have changed)')
  const data = JSON.parse(m[1])
  return data?.props?.pageProps ?? {}
}

function normalisePost(p, kind) {
  const tags = Array.isArray(p.tags) ? p.tags.map((t) => t?.name).filter(Boolean) : []
  const events = Array.isArray(p.events) ? p.events.map((e) => e?.name).filter(Boolean) : []
  let authors = ''
  if (typeof p.authorsOrdered === 'string' && p.authorsOrdered.trim()) {
    authors = p.authorsOrdered.trim()
  } else if (Array.isArray(p.authors)) {
    authors = p.authors
      .map((a) => (typeof a === 'string' ? a : a?.name || a?.fullName || ''))
      .filter(Boolean)
      .join(', ')
  }
  const base = kind === 'updates' || kind === 'video' ? kind : 'research'
  return {
    slug: p.slug,
    title: stripTags(p.title),
    subtitle: p.subtitle ? stripTags(p.subtitle) : null,
    type: p.type || '',
    published: p.published || '',
    authors,
    tags,
    events,
    keywords: p.keywords || null,
    abstract: stripTags(p.body || '').slice(0, 1200),
    url: `${SITE}/${base}/${p.slug}`,
    kind,
  }
}

// --------------------------------------------------------------- index sync

let syncPromise = null

async function buildIndex() {
  const [researchHtml, updatesHtml] = await Promise.all([
    httpGet(`${SITE}/research/`),
    httpGet(`${SITE}/updates/`),
  ])
  const research = parseNextData(researchHtml).posts ?? []
  const updates = parseNextData(updatesHtml).posts ?? []
  const items = [
    ...research.map((p) => normalisePost(p, 'research')),
    ...updates.map((p) => normalisePost(p, 'updates')),
  ]
    .filter((p) => p.slug)
    .sort((a, b) => String(b.published).localeCompare(String(a.published)))

  // The /research/ listing is not exhaustive: articles and videos are in the
  // sitemap but absent from the 1,214-post listing. Fill the gaps from the
  // sitemap so search covers every page. (At time of writing: 57 research
  // articles, 12 updates and 67 videos.)
  let missingFilled = 0
  try {
    const sitemap = await httpGet(`${SITE}/sitemap.xml`)
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
    const have = new Set(items.map((p) => p.slug))
    const missing = locs.filter((u) => {
      const parts = new URL(u).pathname.split('/').filter(Boolean)
      return ['research', 'updates', 'video'].includes(parts[0]) && parts[1] && !have.has(parts[1])
    })
    const PAGE_CHUNK = 8
    for (let i = 0; i < missing.length; i += PAGE_CHUNK) {
      const chunk = missing.slice(i, i + PAGE_CHUNK)
      const fetched = await Promise.all(
        chunk.map(async (u) => {
          try {
            const pp = parseNextData(await httpGet(u))
            const p = pp.posts?.[0]
            if (!p?.slug) return null
            return normalisePost(p, new URL(u).pathname.split('/').filter(Boolean)[0])
          } catch {
            return null
          }
        }),
      )
      for (const p of fetched) {
        if (p) {
          items.push(p)
          missingFilled++
        }
      }
    }
  } catch (err) {
    process.stderr.write(`[apple-research] sitemap backfill failed: ${err.message}\n`)
  }
  const counts = items.reduce((acc, p) => {
    acc[p.kind] = (acc[p.kind] || 0) + 1
    return acc
  }, {})
  const index = {
    generatedAt: new Date().toISOString(),
    source: [`${SITE}/research/`, `${SITE}/updates/`, `${SITE}/sitemap.xml`],
    counts: { ...counts, total: items.length, sitemapBackfill: missingFilled },
    items,
  }
  const tmp = `${INDEX_PATH}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(index))
  renameSync(tmp, INDEX_PATH)
  return index
}

async function syncIndex(force = false) {
  if (!force && existsSync(INDEX_PATH)) {
    try {
      const idx = JSON.parse(readFileSync(INDEX_PATH, 'utf8'))
      const age = Date.now() - Date.parse(idx.generatedAt || 0)
      if (Number.isFinite(age) && age < INDEX_TTL_MS) return idx
    } catch {
      /* rebuild below */
    }
  }
  if (!syncPromise) {
    syncPromise = buildIndex().finally(() => {
      syncPromise = null
    })
  }
  return syncPromise
}

async function loadIndex() {
  if (existsSync(INDEX_PATH)) {
    try {
      const idx = JSON.parse(readFileSync(INDEX_PATH, 'utf8'))
      if (Array.isArray(idx.items) && idx.items.length) {
        const age = Date.now() - Date.parse(idx.generatedAt || 0)
        return { idx, stale: !(Number.isFinite(age) && age < INDEX_TTL_MS) }
      }
    } catch {
      /* fall through */
    }
  }
  return { idx: await syncIndex(true), stale: false }
}

function tokenize(q) {
  return [...new Set(String(q || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter(
    (t) => t.length > 0,
  )
}

function countOccurrences(hay, needle) {
  if (!needle) return 0
  let n = 0
  let i = 0
  while ((i = hay.indexOf(needle, i)) !== -1) {
    n++
    i += needle.length
  }
  return n
}

function searchIndex(idx, args = {}) {
  const query = String(args.query ?? '').trim()
  const tokens = tokenize(query)
  const limit = Math.min(Math.max(Number(args.limit ?? 10) || 10, 1), 40)
  const kind = String(args.kind ?? 'all').toLowerCase()
  const year = args.year ? String(args.year) : null
  const type = args.type ? String(args.type).toLowerCase() : null

  let items = idx.items
  if (kind !== 'all') items = items.filter((p) => p.kind === kind)
  if (year) items = items.filter((p) => String(p.published).startsWith(year))
  if (type) items = items.filter((p) => String(p.type).toLowerCase() === type)

  if (!tokens.length) {
    return items.slice(0, limit).map((p) => ({ ...p, score: 0 }))
  }

  const scored = []
  for (const p of items) {
    const title = p.title.toLowerCase()
    const abstract = p.abstract.toLowerCase()
    const tags = p.tags.join(' ').toLowerCase()
    const authors = p.authors.toLowerCase()
    const events = p.events.join(' ').toLowerCase()
    let score = 0
    let hit = 0
    for (const t of tokens) {
      let s = 0
      if (title.includes(t)) s += 16 + Math.min(countOccurrences(title, t), 3) * 2
      if (tags.includes(t)) s += 8
      if (events.includes(t)) s += 4
      if (authors.includes(t)) s += 4
      const c = countOccurrences(abstract, t)
      if (c) s += 2 + Math.min(c, 4)
      if (s > 0) hit++
      score += s
    }
    if (hit === tokens.length) scored.push({ ...p, score })
  }
  scored.sort((a, b) => b.score - a.score || String(b.published).localeCompare(String(a.published)))
  return scored.slice(0, limit)
}

// --------------------------------------------------------------- page fetch

function pageCachePath(slug) {
  return join(PAGES_DIR, `${slug.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
}

function slugFromInput(input) {
  const s = String(input ?? '').trim()
  if (!s) throw new Error('Provide a slug or a machinelearning.apple.com URL')
  if (/^https?:\/\//i.test(s)) {
    const u = new URL(s)
    const parts = u.pathname.split('/').filter(Boolean)
    return { slug: parts[parts.length - 1] || '', url: s.replace(/\/$/, ''), kind: parts[0] || 'research' }
  }
  const parts = s.replace(/^\/+|\/+$/g, '').split('/')
  if (parts.length >= 2) return { slug: parts[parts.length - 1], url: `${SITE}/${parts.join('/')}`, kind: parts[0] }
  return { slug: parts[0], url: null, kind: null }
}

async function getPost(args = {}) {
  const input = args.slug_or_url ?? args.slug ?? args.url
  let { slug, url, kind } = slugFromInput(input)
  const { idx } = await loadIndex()
  const hit = idx.items.find((p) => p.slug === slug)
  if (hit) url = hit.url
  if (!url) url = `${SITE}/research/${slug}`
  kind = kind || hit?.kind || (url.includes('/updates/') ? 'updates' : 'research')

  const cacheFile = pageCachePath(slug)
  if (existsSync(cacheFile) && !args.refresh) {
    try {
      const c = JSON.parse(readFileSync(cacheFile, 'utf8'))
      if (Date.now() - Date.parse(c.fetchedAt || 0) < PAGE_TTL_MS) return c.page
    } catch {
      /* refetch */
    }
  }

  const html = await httpGet(url)
  const pp = parseNextData(html)
  const post = pp.posts?.[0]
  if (!post || !post.slug) throw new Error(`No post found at ${url}`)

  const base = normalisePost(post, kind)
  const links = Array.isArray(post.links)
    ? post.links
        .map((l) => (typeof l === 'string' ? l : l?.url || l?.href || l?.label || ''))
        .filter(Boolean)
    : []
  const page = {
    ...base,
    body: post.body || '',
    links,
    code: post.code ?? null,
    datasetUrl: post.datasetUrl ?? null,
    paper: post.paper ?? null,
    publication: post.publication ?? null,
    related: Array.isArray(pp.related) ? pp.related.map((r) => r?.slug).filter(Boolean).slice(0, 12) : [],
    fetchedAt: new Date().toISOString(),
  }
  writeFileSync(cacheFile, JSON.stringify({ fetchedAt: page.fetchedAt, page }))
  return page
}

// -------------------------------------------------------------------- tools

const TOOLS = [
  {
    name: 'apple_research_search',
    description:
      'Search Apple Machine Learning Research (machinelearning.apple.com): the full publications index plus updates (events, workshops, news). Matches title/tags/authors/abstract; returns title, date, authors, tags, URL, and abstract.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords or phrase. An empty query lists the latest items.' },
        kind: { type: 'string', enum: ['all', 'research', 'updates', 'video'], description: 'Restrict to research, updates, or videos (default all).' },
        type: { type: 'string', description: 'Optional post type filter, e.g. paper, article, video, event.' },
        year: { type: 'string', description: 'Optional publication year filter (YYYY).' },
        limit: { type: 'integer', minimum: 1, maximum: 40, description: 'Max results (default 10).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'apple_research_get',
    description:
      'Fetch the full text and metadata of an Apple Machine Learning Research page (research paper, update, or video) by slug or URL. Returns the full body plus authors, tags, publication date, links, and related slugs.',
    inputSchema: {
      type: 'object',
      properties: {
        slug_or_url: { type: 'string', description: 'e.g. "fast-vision-language-models" or the full machinelearning.apple.com URL.' },
        refresh: { type: 'boolean', description: 'Ignore the 24-hour page cache.' },
      },
      required: ['slug_or_url'],
    },
  },
  {
    name: 'apple_research_latest',
    description: 'List the most recent Apple Machine Learning Research publications and updates by publication date.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 40, description: 'Max items (default 10).' },
        kind: { type: 'string', enum: ['all', 'research', 'updates', 'video'], description: 'Restrict to research, updates, or videos (default all).' },
      },
    },
  },
  {
    name: 'apple_research_sync',
    description:
      'Rebuild the local index from machinelearning.apple.com (research/ and updates/). Use when results look stale or you want fresh data now.',
    inputSchema: { type: 'object', properties: { force: { type: 'boolean' } } },
  },
  {
    name: 'apple_research_stats',
    description: 'Report index counts by kind, generation time, and cache location.',
    inputSchema: { type: 'object', properties: {} },
  },
]

async function dispatchTool(name, args = {}) {
  switch (name) {
    case 'apple_research_search': {
      const { idx, stale } = await loadIndex()
      const results = searchIndex(idx, args)
      return { query: args.query, totalIndexed: idx.items.length, stale, results }
    }
    case 'apple_research_get':
      return getPost(args)
    case 'apple_research_latest': {
      const { idx } = await loadIndex()
      return searchIndex(idx, { query: '', kind: args.kind || 'all', limit: args.limit || 10 }).map(
        ({ score, ...p }) => p,
      )
    }
    case 'apple_research_sync': {
      const idx = await syncIndex(Boolean(args.force ?? true))
      return { generatedAt: idx.generatedAt, counts: idx.counts }
    }
    case 'apple_research_stats': {
      let idx = null
      try {
        idx = existsSync(INDEX_PATH) ? JSON.parse(readFileSync(INDEX_PATH, 'utf8')) : null
      } catch {}
      let sizeBytes = 0
      try {
        sizeBytes = statSync(INDEX_PATH).size
      } catch {}
      return {
        cacheDir: CACHE_DIR,
        index: INDEX_PATH,
        sizeBytes,
        generatedAt: idx?.generatedAt ?? null,
        counts: idx?.counts ?? null,
        sources: [`${SITE}/research/`, `${SITE}/updates/`, `${SITE}/sitemap.xml`],
      }
    }
    default:
      throw new Error(`Unknown tool: ${name}`)
  }
}

// ------------------------------------------------------------- MCP stdio

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

async function handleLine(line) {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try {
    req = JSON.parse(trimmed)
  } catch (err) {
    process.stderr.write(`[apple-research] invalid JSON: ${err.message}\n`)
    return
  }
  if (req.id === undefined || req.id === null) return // notification

  try {
    switch (req.method) {
      case 'initialize':
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        })
        break
      case 'ping':
        send({ jsonrpc: '2.0', id: req.id, result: {} })
        break
      case 'tools/list':
        send({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } })
        break
      case 'tools/call': {
        try {
          const data = await dispatchTool(req.params?.name, req.params?.arguments ?? {})
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
          })
        } catch (err) {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true },
          })
        }
        break
      }
      default:
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } })
    }
  } catch (err) {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: err.message } })
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  void handleLine(line)
})

process.stderr.write(`[apple-research] ready (cache: ${CACHE_DIR})\n`)

// Optional CLI: node server.mjs --sync
if (process.argv.includes('--sync')) {
  const idx = await syncIndex(true)
  process.stderr.write(`[apple-research] indexed ${idx.counts.total} posts -> ${INDEX_PATH}\n`)
  process.exit(0)
}
