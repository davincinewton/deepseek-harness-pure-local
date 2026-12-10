/**
 * session.delete and the workspace-delete cascade through the composed Host:
 * live agents dispose through the retained handle, durable logs delete through
 * the persistence backend, and the workspace registry releases every reference.
 * The persistence peer is a controllable fake (list/delete/locate); the agent
 * factory gives each created session a child fiber, so handle disposal detaches
 * the session exactly like the real lifecycle.
 */

import { existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentFactory, AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import type { HostFrame } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { RpcRequest, RpcResponse } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`delete-${String(nextRpc++)}`), payload }
}

function expectOk<T>(response: RpcResponse<T>): T {
  if (!response.result.ok) throw new Error(`expected ok, got: ${JSON.stringify(response.result.error)}`)
  expect(response.result.ok).toBe(true)
  return response.result.value
}

function stubAgent(session: Session): Agent {
  return {
    id: session.id,
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    ctx: new Context(),
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: job => job(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

/** The controllable persistence peer: entries double as the durable listing. */
interface PersistenceFake {
  entries: Map<string, SessionHeader>
  deleteCalls: SessionId[]
  service: Record<string, unknown>
}

function persistenceFake(): PersistenceFake {
  const entries = new Map<string, SessionHeader>()
  const deleteCalls: SessionId[] = []
  return {
    entries,
    deleteCalls,
    service: {
      entries,
      deleteCalls,
      list: () => Promise.resolve([...entries.values()]),
      delete: (id: SessionId) => {
        deleteCalls.push(id)
        entries.delete(id)
        return Promise.resolve()
      },
      // locate() undefined keeps the list's cold blank-probe off the fake.
      locate: () => undefined,
    },
  }
}

function headerFor(id: SessionId, cwd: string, extra: Partial<SessionHeader> = {}): SessionHeader {
  return {
    version: 0,
    id,
    createdAt: 1000,
    cwd,
    ...extra,
  }
}

/** Disposal behavior knob: never settles, settles once the owner cancels, or rejects. */
type HangDisposal = 'never' | 'after-cancel' | 'reject'

/** Compose the API over real Session, Agent, Storage, Domain, and Workspace services. */
async function harness(
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-delete-'))),
  opts: { disposeSettleMs?: number; hangDisposal?: HangDisposal } = {},
) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  const persistence = persistenceFake()
  ctx.provide('sessionPersistence', persistence.service as never)
  await ctx.plugin(WorkspaceRegistry)

  // Each created session lives in its OWN child fiber: disposing the handle's
  // fiber detaches the session (and emits session/disposed), mirroring the
  // real agent lifecycle the retained AgentHandle capability drives.
  const factory: AgentFactory = {
    async createAgent(_ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
      let session!: Session
      let agent!: Agent
      const fiber = await ctx.plugin(Object.assign((inner: Context) => {
        session = inner.sessions.create(
          options.sessionId,
          options.meta === undefined ? {} : { meta: options.meta },
        )
        agent = stubAgent(session)
        inner.agents.register(agent)
      }, { inject: ['sessions', 'agents'] }))
      if (opts.hangDisposal === 'never') {
        return { agent, dispose: () => new Promise<void>(() => {}) }
      }
      if (opts.hangDisposal === 'after-cancel') {
        let unhang: (() => void) | undefined
        agent.cancel = () => { unhang?.() }
        return { agent, dispose: () => new Promise<void>((resolve) => { unhang = resolve }) }
      }
      if (opts.hangDisposal === 'reject') {
        return { agent, dispose: () => Promise.reject(new Error('drain failed')) }
      }
      return {
        agent,
        dispose: () => fiber.dispose(),
      }
    },
    async resume() {
      throw new Error('test harness resumes nothing: every source is created live')
    },
  }
  ctx.agents.setFactory(factory)
  const api = createApiProxy(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
    cwd: root,
    ...(opts.disposeSettleMs === undefined ? {} : { disposeSettleMs: opts.disposeSettleMs }),
  })
  return { api, ctx, persistence, root }
}

/** Drain host frames until `predicate` matches; returns the matching frame. */
async function nextMatchingFrame(
  stream: AsyncIterator<RpcRequest<HostFrame>>,
  predicate: (frame: RpcRequest<HostFrame>) => boolean,
): Promise<RpcRequest<HostFrame>> {
  for (;;) {
    const next = await stream.next()
    if (next.done === true) throw new Error('Host stream ended before the expected frame')
    if (predicate(next.value)) return next.value
  }
}

describe('session.delete', () => {
  it('deletes a live session: the agent disposes, the log deletes, and the row disappears', async () => {
    const { api, ctx, persistence, root } = await harness()
    const sessionId = SessionId('session-delete-live')
    mkdirSync(join(root, 'proj'))
    expectOk(await api.sessions.create(request({ cwd: join(root, 'proj'), sessionId })))
    persistence.entries.set(sessionId, headerFor(sessionId, join(root, 'proj')))

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const removed = nextMatchingFrame(
      stream,
      frame => frame.payload.type === 'host/session-removed' && frame.payload.sessionId === sessionId,
    )

    expect(expectOk(await api.sessions.delete(request({ sessionId })))).toEqual({ deleted: true })
    expect(await removed).toBeDefined()
    expect(persistence.deleteCalls).toEqual([sessionId])
    expect(persistence.entries.has(sessionId)).toBe(false)
    expect(ctx.agents.get(sessionId)).toBeUndefined()
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
    expect(expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId)).not.toContain(sessionId)
    abort.abort()
  })

  it('deletes a cold session without resuming it', async () => {
    const { api, ctx, persistence, root } = await harness()
    const sessionId = SessionId('session-delete-cold')
    const cwd = join(root, 'cold')
    mkdirSync(cwd)
    persistence.entries.set(sessionId, headerFor(sessionId, cwd))

    expect(expectOk(await api.sessions.delete(request({ sessionId })))).toEqual({ deleted: true })
    expect(persistence.deleteCalls).toEqual([sessionId])
    expect(ctx.agents.get(sessionId)).toBeUndefined()
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
  })

  it('rejects an unknown identity with session-not-found', async () => {
    const { api, persistence } = await harness()
    const sessionId = SessionId('session-delete-missing')
    const response = await api.sessions.delete(request({ sessionId }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) {
      expect(response.result.error).toMatchObject({
        code: 'session-not-found',
        details: { sessionId },
      })
    }
    expect(persistence.deleteCalls).toEqual([])
  })

  it('rejects a subagent-owned identity with the routing fence', async () => {
    const { api, ctx, persistence, root } = await harness()
    const cwd = join(root, 'child')
    mkdirSync(cwd)
    // Live subagent child: origin on the header the live session carries.
    const liveChild = SessionId('session-delete-child-live')
    ctx.sessions.create(liveChild, { meta: { cwd, origin: 'subagent' } })
    ctx.agents.register(stubAgent(ctx.sessions.get(liveChild) as Session))
    persistence.entries.set(liveChild, headerFor(liveChild, cwd, { origin: 'subagent' }))
    const live = await api.sessions.delete(request({ sessionId: liveChild }))
    expect(live.result.ok).toBe(false)
    if (!live.result.ok) expect(live.result.error.code).toBe('agent-busy')

    // Cold subagent child: the persisted header alone fences it.
    const coldChild = SessionId('session-delete-child-cold')
    persistence.entries.set(coldChild, headerFor(coldChild, cwd, { origin: 'subagent' }))
    const cold = await api.sessions.delete(request({ sessionId: coldChild }))
    expect(cold.result.ok).toBe(false)
    if (!cold.result.ok) expect(cold.result.error.code).toBe('agent-busy')
    expect(persistence.deleteCalls).toEqual([])
  })

  it('fails loud on a live identity this Host entry does not own', async () => {
    const { api, ctx, persistence, root } = await harness()
    const cwd = join(root, 'foreign')
    mkdirSync(cwd)
    const sessionId = SessionId('session-delete-foreign')
    // Registered outside the factory: no retained disposal capability exists.
    const session = ctx.sessions.create(sessionId, { meta: { cwd } })
    ctx.agents.register(stubAgent(session))
    persistence.entries.set(sessionId, headerFor(sessionId, cwd))

    const response = await api.sessions.delete(request({ sessionId }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('internal')
    expect(persistence.deleteCalls).toEqual([])
    expect(ctx.agents.get(sessionId)).toBeDefined()
  })

  it('fails loud when the deployment mounts no persistence backend', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const api = createApiProxy(ctx, {
      defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
      cwd: '/tmp',
    })
    const response = await api.sessions.delete(request({ sessionId: SessionId('any-session') }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) {
      expect(response.result.error.code).toBe('internal')
      expect(response.result.error.message).toContain('no session-persistence backend')
    }
    await ctx.fiber.dispose()
  })

  it('bounds a wedged disposal: cancel interrupts, the second bound expires, the session survives', async () => {
    const { api, ctx, persistence, root } = await harness(undefined, { disposeSettleMs: 50, hangDisposal: 'never' })
    const cwd = join(root, 'wedged')
    mkdirSync(cwd)
    const sessionId = SessionId('session-delete-wedged')
    expectOk(await api.sessions.create(request({ cwd, sessionId })))
    persistence.entries.set(sessionId, headerFor(sessionId, cwd))

    const response = await api.sessions.delete(request({ sessionId }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) {
      expect(response.result.error.code).toBe('internal')
      expect(response.result.error.message).toContain('disposal did not settle')
    }
    expect(persistence.deleteCalls).toEqual([])
    expect(ctx.agents.get(sessionId)).toBeDefined()
    expect(ctx.sessions.get(sessionId)).toBeDefined()
  })

  it('completes the delete when disposal settles after the cancel interruption', async () => {
    const { api, persistence, root } = await harness(undefined, { disposeSettleMs: 50, hangDisposal: 'after-cancel' })
    const cwd = join(root, 'unwedged')
    mkdirSync(cwd)
    const sessionId = SessionId('session-delete-after-cancel')
    expectOk(await api.sessions.create(request({ cwd, sessionId })))
    persistence.entries.set(sessionId, headerFor(sessionId, cwd))

    expect(expectOk(await api.sessions.delete(request({ sessionId })))).toEqual({ deleted: true })
    expect(persistence.deleteCalls).toEqual([sessionId])
  })

  it('propagates a disposal rejection to the carrier', async () => {
    const { api, persistence, root } = await harness(undefined, { hangDisposal: 'reject' })
    const cwd = join(root, 'rejecting')
    mkdirSync(cwd)
    const sessionId = SessionId('session-delete-reject')
    expectOk(await api.sessions.create(request({ cwd, sessionId })))
    persistence.entries.set(sessionId, headerFor(sessionId, cwd))

    await expect(api.sessions.delete(request({ sessionId }))).rejects.toThrow('drain failed')
    expect(persistence.deleteCalls).toEqual([])
  })

  it('releases the archive slot and workspace membership of a deleted session', async () => {
    const { api, ctx, persistence, root } = await harness()
    const cwd = join(root, 'archived-home')
    mkdirSync(cwd)
    const workspace = expectOk(await api.workspace.create(request({ path: cwd }))).workspace
    const sessionId = SessionId('session-delete-archived')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    persistence.entries.set(sessionId, headerFor(sessionId, cwd))
    expect(expectOk(await api.workspace.archiveSession(request({ sessionId }))).archivedSessionIds)
      .toEqual([sessionId])

    expect(expectOk(await api.sessions.delete(request({ sessionId })))).toEqual({ deleted: true })
    expect(persistence.deleteCalls).toEqual([sessionId])
    const listed = expectOk(await api.workspace.list(request({})))
    expect(listed.archivedSessionIds).toEqual([])
    expect(listed.items[0]?.sessionIds).toEqual([])
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
  })
})

describe('workspace.delete cascade', () => {
  it('deletes the workspace sessions with it, keeps the folder, and streams the removals', async () => {
    const { api, ctx, persistence, root } = await harness()
    const dir = join(root, 'cascade')
    mkdirSync(dir)
    const workspace = expectOk(await api.workspace.create(request({ path: dir }))).workspace
    const first = SessionId('session-cascade-first')
    const second = SessionId('session-cascade-second')
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId: first })))
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId: second })))
    persistence.entries.set(first, headerFor(first, dir))
    persistence.entries.set(second, headerFor(second, dir))

    const abort = new AbortController()
    const stream: AsyncIterator<RpcRequest<HostFrame>> =
      api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const removedFirst = nextMatchingFrame(
      stream,
      frame => frame.payload.type === 'host/session-removed' && frame.payload.sessionId === first,
    )
    const workspaceRemoved = nextMatchingFrame(
      stream,
      frame => frame.payload.type === 'host/workspace-removed',
    )

    expect(expectOk(await api.workspace.delete(request({ workspaceId: workspace.workspaceId })))).toEqual({ deleted: true })
    await removedFirst
    expect(await workspaceRemoved).toMatchObject({
      payload: { type: 'host/workspace-removed', workspaceId: workspace.workspaceId },
    })
    expect(persistence.deleteCalls).toEqual(expect.arrayContaining([first, second]))
    expect(expectOk(await api.workspace.list(request({}))).items).toEqual([])
    expect(expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId))
      .not.toContain(first)
    expect(ctx.agents.get(first)).toBeUndefined()
    expect(ctx.agents.get(second)).toBeUndefined()
    expect(existsSync(dir)).toBe(true)
    abort.abort()
  })

  it('tolerates an already-gone member and skips a subagent-owned one', async () => {
    const { api, ctx, persistence, root } = await harness()
    const dir = join(root, 'cascade-mixed')
    mkdirSync(dir)
    const workspace = expectOk(await api.workspace.create(request({ path: dir }))).workspace
    // Tracked by the record, then its log vanishes externally: a retry after a
    // partial failure must not fail the cascade.
    const gone = SessionId('session-cascade-gone')
    persistence.entries.set(gone, headerFor(gone, dir))
    await ctx.workspaceRegistry.get(workspace.workspaceId)?.attachSession(gone)
    persistence.entries.delete(gone)
    // A subagent child belongs to its parent's activation lifecycle: it
    // survives the cascade instead of failing it.
    const owned = SessionId('session-cascade-owned')
    persistence.entries.set(owned, headerFor(owned, dir, { origin: 'subagent' }))
    ctx.sessions.create(owned, { meta: { cwd: dir, origin: 'subagent' } })
    ctx.agents.register(stubAgent(ctx.sessions.get(owned) as Session))
    await ctx.workspaceRegistry.get(workspace.workspaceId)?.attachSession(owned)

    expect(expectOk(await api.workspace.delete(request({ workspaceId: workspace.workspaceId })))).toEqual({ deleted: true })
    expect(persistence.deleteCalls).toEqual([])
    expect(expectOk(await api.workspace.list(request({}))).items).toEqual([])
    // The skipped child survives with its log intact.
    expect(ctx.sessions.get(owned)).toBeDefined()
    expect(persistence.entries.has(owned)).toBe(true)
  })

  it('fails the cascade on a member this Host cannot dispose and keeps the workspace', async () => {
    const { api, ctx, persistence, root } = await harness()
    const dir = join(root, 'cascade-blocked')
    mkdirSync(dir)
    const workspace = expectOk(await api.workspace.create(request({ path: dir }))).workspace
    const sessionId = SessionId('session-cascade-blocked')
    // Registered outside the factory: no retained disposal capability exists.
    const session = ctx.sessions.create(sessionId, { meta: { cwd: dir } })
    ctx.agents.register(stubAgent(session))
    persistence.entries.set(sessionId, headerFor(sessionId, dir))
    await ctx.workspaceRegistry.get(workspace.workspaceId)?.attachSession(sessionId)

    const response = await api.workspace.delete(request({ workspaceId: workspace.workspaceId }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('internal')
    // The registration and the member both survive the failed cascade.
    expect(expectOk(await api.workspace.list(request({}))).items).toHaveLength(1)
    expect(ctx.sessions.get(sessionId)).toBeDefined()
    expect(persistence.deleteCalls).toEqual([])
  })
})
