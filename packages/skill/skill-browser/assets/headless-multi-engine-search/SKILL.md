---
name: headless-multi-engine-search
description: "Default method for multi-engine web search — use when a search task needs broader or less biased coverage than a single engine (e.g. \"search with multiple engines\", \"cross-check these results\") or when one engine is blocked or its ranking is suspect. Runs the same query through DuckDuckGo and Brave on the built-in managed headless browser (browser_* tools; no MCP bridge), merges the two lists with cross-engine dedup and corroboration (each item records which engines returned it), resolves a chosen set into clean real URLs with captured full text, and emits a web-search-chrome-url-compatible JSON manifest plus an engines field per item."
---

# Headless Multi-Engine Search → Corroborated URL Manifest

**This is the default method for multi-engine web search** (the own-Chrome variant is `web-search-multi-engine`, which needs the mcp-chrome bridge).

Run the **same query through 2 search engines** (DuckDuckGo, Brave) on the built-in managed headless browser (the `browser_*` tools), merge the two lists with **cross-engine dedup and corroboration**, resolve a **chosen set** into **clean, real URLs** with captured full text, and emit a **structured JSON manifest** in the `web-search-chrome-url` shape plus an `engines` field per item.

## Why this skill exists

Single-engine results are biased by that engine's index and ranking model. Cross-engine agreement is a cheap relevance signal: a result returned by both independent engines is more likely genuinely on-topic than one from a single engine. DuckDuckGo and Brave run **separate crawls and indexes**, so agreement here is cross-index, not a mirror echo.

`headless-web-search` searches **DuckDuckGo first** (Brave/Bing are fallbacks there). This skill makes both of its two engines first-class, and each is **degradable**: an engine blocked for the headless browser is recorded as unavailable while the other still runs — from a given network DuckDuckGo or Brave may answer while the other blocks. DuckDuckGo rows carry the clean URL directly (decoded `uddg`); Brave rows carry opaque `/go/v1` tokens that resolve only by clicking the row — the one approval-gated step, and a denied approval leaves those items `unresolved`. The user's real Chrome is not involved: results are anonymous and not personalized; state that in any downstream methodology.

## Preconditions

- The `browser_*` tools must be available (same list as `headless-web-search`). If they are not, report the capability unavailable and offer `web_search` as a degraded alternative (single engine, snippets only).
- Reuse `headless-web-search` for the shared primitives (navigation statuses, wall detection, DuckDuckGo/Brave extraction, return-by-re-navigation). Load it if unsure.

## Rules

- **Read-only**: navigate, read, and click result links only — no logins, purchases, or form submissions. `browser_act` is needed only for Brave items (token click-resolution).
- **One managed page, reused**: it navigates DuckDuckGo → Brave in sequence; `browser_close` once at the end.
- **One page per engine** (cap 8 items each, ~16 raw items before merge) to bound the call budget; the single-engine skill uses two DuckDuckGo pages because it is single-engine.
- **Clean URLs only**: DuckDuckGo rows decode their `uddg` parameter; Brave rows carry opaque `/go/v1` tokens that never appear in output — only the landed `url` of a click resolution does. A Brave token navigated to directly gets Brave's "Link could not be opened"; tokens resolve only by click.
- **An engine wall degrades, never halts**: HTTP 202/403, navigation error, or bot-challenge (CAPTCHA) page → record the engine in `unavailableEngines` and continue (DuckDuckGo counts as walled only when both its lite and html tiers are walled; a 200 page with zero result rows is an empty result, not a wall). Never retry a blocked engine or tier. If both engines are unavailable, stop and run `web_search` as the degraded alternative, saying so.
- **Resolve in ascending `index`** and **verify the resolved item's row after every return** (re-extract; the item's decoded URL must still be present — rows and titles rotate between loads) — re-navigate to the engine's search URL if it changed.

## Step 1 — Search both engines (1 page each)

On the one managed page, in this order. Each navigation returns `{url, title, statusCode}` — apply the wall rules before extracting. DuckDuckGo extractions use `limit: 8`, Brave uses `limit: 12` (a result and its video thumbnail share one token — duplicate rows, effective unique yield ≈ 5–6, folded by token in Step 2); both use `maxFieldChars: 800` — URL-bearing fields (percent-encoded `uddg` hrefs, `/go/v1` tokens) must never truncate mid-value: a truncated `uddg` decodes to a wrong URL and a truncated token folds two distinct results together.

1. **DuckDuckGo**: first try the lite endpoint `https://lite.duckduckgo.com/lite/?q=<url-encoded query>` — extract with `browser_extract_list`: selector `tr:has(a.result-link)`, fields `title` → selector `a.result-link`, `url` → selector `a.result-link` attribute `href`. When that tier is walled, try `https://html.duckduckgo.com/html/?q=<url-encoded query>`: selector `#links .result`, fields `title` → selector `.result__a`, `url` → selector `.result__a` attribute `href`, `snippet` → selector `.result__snippet`. For time-bounded news queries append `df=d`/`df=w`. Either tier: URL-decode the `uddg` parameter in each `url` to get the clean real URL, and **discard rows whose decoded URL points at `duckduckgo.com/y.js`** (sponsored redirects — both tiers serve them). Both DDG tiers walled → DuckDuckGo lands in `unavailableEngines`.
2. **Brave**: `https://search.brave.com/search?q=<url-encoded query>` — navigate with `waitUntil: networkidle2` (Brave renders its result column shortly after load; extracting at `load` can see 0 rows; `browser_wait` without a selector is the alternative). Extract with `browser_extract_list`: selector `div:has(> div > a[href^="/go/"])`, fields `title` → selector `a[href^="/go/"]` (breadcrumb text precedes the article title — keep the trailing title), `url` → selector `a[href^="/go/"]` attribute `href`, `text` → (no field selector: reads the whole row). Each `url` is an **opaque `/go/v1#…` token — not a URL, not decodable, and never navigated to directly** (Brave answers "Link could not be opened"); items resolve by the Step 3 click. The row's `text` carries the source domain, a relative date (e.g. "1 month ago") and a short snippet — derive `snippet` and a relative `date` from it where legible; engine-relative dates are display hints only, and the Step 3 landed-page date probe stays the authority. A bot-challenge page, or still-0 rows after one `browser_snapshot` adaptation → unavailable.

Per-engine record: `{ engine, count, items: [{ title, source?, date?, snippet, url, pos }] }` — `pos` is the 0-based position within that engine's rows (merge order); `url` is the clean real URL for DuckDuckGo and the recorded `/go/v1` token for Brave (duplicate rows folded by token before the merge).

## Step 2 — Merge with corroboration

Deduplicate across engines by **normalized title** (lowercase, strip punctuation and repeated whitespace); fold Brave duplicate rows by their shared token; when both items carry clean URLs, also dedup by URL host + path. Keep the first occurrence's field values (prefer the one with richer snippet/date), and set `engines` to every engine that returned the item, in engine order. Order the merged list by **engine count (desc), then first-seen position**; ties break by engine order (DuckDuckGo > Brave). Assign each item a stable 0-based `index`. A blocked engine lands in `unavailableEngines`.

## Step 3 — Resolve and capture the chosen set (ascending index)

Choose the items the task needs (top N or per-angle picks; prefer two-engine corroborated items). For each:

1. **DuckDuckGo items**: `browser_navigate` to the recorded decoded URL. **Brave items**: `browser_act` click — `index` = the item's position within the current Brave rows (re-extract first to confirm alignment; a result and its thumbnail share a token), target `a[href^="/go/"]`; the returned status `url` is the clean URL (if still on the Brave domain, `browser_wait` (no selector) once and re-read; still a token → `unresolved`, note `"redirect not completed"`). A denied approval: stop click-resolving, emit what is captured, and record the remaining Brave items `unresolved` with note `"approval denied"` — never retry a denied call.
2. **Capture full text** on the landed page: `browser_extract` (no selector, `maxChars: 20000`). Paywall/bot-wall boilerplate or 401/403 → `unresolved` with a note.
3. **Date probe**: `browser_extract_list` with selector `head, article, main, body`, fields `published` → selector `meta[property="article:published_time"]` attribute `content`, `date` → selector `meta[name="date"]` attribute `content`, `when` → selector `time[datetime]` attribute `datetime` (field selectors resolve inside their row: the `head` row supplies `meta` values, the `article`/`main`/`body` rows supply visible `time` elements). First non-empty value → `published`; none → `published: null`.
4. **Return to the engine**: re-`browser_navigate` to that engine's search URL (navigating engines in engine order groups the returns). Neither engine needs session tokens; Brave appends its own `conversation=` parameter to the address bar after load, so always re-navigate to the ORIGINAL search URL you recorded. Re-extract, verify the item's row is still present (rows rotate between loads), then the next item.

## Step 4 — Emit the manifest

A **JSON object** — the handoff artifact (superset of `headless-web-search`'s array):

```json
{
  "query": "…",
  "engines": ["duckduckgo", "brave"],
  "unavailableEngines": [],
  "items": [
    {
      "index": 0,
      "title": "…",
      "source": "Reuters",
      "date": "2026-09-01",
      "published": "2026-09-01",
      "snippet": "…(≤200 chars)…",
      "type": "article",
      "url": "https://www.reuters.com/…",
      "captureMethod": "innerText",
      "fullText": "…",
      "engines": ["duckduckgo", "brave"]
    }
  ],
  "unresolved": [ { "index": 7, "title": "…", "engines": ["duckduckgo"], "note": "paywall" } ]
}
```

- `captureMethod` is always `innerText`. `type`: `article` / `video` / `qa` / `social` / `hub`.
- The primary `items` array holds only resolved items with a real `url`; failures go to `unresolved` with a `note`.
- Render a short markdown table (title → linked url, engines, date) for readability; the **JSON is the contract**.
- Methodology: record which engines answered and that the two engines searched independent indexes, so a two-engine match spans both.

## Step 5 — Clean up

`browser_close` to release the managed page.

## Failure modes

| Symptom | Action |
|---|---|
| No `browser_*` tools in catalog | Capability unavailable; offer `web_search` (single engine, snippets only) |
| DuckDuckGo 202/403, challenge page, or navigation error (one tier) | Try the other DDG tier; both walled → `unavailableEngines += duckduckgo`; continue with Brave |
| Decoded `uddg` points at `duckduckgo.com/y.js` | Sponsored redirect (both DDG tiers serve them) — discard the row, do not resolve it |
| Brave shows 0 rows right after navigation | Results render after load — navigate with `networkidle2` or `browser_wait` (no selector) first; still 0 rows after one selector adaptation → `unavailableEngines += brave` |
| Brave bot-challenge page (rare) | `unavailableEngines += brave` |
| Both engines unavailable | Stop; `web_search` as degraded alternative; say so |
| Duplicate rows sharing one Brave token | Expected — a result and its thumbnail; Step 2 folds them by token |
| Brave `/go/v1#…` token navigated to directly | Brave answers "Link could not be opened" — tokens resolve only by click |
| `browser_act` denied by approval gate (Brave) | Stop click-resolving; emit what is captured; remaining Brave items `unresolved`, note `"approval denied"`; DuckDuckGo items unaffected |
| Row list changed after return | Re-navigate to that engine's search URL, re-align, continue |
| Landed URL redirected to an unrelated domain with an unrelated title (full-page ad take-over) | `unresolved`, note `"ad hijack"`; no fact from that page may be used |
| Landed status is non-200 (e.g. 204) yet body extraction returns the article text | Trust the body; record the landed status in the manifest note |
| 0 rows on a page that renders as a normal SERP | One `browser_snapshot`, adapt selectors once; still 0 → engine unavailable; a 200 page with zero rows and no challenge markers is an empty result, not a wall |
