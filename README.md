# dsh-apple-research

Companion to `dsh-apple-doc-mcp`. Apple's developer-doc MCP only reads
`developer.apple.com/documentation` (and `developer.apple.com/tutorials/data`);
it has no access to Apple's Machine Learning Research site. This bundle fills
that gap with a local MCP server for **https://machinelearning.apple.com**.

## Tools (`mcp__apple_research__*`)

| Tool | Purpose |
|---|---|
| `apple_research_search` | Search the full publications index (≈1,200 research posts) plus updates; filters: kind, type, year. |
| `apple_research_get` | Full text + metadata for one page by slug or URL (e.g. `fast-vision-language-models`). |
| `apple_research_latest` | Newest research and updates by publication date. |
| `apple_research_sync` | Rebuild the local index now. |
| `apple_research_stats` | Index counts, build time, cache path. |

## Data source & cache

- Index: the `__NEXT_DATA__` payloads of `https://machinelearning.apple.com/research/`
  and `https://machinelearning.apple.com/updates/` (title, date, authors, tags,
  short abstract, slug, URL).
- Single page: the page's own `__NEXT_DATA__` (`posts[0].body` is the full
  plain-text body, plus links/code/dataset/related).
- Cache: `~/.dsh/apple-research/index.json` (rebuilt after 7 days) and
  `~/.dsh/apple-research/pages/*.json` (24 h page cache).
- No API key, no dependency, Node ≥22 (built-in fetch).

## Not covered here

- `developer.apple.com/documentation` / tutorials → `mcp__apple_docs__*`
  (`dsh-apple-doc-mcp`).
- WWDC session transcripts & local Xcode docs → Xcode's `DocumentationSearch`
  (`xcode_search_docs`).
- Pinned local notes / gotchas → `mcp__apple_kb__*` (`dsh-apple-kb`).
- Apple Newsroom / Support / developer videos are out of scope for now.
