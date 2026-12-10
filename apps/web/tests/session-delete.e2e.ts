// Web e2e scenario: the sidebar session row menu permanently deletes a
// session behind a confirmation dialog — the live agent detaches, the durable
// log leaves the persistence root, and the row disappears. Zero model calls:
// the scenario boots the shipped Web composition, seeds a recorded session,
// and exercises the real row menu, dialog, RPC, and pushed removal frame.
import { readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { ZH_BROWSER_LOCALE, connectFreshWorkspaceZh, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/session-delete', import.meta.url))
const UI_EXPECTED = join(SNAPSHOT_DIR, 'ui.expected.md')
const FIXTURE = fileURLToPath(new URL('./snapshots/lifecycle-chrome/session.jsonl', import.meta.url))
const SESSION_ID = 'session-delete-e2e'
const MODE = webSnapshotMode()

/** Every path under the persistence root that names the seeded session. */
async function sessionPaths(root: string): Promise<string[]> {
  if (!existsSync(root)) return []
  const found: string[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      // The session id names its directory; the log file lives inside it.
      else if (path.includes(SESSION_ID)) found.push(path)
    }
  }
  await walk(root)
  return found
}

describe('web e2e: session deletion from the row menu', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, await readFile(FIXTURE, 'utf8'), SESSION_ID)
    browser = await chromium.launch(process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH === undefined
      ? {}
      : { executablePath: process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH })
    // Keep the product default Chinese locale: the golden pins the actual
    // registered dictionary rather than a test-local translation callback.
    page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE })
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    // Connect the workspace the seed's cwd names (the helper would otherwise
    // connect a `<root>/workspace` child the seed does not live in).
    await connectFreshWorkspaceZh(
      page,
      scaffold.workspaceCwd.split('/').slice(0, -1).join('/'),
      scaffold.workspaceCwd.split('/').pop(),
    )
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('deletes the seeded session behind the confirmation dialog and drops its log', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-delete'))
    // A cold seeded session has no projection-cache title yet: its row (and
    // the dialog prefill) carries the cwd-basename fallback title.
    const workspaceBase = scaffold.workspaceCwd.split('/').pop()!
    // Flat mode renders every session as a top-level row: group expansion
    // state is store-driven and not worth racing for one row.
    await page.getByRole('button', { name: '视图选项' }).click()
    await page.getByRole('menuitem', { name: '单列表' }).click()
    // The row's action button is reveal-on-hover: hover the row first.
    const row = page.getByRole('treeitem').filter({ hasText: workspaceBase })
    await row.waitFor({ timeout: 15_000 })
    await row.hover()
    const rowAction = page.getByRole('button', { name: `会话“${workspaceBase}”的操作` })
    // The seeded session's log is materialized before the deletion.
    expect(await sessionPaths(scaffold.persistenceRoot)).not.toEqual([])

    await rowAction.click()
    await page.getByRole('menuitem', { name: '删除会话' }).click()

    const dialog = page.getByRole('dialog', { name: '删除会话' })
    await dialog.waitFor({ timeout: 10_000 })
    const dialogText = await dialog.textContent()
    expect(dialogText).toContain(`将永久删除“${workspaceBase}”及其会话记录`)
    const snapshot = await captureStableAria(page, '[role="dialog"]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(UI_EXPECTED, snapshot, MODE)

    await dialog.getByRole('button', { name: '删除会话' }).click()
    // The local echo drops the row without waiting for a list refresh.
    await expect.poll(async () => await rowAction.count(), { timeout: 10_000 }).toBe(0)
    // The durable log is gone from the persistence root.
    await expect.poll(() => sessionPaths(scaffold.persistenceRoot), { timeout: 10_000 }).toEqual([])
    // The dialog closes when the RPC resolves — poll, never sample once.
    await expect.poll(() => dialog.count(), { timeout: 10_000 }).toBe(0)
  }, 60_000)

  it('keeps its snapshot inventory closed', async () => {
    expect(tripwire.warnings).toEqual([])
    expect(tripwire.pageErrors).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, ['ui.expected.md'])
  })
})
