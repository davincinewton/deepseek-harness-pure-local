/**
 * System browser detection: candidate tables per platform, executable-magic
 * validation against real temporary files, and end-to-end detection through
 * injected Windows layouts and PATH scans — the deterministic lanes, since a
 * host's own system Chrome must not decide a test outcome.
 */

import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as plugin from '@deepseek-ai/dsh-browser-puppeteer'

const ELF = [0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]
const MZ = [0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]
const FAT_MACHO = [0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02]
const THIN_MACHO = [0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]

describe('systemBrowserCandidates', () => {
  it('lists the Linux install locations, then PATH names name-major across directories', () => {
    // The trailing empty PATH segment must not produce a bare-name candidate.
    const candidates = plugin.systemBrowserCandidates({ platform: 'linux', pathEnv: '/opt/bin:' })
    expect(candidates.slice(0, 6)).toEqual([
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    ])
    expect(candidates.slice(6)).toEqual([
      'google-chrome',
      'google-chrome-stable',
      'chromium',
      'chromium-browser',
    ].map(name => join('/opt/bin', name)))
  })

  it('lists the macOS install locations plus the injected home directory', () => {
    expect(plugin.systemBrowserCandidates({ platform: 'darwin', homeDir: '/Users/test', pathEnv: '' })).toEqual([
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      join('/Users/test', 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      join('/Users/test', 'Applications/Chromium.app/Contents/MacOS/Chromium'),
    ])
  })

  it('builds Windows install paths from the present environment roots, Chrome before Chromium', () => {
    // PROGRAMFILES(X86) is absent: its root must be skipped, not guessed.
    const candidates = plugin.systemBrowserCandidates({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
      pathEnv: '',
    })
    expect(candidates).toEqual([
      join('C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join('C:\\Users\\test\\AppData\\Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join('C:\\Program Files', 'Chromium', 'Application', 'chrome.exe'),
      join('C:\\Users\\test\\AppData\\Local', 'Chromium', 'Application', 'chrome.exe'),
    ])
  })

  it('scans the win32 PATH on semicolons', () => {
    expect(plugin.systemBrowserCandidates({ platform: 'win32', env: {}, pathEnv: 'C:\\one;C:\\two' })).toEqual([
      join('C:\\one', 'chrome.exe'),
      join('C:\\two', 'chrome.exe'),
      join('C:\\one', 'chromium.exe'),
      join('C:\\two', 'chromium.exe'),
    ])
  })

  it('treats a missing PATH as empty', () => {
    expect(plugin.systemBrowserCandidates({ platform: 'linux', env: {} })).toEqual([
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    ])
  })

  it('has no candidates for a platform without a table', () => {
    expect(plugin.systemBrowserCandidates({ platform: 'freebsd' })).toEqual([])
  })

  it('defaults every field to this process without throwing', () => {
    expect(() => plugin.systemBrowserCandidates()).not.toThrow()
  })
})

describe('isBrowserExecutable', () => {
  async function tmpRoot(): Promise<string> {
    return mkdtemp(join(tmpdir(), 'dsh-system-browser-'))
  }

  async function binary(root: string, name: string, bytes: readonly number[]): Promise<string> {
    const path = join(root, name)
    await writeFile(path, Buffer.from(bytes))
    return path
  }

  it('accepts a binary whose magic matches the queried platform', async () => {
    const root = await tmpRoot()
    const elf = await binary(root, 'chrome', ELF)
    expect(plugin.isBrowserExecutable(elf, 'linux')).toBe(true)
    expect(plugin.isBrowserExecutable(elf, 'win32')).toBe(false)
    expect(plugin.isBrowserExecutable(elf, 'darwin')).toBe(false)
    const mz = await binary(root, 'chrome.exe', MZ)
    expect(plugin.isBrowserExecutable(mz, 'win32')).toBe(true)
    expect(plugin.isBrowserExecutable(mz, 'linux')).toBe(false)
    const fat = await binary(root, 'Google Chrome', FAT_MACHO)
    expect(plugin.isBrowserExecutable(fat, 'darwin')).toBe(true)
    const thin = await binary(root, 'Chromium', THIN_MACHO)
    expect(plugin.isBrowserExecutable(thin, 'darwin')).toBe(true)
    await rm(root, { recursive: true, force: true })
  })

  it('rejects a script wrapper, a missing entry, a directory, a short file, and an unknown platform', async () => {
    const root = await tmpRoot()
    // A snap-style wrapper: present and readable, but a shell script, not a binary.
    const script = await binary(root, 'chromium-browser', [...Buffer.from('#!/bin/sh\nexit 0\n')])
    expect(plugin.isBrowserExecutable(script, 'linux')).toBe(false)
    expect(plugin.isBrowserExecutable(join(root, 'missing'), 'linux')).toBe(false)
    expect(plugin.isBrowserExecutable(root, 'linux')).toBe(false)
    const short = await binary(root, 'short', [0x7f, 0x45])
    expect(plugin.isBrowserExecutable(short, 'linux')).toBe(false)
    const elf = await binary(root, 'chrome2', ELF)
    expect(plugin.isBrowserExecutable(elf, 'freebsd')).toBe(false)
    await rm(root, { recursive: true, force: true })
  })
})

describe('detectSystemBrowser', () => {
  it('finds the Chrome install through an injected Windows layout, Chrome roots before Chromium', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-system-browser-e2e-'))
    try {
      const programFiles = join(root, 'pf')
      const localAppData = join(root, 'la')
      await mkdir(join(programFiles, 'Google', 'Chrome', 'Application'), { recursive: true })
      await writeFile(join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'), Buffer.from(MZ))
      await mkdir(join(localAppData, 'Chromium', 'Application'), { recursive: true })
      await writeFile(join(localAppData, 'Chromium', 'Application', 'chrome.exe'), Buffer.from(MZ))
      expect(plugin.detectSystemBrowser({
        platform: 'win32',
        env: { PROGRAMFILES: programFiles, LOCALAPPDATA: localAppData },
        pathEnv: '',
      })).toBe(join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('falls through an unusable root to the PATH scan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-system-browser-path-'))
    try {
      const bin = join(root, 'bin')
      await mkdir(bin, { recursive: true })
      await writeFile(join(bin, 'chrome.exe'), Buffer.from(MZ))
      // The PROGRAMFILES root exists but holds no binary: the magic check
      // rejects it and detection continues down the candidate list.
      await mkdir(join(root, 'pf', 'Google', 'Chrome', 'Application'), { recursive: true })
      expect(plugin.detectSystemBrowser({
        platform: 'win32',
        env: { PROGRAMFILES: join(root, 'pf') },
        pathEnv: bin,
      })).toBe(join(bin, 'chrome.exe'))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('returns undefined when nothing matches', async () => {
    expect(plugin.detectSystemBrowser({ platform: 'freebsd' })).toBeUndefined()
  })

  it('defaults to this process: a found path is an executable browser binary here', () => {
    // Host-dependent (a host with system Chrome resolves it); the contract is
    // that whatever is found passes the executable check on this host.
    const found = plugin.detectSystemBrowser()
    if (found !== undefined) expect(plugin.isBrowserExecutable(found, process.platform)).toBe(true)
  })
})
