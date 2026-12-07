---
name: headless-web-search
description: "Default method for browser-based web search — use it for any web search task that needs a browser, including when web_search fails or hits an anti-bot wall, unless the user needs their own logged-in Chrome. Runs a DuckDuckGo search (two pages) on the built-in managed headless browser (browser_* tools; no MCP bridge or user browser) — degrading to Brave, then Bing, when an engine blocks the headless browser — resolves every row to a clean real URL (DuckDuckGo and Bing tokens decode without clicks; Brave rows resolve by click), captures each chosen page's full text while it is on screen, and emits a web-search-chrome-url-compatible JSON manifest of {title, source, date, snippet, url, fullText, published, type} plus an unresolved list with notes."
---

# Headless Web Search → Resolved URL Manifest

**This is the default method for browser-based web search**: browser search tasks start here unless the user needs their own logged-in Chrome (`web-search-chrome` / `web-search-chrome-url`, which need the mcp-chrome bridge).

Search the web through the built-in managed headless browser (the `browser_*` tools) and emit a **structured JSON manifest**: clean real URLs, each page's captured full text, and the article's own published date — the handoff artifact a separate-session fetch workflow consumes **without the browser page and without opaque redirect tokens**. No MCP bridge and no user browser: the engine sees an anonymous plain-Chrome browser, so results are not personalized; state that in any downstream methodology.

## Why this skill exists

DuckDuckGo (the default engine) embeds the real URL in every result link (`uddg=` parameter — decode it, no navigation needed), and Bing's `/ck/a` tokens embed it as a `u=a1` base64url parameter (decode it — no click). Brave's rows are the exception: their `/go/v1` links are opaque, undecodable tokens that resolve only by clicking the row, so Brave resolution is the one approval-gated step. The manifest is therefore the only output; there is no separate link-list mode.

## Preconditions

- The `browser_navigate`, `browser_act`, `browser_wait`, `browser_extract_list`, `browser_extract`, and `browser_close` tools must be in this session's catalog. If they are not, this skill cannot run: its output requires URL decoding/capture on live pages. Report the capability as unavailable and offer `web_search` as a degraded alternative (snippets only, no resolved URLs or full text). Do not loop.
- The first browser call can take a while: it launches Chrome Headless Shell, and on a fresh install downloads it first. Wait it out once.
- `browser_act` is needed only when the search ran on **Brave** (its `/go/v1` tokens resolve by click; DuckDuckGo and Bing URLs decode without one). If a `browser_act` call is denied by the session's approval gate, stop click-resolving, emit the manifest with everything captured so far, and record the remaining Brave items under `unresolved` with the note `"approval denied"`. Never retry a denied call. DuckDuckGo and Bing items are unaffected — their rows already hold the decoded URL.
- For a search in the user's own logged-in Chrome (personalized results), use `web-search-chrome` / `web-search-chrome-url` instead — they need the mcp-chrome bridge.

## Rules

- **Read-only**: navigate, read, and click result links only — no logins, purchases, or form submissions.
- **One managed page for the whole run**: every call reuses it; `browser_close` when done.
- **Never emit or pass a raw `href` token**: Bing `/ck/a` and Brave `/go/v1` tokens go into no output; only resolved final URLs (a DuckDuckGo decoded `uddg`, a Bing decoded `u=a1`, or a Brave click's landed `url`) do.
- **Wall detection**: an HTTP 202 or 403, a navigation error, or a challenge page ("complete the following challenge", an anomaly-modal CAPTCHA, or a bare "DuckDuckGo" title with no results) means that engine refused this browser — degrade to the next DDG tier, or once both tiers are walled, per Fallback engines. Never retry a walled engine or tier in this run. A 200 page with normal page furniture and zero result rows is a genuine empty result, not a wall.
- **Two pages on DuckDuckGo, one page on a fallback engine**; cap 8 rows per page (12 on Brave — its row selector yields duplicate rows per URL, so the effective unique yield is ≈ 5–6) and 200 characters per field for titles and snippets. URL-bearing extractions use `maxFieldChars: 800`: percent-encoded `uddg` hrefs, `/ck/a` tokens with long targets, and `/go/v1` tokens all overflow 200 and truncate mid-value — a truncated `uddg` decodes to a wrong URL and a truncated token folds two distinct results together.

## Step 1 — Search DuckDuckGo (two pages, lite tier first)

DuckDuckGo answers on two endpoints; try them in order and stop at the first that passes wall detection. Both embed the real URL in every result link (`uddg=` parameter), so decoding and the ad filter are shared. For "today's / this week's X" news queries, append the time filter (`df=d` past day, `df=w` past week) instead of encoding dates into the query text.

1. **Tier 1 — lite** (first priority): `browser_navigate` to `https://lite.duckduckgo.com/lite/?q=<url-encoded query>`. Extract with `browser_extract_list` (`limit: 8`, `maxFieldChars: 800`): selector `tr:has(a.result-link)`, fields `title` → selector `a.result-link`, `url` → selector `a.result-link` attribute `href` (the anchor is a descendant of the row, so the attribute resolves). The snippet sits in the row following each result row — pair it positionally with a second `browser_extract_list` (selector `tr`, one whole-row-text field) or omit `snippet` and let the Step 3 capture carry the content. Page 2: the same URL with `&s=10` appended.
2. **Tier 2 — html** (only when tier 1 is walled): `browser_navigate` to `https://html.duckduckgo.com/html/?q=<url-encoded query>`. Extract with `browser_extract_list` (`limit: 8`, `maxFieldChars: 800`): selector `#links .result`, fields `title` → selector `.result__a`, `url` → selector `.result__a` attribute `href`, `snippet` → selector `.result__snippet`. Page 2: `https://html.duckduckgo.com/html/?q=<url-encoded query>&s=10&dc=11&v=l`. A refused page 2 still yields page 1 — present it and note the missing page.
3. Both tiers: each `url` value is `…/l/?uddg=<percent-encoded>` — URL-decode the `uddg` parameter value to get the clean real URL. **Discard ad rows**: a decoded URL pointing at `duckduckgo.com/y.js` is a sponsored redirect (lite serves them too), not a result.
4. Merge the two pages of the answering tier, deduplicate by title (keep the page-1 occurrence), preserve order, and assign a stable 0-based `index` to each surviving item.

## Fallback engines (only when both DDG tiers are unavailable; try in order)

The first engine that answers is the search. Record which engine answered for the manifest's methodology.

1. **Brave**: `https://search.brave.com/search?q=<url-encoded query>` — navigate with `waitUntil: networkidle2`, because Brave renders its result column shortly after load (extracting at `load` can see 0 rows; `browser_wait` without a selector is the alternative). Extract with `browser_extract_list` (`limit: 12`, `maxFieldChars: 800` — a `/go/v1` token must never truncate mid-value; the token-fold dedup depends on the full token): selector `div:has(> div > a[href^="/go/"])`, fields `title` → selector `a[href^="/go/"]`, `url` → selector `a[href^="/go/"]` attribute `href`, `text` → (no field selector: reads the whole row). Each `url` is an **opaque `/go/v1#…` token — not a URL and not decodable**: a result and its video thumbnail often share one token (fold duplicates by token), the anchor's `title` text carries a breadcrumb before the article title (keep the trailing title), and the row's `text` carries the source domain, a relative date (e.g. "1 month ago") and a short snippet — derive `snippet` from it and set a relative `date` when one is printed. Brave items resolve by the click step (Step 3.2); the landed `url` is the clean URL. Still 0 rows after one `browser_snapshot` + selector adaptation means unavailable. Brave runs its **own independent index** (not a Google/Bing mirror), so its results are genuinely different coverage — say so downstream.
2. **Bing**: `https://www.bing.com/search?q=<url-encoded query>&setlang=en` — rows present but every field empty means a results-less shell was served: unavailable. Extract with selector `li.b_algo`, `maxFieldChars: 800` (the `/ck/a` href runs ~190 characters before the target's base64, and a 200-character news target overflows 400; the 200-char default truncates `u=a1` mid-value and makes every row undecodable), fields `title` → selector `h2`, `snippet` → selector `p`, `url` → selector `h2 a` attribute `href`. Each `href` is a `/ck/a` token whose `u` parameter embeds the real URL: strip the leading `a1`, pad with `=` to a multiple of 4, base64url-decode → the clean URL; record the decoded URL, never the token. A row with no decodable `u=a1` → `unresolved`, note `"token undecodable"` — never click to resolve. Bing also serves **query-unrelated filler** on some networks (broad queries return region-flavored results): if the returned rows are unrelated to the query, record the engine unavailable rather than presenting filler.

If both DDG tiers and all fallback engines are unavailable, report that every engine and tier blocked the headless browser, run `web_search` as the degraded alternative, and say so.

## Step 2 — Choose the resolution set

Pick the items the downstream workflow needs (top N, per-segment picks; the task decides). DuckDuckGo and Bing items already hold their decoded URL; only Brave items carry an unresolved token into Step 3.

## Step 3 — Resolve and capture, one item at a time (ascending index)

1. **DuckDuckGo and Bing items**: `browser_navigate` to the recorded decoded URL (DuckDuckGo's `uddg`, Bing's `u=a1`) — the returned status is the landed page.
2. **Brave items**: `browser_act` with `action: click`, `index` = the item's 0-based position **within the current page's rows** (re-extract first to confirm alignment; a result and its thumbnail share a token), target `a[href^="/go/"]`. The returned status is the landed page: its `url` is the clean real URL. If the status `url` is still on the Brave domain (slow redirect), `browser_wait` (no selector) once and re-read; still a token → `unresolved`, note `"redirect not completed"`. A denied approval follows the Preconditions handling.
3. For every landed page: verify the page `title` plausibly matches the result title; a mismatch means the wrong target landed — discard and say so.
4. **Capture full text** with `browser_extract` (no selector, `maxChars: 20000`): the rendered page's text. If the body is dominated by cookie/subscribe/paywall boilerplate or the status said 401/403, the item is paywalled/blocked — mark `unresolved` with a note and move on.
5. **Probe the article's own date** with `browser_extract_list`: selector `head, article, main, body`, fields `published` → selector `meta[property="article:published_time"]` attribute `content`, `date` → selector `meta[name="date"]` attribute `content`, `when` → selector `time[datetime]` attribute `datetime` (field selectors are resolved inside their row, so the `head` row supplies the `meta` values and the `article`/`main`/`body` rows supply visible `time` elements). First non-empty value wins → `published`; none → `published: null`.
6. **Return to results**: `browser_navigate` back to the recorded search URL (the answering DDG tier's page-1/2 URL, the Bing search URL, or the Brave search URL), re-extract, and verify the item you are about to resolve is still present — its decoded URL (DuckDuckGo/Bing) or its token row (Brave) still in the list. Verify by the item's row, not the first title or row count: ad slots and hub-result rotation shuffle both between loads. None of the DDG tiers or Bing needs session tokens; Brave appends its own `conversation=` parameter to the address bar after load, so always re-navigate to the ORIGINAL search URL you recorded, not the current address.

## Step 4 — Emit the manifest

Output the resolved set as a **JSON array** — the handoff artifact a separate-session fetch workflow parses:

```json
[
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
    "fullText": "…(captured article body; may be long)…"
  }
]
```

- `captureMethod` is always `innerText` (the rendered DOM's text).
- `fullText` is the captured body; long is fine — the downstream workflow reads it instead of re-navigating. Cap at ~20 000 characters when needed and note the cap; never drop the field.
- `published` (the article's own date) is preferred over the search-result `date` for time-window checks; keep both.
- `type`: `article` / `video` / `qa` / `social` / `hub`.
- Include **only** resolved items with a real `url` in the primary array; list failures (paywall, interstitial, redirect-not-completed, token undecodable, approval denied) in a separate `unresolved` array with a `note`.
- Also render a short markdown table (title → linked url, source, date) for readability. The **JSON is the contract**.
- Do not include `href` tokens anywhere in the output.

## Step 5 — Clean up

`browser_close` to release the managed page.

## Failure modes

| Symptom | Action |
|---|---|
| No `browser_*` tools in catalog | Capability unavailable; offer `web_search` (snippets only) |
| First browser call very slow | Chrome Headless Shell download/launch — wait it out once |
| DuckDuckGo 202/403, challenge page, or navigation error | That DDG tier unavailable — try the other tier; both walled → Brave, then Bing; never retry a walled tier |
| Decoded `uddg` points at `duckduckgo.com/y.js` | Sponsored redirect (both DDG tiers serve them) — discard the row, do not resolve it |
| Bing rows with empty fields | Results-less shell — engine unavailable (it is the last fallback tier: all engines exhausted) |
| Bing row has no decodable `u=a1` | `unresolved`, note `"token undecodable"`; never click to resolve |
| Bing rows unrelated to the query | Bing filler on this network — record the engine unavailable; never present filler as results |
| Brave shows 0 rows right after navigation | Results render after load — `browser_wait` (no selector) or navigate with `networkidle2`, re-extract; still 0 after one selector adaptation → engine unavailable |
| Brave `/go/v1#…` token navigated to directly | Brave answers "Link could not be opened" — tokens are opaque and resolve only by click, never by navigation |
| Brave CAPTCHA/bot-challenge page (rare) | Engine unavailable — never retry a blocked engine |
| Consent/interstitial instead of the article | `unresolved`, note `"interstitial"`; do not solve it |
| Landed URL redirected to an unrelated domain with an unrelated title (full-page ad take-over) | `unresolved`, note `"ad hijack"`; no fact from that page may be used, even if the original result looked right |
| Landed status is non-200 (e.g. 204) yet body extraction returns the article text | Trust the body; record the landed status in the manifest note |
| Row list changed after return | Re-navigate to the search URL, re-extract, re-align indices, continue |
| 0 rows on a page that renders as a normal SERP | One `browser_snapshot`, adapt selectors once, else treat the tier/engine as unavailable; a 200 page with zero rows and no challenge markers is a genuine empty result |
| `browser_act` denied by approval gate (Brave only) | Stop click-resolving; emit what is captured; remaining Brave items `unresolved`, note `"approval denied"`; DuckDuckGo/Bing items unaffected |
| Both DDG tiers and all fallback engines unavailable | Stop; `web_search` as degraded alternative; say so |
| Extraction reports `truncated` | Raise `limit`/`maxFieldChars` once if more is genuinely needed |
