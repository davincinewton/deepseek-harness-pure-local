/**
 * System browser detection: a desktop Chrome or Chromium installation usable
 * as the headless browser when no Chrome Headless Shell is cached. puppeteer
 * launches any Chromium-family binary with the same `--headless` flag the
 * provisioned shell accepts, so a detected system browser needs no separate
 * launch path. Candidates are validated by executable magic number
 * (ELF/Mach-O/MZ), which rejects shell-script wrappers — e.g. an Ubuntu
 * `chromium-browser` snap stub on a host without a working snapd — that exist
 * but are not browser binaries.
 * @module @deepseek-ai/dsh-browser-puppeteer/system-browser
 */

import { closeSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * The search environment detection probes; every field defaults to this
 * process, and tests inject synthetic values to stay host-independent.
 */
export interface SystemBrowserSearch {
  /** OS whose installation layout to probe. Default: `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Home directory scanned for user-scoped installs. Default: `os.homedir()`. */
  readonly homeDir?: string
  /** Environment the Windows install roots read. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** `PATH` content scanned for browser names. Default: the environment's `PATH`. */
  readonly pathEnv?: string
}

/** Known install locations per platform, Chrome family before Chromium. */
const LINUX_INSTALL_PATHS = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/opt/google/chrome/chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
] as const

const DARWIN_INSTALL_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
] as const

const DARWIN_HOME_APPS = [
  'Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'Applications/Chromium.app/Contents/MacOS/Chromium',
] as const

/** Windows install roots, in lookup order; each holds Chrome and Chromium. */
const WINDOWS_ROOT_ENV = ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'] as const

/** Browser binary names scanned on `PATH`, Chrome family before Chromium. */
const PATH_NAMES: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  linux: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
  darwin: ['google-chrome', 'chromium'],
  win32: ['chrome.exe', 'chromium.exe'],
}

/** Executable magic numbers per platform: the leading bytes of a launchable binary. */
const LINUX_MAGICS: readonly (readonly number[])[] = [[0x7f, 0x45, 0x4c, 0x46]]
const WIN32_MAGICS: readonly (readonly number[])[] = [[0x4d, 0x5a]]
const DARWIN_MAGICS: readonly (readonly number[])[] = [
  [0xca, 0xfe, 0xba, 0xbe], // fat binary (LE)
  [0xbe, 0xba, 0xfe, 0xca], // fat binary (BE)
  [0xcf, 0xfa, 0xed, 0xfe], // 64-bit (LE)
  [0xfe, 0xed, 0xfa, 0xcf], // 64-bit (BE)
  [0xce, 0xfa, 0xed, 0xfe], // 32-bit (LE)
  [0xfe, 0xed, 0xfa, 0xce], // 32-bit (BE)
]

/**
 * Every candidate executable path for a search, in probe order: known install
 * locations first, then `PATH`-scanned names (name-major, directory-minor).
 * Windows roots come from the environment, so a synthetic environment yields
 * fully deterministic candidates on every host.
 * @param search - platform/home/environment overrides; defaults describe this process.
 * @returns the candidate paths, empty when the platform has no table.
 */
export function systemBrowserCandidates(search?: SystemBrowserSearch): string[] {
  const platform = search?.platform ?? process.platform
  const homeDir = search?.homeDir ?? homedir()
  const env = search?.env ?? process.env
  const pathEnv = search?.pathEnv ?? env.PATH ?? ''
  const candidates: string[] = []
  if (platform === 'linux') {
    candidates.push(...LINUX_INSTALL_PATHS)
  } else if (platform === 'darwin') {
    candidates.push(...DARWIN_INSTALL_PATHS)
    for (const app of DARWIN_HOME_APPS) candidates.push(join(homeDir, app))
  } else if (platform === 'win32') {
    for (const root of WINDOWS_ROOT_ENV) {
      const base = env[root]
      if (base !== undefined) candidates.push(join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    }
    for (const root of WINDOWS_ROOT_ENV) {
      const base = env[root]
      if (base !== undefined) candidates.push(join(base, 'Chromium', 'Application', 'chrome.exe'))
    }
  }
  const names = PATH_NAMES[platform]
  if (names !== undefined && pathEnv.length > 0) {
    const dirs = pathEnv.split(platform === 'win32' ? ';' : ':')
    for (const name of names) {
      for (const dir of dirs) {
        if (dir.length > 0) candidates.push(join(dir, name))
      }
    }
  }
  return candidates
}

/** True when `header` starts with `prefix`. */
function startsWithMagic(header: Buffer, prefix: readonly number[]): boolean {
  return prefix.every((byte, index) => header[index] === byte)
}

/**
 * Whether `path` is a launchable browser binary for `platform`: readable and
 * carrying a matching executable magic number. Missing entries, directories,
 * script wrappers, and short files fail.
 * @param path - candidate executable path.
 * @param platform - OS whose binary format to expect.
 * @returns whether the path can serve as a browser binary.
 */
export function isBrowserExecutable(path: string, platform: NodeJS.Platform): boolean {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const header = Buffer.alloc(4)
    return readSync(fd, header, 0, 4, 0) === 4 && hasBrowserMagic(header, platform)
  } catch {
    // Missing, unreadable, or a directory: nothing launchable at this path.
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Whether `header` matches any executable magic number for `platform`. */
function hasBrowserMagic(header: Buffer, platform: NodeJS.Platform): boolean {
  if (platform === 'linux') return LINUX_MAGICS.some(magic => startsWithMagic(header, magic))
  if (platform === 'win32') return WIN32_MAGICS.some(magic => startsWithMagic(header, magic))
  if (platform === 'darwin') return DARWIN_MAGICS.some(magic => startsWithMagic(header, magic))
  return false
}

/**
 * The first detected system browser executable, or `undefined` when no Chrome
 * or Chromium installation is found. Detection never downloads: provisioning
 * owns the download decision.
 * @param search - platform/home/environment overrides; defaults describe this process.
 * @returns an executable browser path, or `undefined`.
 */
export function detectSystemBrowser(search?: SystemBrowserSearch): string | undefined {
  const platform = search?.platform ?? process.platform
  return systemBrowserCandidates(search).find(candidate => isBrowserExecutable(candidate, platform))
}
