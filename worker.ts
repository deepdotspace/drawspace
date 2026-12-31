/**
 * App Worker — Hono-based Cloudflare Worker for DeepSpace apps.
 *
 * Each app owns its RecordRoom DOs. Schemas are baked in at deploy time.
 *
 * Handles:
 *   - WebSocket → app's own RecordRoom DO (real-time data)
 *   - Auth proxy → auth-worker (same-origin cookies)
 *   - Integration proxy → api-worker (LLM, search, etc.)
 *   - AI chat (Vercel AI SDK + DeepSpace proxy)
 *   - Server actions (app-defined, bypass user RBAC)
 *   - Scoped R2 file storage
 *   - HMAC-authenticated cron
 *   - Static asset serving with SPA fallback
 */

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import {
  apiWorkerFetch,
  authenticatedRoomRequest,
  authWorkerFetch,
  BROWSER_PROXY_ROUTES,
  createActionTools,
  integrationConfig,
  integrationHeaders,
  integrationPath,
  isPlatformReservedPath,
  lookupOwn,
  platformWorkerFetch,
  resolveAppMembership,
  resolveSessionReadAuth,
  SAFE_PATH_SEGMENT,
  SESSION_COOKIE,
  socialSignInComplete,
  socialSignInStart,
  verifyJwt,
  workerErrorHandler,
} from 'deepspace/worker'
import type { JwtVerifierConfig, VerifyResult } from 'deepspace/worker'
import { RecordRoom, YjsRoom, CanvasRoom, PresenceRoom, CronRoom, JobRoom } from 'deepspace/worker'
import type { Job, JobContext, DOManifest, DOBindings } from 'deepspace/worker'
import { actions } from './src/actions/index.js'
import { tasks as cronTasks, runTask as runCronTask } from './src/cron.js'
import { runJob } from './src/jobs.js'
import { schemas } from './src/schemas.js'
import { SCOPE_ID } from './src/scope.js'
import { integrations } from './src/integrations.js'
import { registerAiChatRoutes } from './src/ai/chat-routes.js'
import { hardDeleteCanvas } from './src/canvas-purge.js'

// =============================================================================
// DO Manifest — declares all Durable Objects for dynamic deploy bindings
// =============================================================================

export const __DO_MANIFEST__ = [
  { binding: 'RECORD_ROOMS', className: 'AppRecordRoom', sqlite: true },
  { binding: 'YJS_ROOMS', className: 'AppYjsRoom', sqlite: true },
  { binding: 'CANVAS_ROOMS', className: 'AppCanvasRoom', sqlite: true },
  { binding: 'PRESENCE_ROOMS', className: 'AppPresenceRoom', sqlite: true },
  { binding: 'CRON_ROOMS', className: 'AppCronRoom', sqlite: true },
  { binding: 'JOB_ROOMS', className: 'AppJobRoom', sqlite: true },
] as const satisfies DOManifest

// =============================================================================
// Durable Objects — extend to customize behavior
// =============================================================================

export class AppRecordRoom extends RecordRoom<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, schemas, { ownerUserId: env.OWNER_USER_ID })
  }
}

export class AppYjsRoom extends YjsRoom<Env> {}

/**
 * AppCanvasRoom — the collaborative drawing room, plus an internal purge hook.
 *
 * Deleting a board soft-deletes its record (it goes to Trash). When a board is
 * hard-deleted ("Delete forever" or the `purge-trash` cron), the record alone
 * isn't enough — the shapes live in THIS DO's SQLite (`canvas_state`). So we
 * expose an internal `POST /__purge` that wipes all DO storage, called from
 * `hardDeleteCanvas` (src/canvas-purge.ts). The route is internal-only:
 * nothing in worker.ts forwards a public request to it; only same-isolate DO
 * stubs (the purge helpers) reach it.
 */
export class AppCanvasRoom extends CanvasRoom<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === 'POST' && url.pathname === '/__purge') {
      await this.state.storage.deleteAll()
      return new Response(null, { status: 204 })
    }
    return super.fetch(request)
  }
}

export class AppPresenceRoom extends PresenceRoom<Env> {}

/**
 * AppCronRoom — runs scheduled tasks defined in src/cron.ts.
 *
 * Tasks are configured at construction time. The DO alarm fires at the
 * next interval / cron-expression match, calls `onTask(name)`, and
 * records the execution in its `cron_history` table. Admin clients can
 * watch via the `useCronMonitor('app:<APP_NAME>')` hook.
 */
export class AppCronRoom extends CronRoom<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, { tasks: cronTasks })
  }

  protected async onTask(taskName: string): Promise<void> {
    await runCronTask(taskName, this.env)
  }
}

/**
 * AppJobRoom — durable background-job queue defined in src/jobs.ts.
 *
 * Use this for any work that needs to outlive an HTTP response: AI
 * generation, exports, renders, scheduled side effects. The DO alarm
 * picks up queued jobs and calls `onJob(job, ctx)`; crashes mid-run are
 * recovered automatically. Clients enqueue and subscribe via the
 * `useJobs('app:<APP_NAME>')` hook; server-side code uses the
 * `enqueueJob` helper from 'deepspace/worker'.
 */
export class AppJobRoom extends JobRoom<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, {
      authorizeWrite: async (user) => {
        if (user.userId.startsWith('anon-')) return false
        const role = await appRole(env, user.userId)
        return role === 'member' || role === 'admin'
      },
    })
  }

  protected async onJob(job: Job, ctx: JobContext): Promise<unknown> {
    return await runJob(job, ctx, this.env)
  }
}

// =============================================================================
// Types
// =============================================================================

export interface Env extends DOBindings<typeof __DO_MANIFEST__> {
  ASSETS: Fetcher
  /**
   * Upstream platform-worker. In production this is a [[services]] binding;
   * in `deepspace dev` the binding is absent and the helper falls back to
   * `PLATFORM_WORKER_URL` (written into .dev.vars by the CLI).
   *
   * R2 lives on the platform side, not the app: the `/api/files/*` route
   * below proxies to platform-worker `/internal/files/*` which serves a
   * shared `APP_FILES` bucket scoped per-app via the `?scope=` query:
   *   - `?scope=app`  → apps/<APP_NAME>/…       (per-app shared)
   *   - `?scope=self` → apps/<APP_NAME>/users/<userId>/…  (per-user, default)
   *
   * Apps don't need a local R2 binding for the standard flow. If you need
   * a wholly separate bucket, add `[[r2_buckets]]` to wrangler.toml AND a
   * field here — but prefer the proxied path so the platform retains
   * unified moderation / quota / cleanup hooks.
   */
  PLATFORM_WORKER?: Fetcher
  PLATFORM_WORKER_URL?: string
  /** Minted on first deploy; proxies omit app identity when it is absent. */
  APP_IDENTITY_TOKEN?: string
  /**
   * Upstream api-worker. Same pattern as PLATFORM_WORKER above —
   * binding in prod, URL fallback in dev.
   */
  API_WORKER?: Fetcher
  API_WORKER_URL?: string
  AUTH_JWT_PUBLIC_KEY: string
  AUTH_JWT_ISSUER: string
  AUTH_WORKER_URL: string
  APP_NAME: string
  DEEPSPACE_APP_ID: string
  OWNER_USER_ID: string
  /**
   * Long-lived JWT minted for the app owner at deploy time. Server-side
   * code (actions, cron, AI helpers) uses this to authenticate to the
   * api-worker for developer-billed calls — the owner is billed because
   * they are the JWT subject.
   */
  APP_OWNER_JWT: string
  /** "true" only under `deepspace dev` and `deepspace test`, never when deployed. */
  DEEPSPACE_DEV?: string
}

export type AppContext = { Bindings: Env }

// =============================================================================
// App
// =============================================================================

const app = new Hono<AppContext>()
app.use('/api/*', cors())

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function jwtConfig(env: Env): JwtVerifierConfig {
  return { publicKey: env.AUTH_JWT_PUBLIC_KEY, issuer: env.AUTH_JWT_ISSUER }
}

async function resolveAuth(req: Request, env: Env): Promise<VerifyResult | null> {
  const header = req.headers.get('Authorization')
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) return null
  return (await verifyJwt(jwtConfig(env), token)).result
}

/**
 * The user's role, read from the room this app's data lives in. The SDK's
 * `resolveAppRole` reads `app:<DEEPSPACE_APP_ID>`, which is empty here, so it
 * would treat everyone but the owner as a viewer.
 */
async function appRole(env: Env, userId: string) {
  const membership = await resolveAppMembership(env, userId, undefined, { room: SCOPE_ID })
  return membership?.role ?? 'viewer'
}

/** Drop caller-supplied app identity and attach this app's own, if it has one. */
function reassertAppIdentity(headers: Headers, env: Env): void {
  headers.delete('x-app-identity-token')
  headers.delete('x-app-id')
  if (!env.APP_IDENTITY_TOKEN) return
  headers.set('x-app-identity-token', env.APP_IDENTITY_TOKEN)
  headers.set('x-app-id', env.DEEPSPACE_APP_ID)
}

// ---------------------------------------------------------------------------
// Social OAuth redirect + code exchange
// ---------------------------------------------------------------------------

// Return to the page sign-in started on, or to the home page if it named none.
app.get('/api/auth/social-redirect', (c) => socialSignInStart(c.req.raw, c.env))

app.get('/api/auth/oauth-complete', (c) => socialSignInComplete(c.req.raw, c.env, { home: '/' }))

app.all('/api/auth/sign-out', async (c) => {
  try {
    await authWorkerFetch(c.env, '/api/auth/sign-out', {
      method: c.req.method,
      headers: c.req.raw.headers,
      body: c.req.method !== 'GET' && c.req.method !== 'HEAD' ? c.req.raw.body : undefined,
    })
  } catch {
    // Still expire the app-scoped cookie below. A network/auth-worker
    // failure must not leave the browser immediately signed back in.
  }

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
    },
  })
})

// ---------------------------------------------------------------------------
// Auth proxy → auth-worker (same-origin cookies)
// ---------------------------------------------------------------------------

app.all('/api/auth/*', async (c) => {
  const url = new URL(c.req.url)
  const res = await authWorkerFetch(c.env, url.pathname + url.search, {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: c.req.method !== 'GET' && c.req.method !== 'HEAD' ? c.req.raw.body : undefined,
  })
  const headers = new Headers(res.headers)
  const setCookie = headers.get('set-cookie')
  if (setCookie) {
    headers.set('set-cookie', setCookie.replace(/;\s*Domain=[^;]*/gi, ''))
  }
  return new Response(res.body, { status: res.status, headers })
})

// ---------------------------------------------------------------------------
// Debug proxy → app's RecordRoom DO
//
// Available only in local dev and tests, and then only to a verified app
// admin: the handlers behind it can read and change any record.
// ---------------------------------------------------------------------------

app.all('/api/debug/*', async (c) => {
  if (c.env.DEEPSPACE_DEV !== 'true') return c.notFound()
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'unauthorized' }, 401)
  if ((await appRole(c.env, auth.userId)) !== 'admin') {
    return c.json({ error: 'forbidden' }, 403)
  }
  const stub = c.env.RECORD_ROOMS.get(c.env.RECORD_ROOMS.idFromName(SCOPE_ID))
  return stub.fetch(c.req.raw)
})

// ---------------------------------------------------------------------------
// Integrations proxy → api-worker
// ---------------------------------------------------------------------------

app.get('/api/integrations', async (c) => {
  try {
    const res = await apiWorkerFetch(c.env, '/api/integrations')
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch {
    return c.json({ error: 'Failed to fetch integration catalog' }, 502)
  }
})

// OAuth: per-user connection status. Always user-billed — must forward caller's JWT.
app.get('/api/integrations/status', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Sign in required' }, 401)
  const token = c.req.header('Authorization')?.slice(7)
  try {
    const res = await apiWorkerFetch(c.env, '/api/integrations/status', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch {
    return c.json({ error: 'Status proxy failed' }, 502)
  }
})

// OAuth: disconnect a provider for the calling user. Always user-billed.
app.delete('/api/integrations/oauth/:provider/disconnect', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Sign in required' }, 401)
  const token = c.req.header('Authorization')?.slice(7)
  const provider = c.req.param('provider')
  // A plain identifier only: the name becomes an api-worker path segment.
  if (!SAFE_PATH_SEGMENT.test(provider)) return c.json({ error: 'Unknown provider' }, 404)
  try {
    const res = await apiWorkerFetch(
      c.env,
      `/api/integrations/oauth/${encodeURIComponent(provider)}/disconnect`,
      {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
    )
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch {
    return c.json({ error: 'Disconnect proxy failed' }, 502)
  }
})

app.all('/api/integrations/:name/:endpoint', async (c) => {
  const integrationName = c.req.param('name')
  // Plain identifiers only, and only integrations listed in src/integrations.ts.
  const target = integrationPath(integrationName, c.req.param('endpoint'))
  const config = target ? integrationConfig(integrations, integrationName) : undefined
  if (!target || !config) {
    return c.json(
      { error: `Integration "${integrationName}" is not enabled for this app. Add it to src/integrations.ts.` },
      404,
    )
  }
  const billingMode = config.billing ?? 'developer'

  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth && (billingMode === 'user' || !config.anonymous)) {
    return c.json({ error: 'Sign in required for this integration' }, 401)
  }

  const authHeader = c.req.header('Authorization') ?? ''
  const callerJwt = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  const headers = integrationHeaders(
    c.env,
    billingMode,
    callerJwt,
    c.req.header('Content-Type') ?? 'application/json',
  )
  if (!headers) {
    return billingMode === 'user'
      ? c.json({ error: 'Sign in required for this integration' }, 401)
      : c.json({ error: 'This app has no owner token yet (APP_OWNER_JWT); deploy it or run `deepspace dev start`.' }, 503)
  }

  const hasBody = c.req.method !== 'GET' && c.req.method !== 'HEAD'
  const body = hasBody ? await c.req.text() : undefined

  try {
    const res = await apiWorkerFetch(c.env, target, {
      method: c.req.method,
      headers,
      body,
    })
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch (err) {
    console.error('[integration-proxy] failed:', err)
    return c.json({ error: 'Integration proxy failed' }, 502)
  }
})

// ---------------------------------------------------------------------------
// WebSocket routes
// ---------------------------------------------------------------------------

// Rooms ≥0.19 read identity ONLY from internal `x-user-*` headers; anything
// the client put on the URL or headers is scrubbed by
// `authenticatedRoomRequest`, and verified JWT identity is re-applied as
// headers. Three states: no token = anonymous (the SDK's allowAnonymous
// flow), invalid token = 401, valid token = JWT identity.
function wsRoute(
  doNamespace: (env: Env) => DurableObjectNamespace,
  extraIdentity?: (auth: VerifyResult, env: Env) => { role?: string } | Promise<{ role?: string }>,
) {
  return async (c: Context<AppContext>) => {
    const id = c.req.param('roomId') ?? c.req.param('docId') ?? c.req.param('scopeId')
    if (!id) return new Response('Not found', { status: 404 })
    const url = new URL(c.req.url)
    const token = url.searchParams.get('token')

    let auth: VerifyResult | null = null
    if (token) {
      auth = (await verifyJwt(jwtConfig(c.env), token)).result
      if (!auth) return new Response('Unauthorized', { status: 401 })
    }

    const roomRequest = authenticatedRoomRequest(
      c.req.raw,
      auth,
      auth ? await extraIdentity?.(auth, c.env) : undefined,
    )

    const ns = doNamespace(c.env)
    const stub = ns.get(ns.idFromName(id))
    return stub.fetch(roomRequest)
  }
}

app.get(
  '/ws/:roomId',
  wsRoute((env) => env.RECORD_ROOMS),
)

type DocsYjsRole = 'admin' | 'member' | 'viewer'

interface DocumentRecordForAccess {
  ownerId?: string
  // `text/plain` JSON-string in the `documents` collection, already-parsed
  // `string[]` when the column is a `{ kind: 'json' }` interpretation (canvases).
  collaborators?: string | string[]
  editors?: string | string[]
}

type DocumentAccessLookup =
  | { kind: 'found'; doc: DocumentRecordForAccess }
  | { kind: 'not-docs-room' }
  | { kind: 'error' }

function parseAccessList(raw: string | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

// Tolerant of both storage shapes: a JSON-string column (`documents`) and an
// already-parsed array from a `{ kind: 'json' }` column (`canvases`).
function toIdArray(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value.filter((id): id is string => typeof id === 'string')
  return parseAccessList(value)
}

async function getDocumentForAccess(
  env: Env,
  docId: string,
  collection = 'documents',
): Promise<DocumentAccessLookup> {
  const stub = env.RECORD_ROOMS.get(env.RECORD_ROOMS.idFromName(SCOPE_ID))
  try {
    const res = await stub.fetch(
      new Request('https://internal/api/tools/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-User-Id': env.OWNER_USER_ID,
          'X-App-Action': 'true',
        },
        body: JSON.stringify({
          tool: 'records.get',
          params: { collection, recordId: docId },
        }),
      }),
    )
    const json = (await res.json()) as {
      success?: boolean
      error?: string
      data?: { record?: { data?: DocumentRecordForAccess } }
    }
    if (json.success && json.data?.record?.data) {
      return { kind: 'found', doc: json.data.record.data }
    }
    if (
      json.error?.startsWith('Record not found') ||
      json.error?.startsWith(`Schema not registered for collection: ${collection}`)
    ) {
      return { kind: 'not-docs-room' }
    }
    return { kind: 'error' }
  } catch {
    return { kind: 'error' }
  }
}

async function resolveDocsYjsRole(
  env: Env,
  docId: string,
  userId: string,
): Promise<DocsYjsRole | null> {
  const lookup = await getDocumentForAccess(env, docId)
  if (lookup.kind === 'not-docs-room') return 'member'
  if (lookup.kind === 'error') return null
  const { doc } = lookup
  if (doc.ownerId === userId || userId === env.OWNER_USER_ID) return 'admin'

  const editors = toIdArray(doc.editors)
  if (editors.includes(userId)) return 'member'

  const collaborators = toIdArray(doc.collaborators)
  if (collaborators.includes(userId)) return 'viewer'

  return null
}

// Per-board access for the realtime canvas room: the board owner (and the app
// owner) get `admin`, anyone listed in `collaborators` gets `member` (view +
// edit), everyone else is denied. A missing record (`not-docs-room`) or a
// lookup error fails CLOSED — no role. NOTE: a global `admin`-role user who is
// neither owner nor collaborator is intentionally NOT granted realtime access
// here (fail-closed); the hard-delete route honors the admin claim separately.
async function resolveCanvasRole(
  env: Env,
  docId: string,
  userId: string,
): Promise<DocsYjsRole | null> {
  const lookup = await getDocumentForAccess(env, docId, 'canvases')
  if (lookup.kind !== 'found') return null
  const { doc } = lookup
  if (doc.ownerId === userId || userId === env.OWNER_USER_ID) return 'admin'
  if (toIdArray(doc.collaborators).includes(userId)) return 'member'
  return null
}

app.get('/ws/yjs/:docId', async (c) => {
  const docId = c.req.param('docId')
  const url = new URL(c.req.url)
  const token = url.searchParams.get('token')
  const auth = token ? (await verifyJwt(jwtConfig(c.env), token)).result : null
  if (!auth) return new Response('Unauthorized', { status: 401 })

  const role = await resolveDocsYjsRole(c.env, docId, auth.userId)
  if (!role) return new Response('Forbidden', { status: 403 })

  const roomRequest = authenticatedRoomRequest(c.req.raw, auth, { role })

  const stub = c.env.YJS_ROOMS.get(c.env.YJS_ROOMS.idFromName(docId))
  return stub.fetch(roomRequest)
})

// Canvas boards are private. Unlike the generic `wsRoute` (which would hand
// every signed-in user `role: 'member'`), this resolves per-board access from
// the `canvases` record: owner/app-owner → admin, invited collaborator →
// member, everyone else → 403. A missing token is 401 (no anonymous boards).
app.get('/ws/canvas/:docId', async (c) => {
  const docId = c.req.param('docId')
  const url = new URL(c.req.url)
  const token = url.searchParams.get('token')
  const auth = token ? (await verifyJwt(jwtConfig(c.env), token)).result : null
  if (!auth) return new Response('Unauthorized', { status: 401 })

  const role = await resolveCanvasRole(c.env, docId, auth.userId)
  if (!role) return new Response('Forbidden', { status: 403 })

  const roomRequest = authenticatedRoomRequest(c.req.raw, auth, { role })

  const stub = c.env.CANVAS_ROOMS.get(c.env.CANVAS_ROOMS.idFromName(docId))
  return stub.fetch(roomRequest)
})

// Hard-delete a board: remove the metadata record AND wipe the CanvasRoom DO
// storage. This is the "Delete forever" path (and the same helper the
// `purge-trash` cron uses). Soft delete / restore stay client-side `put`s on
// `deletedAt`; only the irreversible purge needs a privileged server route.
//
// Authorization mirrors the canvases schema delete rule: the board owner, the
// app owner, or an admin. A missing record is 404; anyone else is 403. We must
// authorize here because `hardDeleteCanvas` deletes via an app action that
// bypasses per-user RBAC.
app.delete('/api/canvas/:docId', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Unauthorized' }, 401)

  const docId = c.req.param('docId')
  const lookup = await getDocumentForAccess(c.env, docId, 'canvases')
  if (lookup.kind !== 'found') return c.json({ error: 'Not found' }, 404)

  const ownerId = lookup.doc.ownerId
  const isAdmin = auth.claims.role === 'admin'
  if (ownerId !== auth.userId && auth.userId !== c.env.OWNER_USER_ID && !isAdmin) {
    return c.json({ error: 'Forbidden' }, 403)
  }

  await hardDeleteCanvas(c.env, docId)
  return c.json({ ok: true })
})

// Name/email/image now travel automatically as identity headers from the
// verified JWT claims — no extra per-route wiring.
app.get(
  '/ws/presence/:scopeId',
  wsRoute((env) => env.PRESENCE_ROOMS),
)

// The only cron is the destructive `purge-trash` sweep, so trigger/pause/resume
// are restricted to the app owner + admins; everyone else connects read-only
// (monitor). A plain `wsRoute(..., () => ({ role: 'member' }))` would let any
// signed-in user pause the purge, so this resolves role inline instead.
app.get('/ws/cron/:roomId', async (c) => {
  const roomId = c.req.param('roomId')
  const url = new URL(c.req.url)
  const token = url.searchParams.get('token')
  const auth = token ? (await verifyJwt(jwtConfig(c.env), token)).result : null
  if (!auth) return new Response('Unauthorized', { status: 401 })

  const isAdmin = auth.claims.role === 'admin' || auth.userId === c.env.OWNER_USER_ID
  const role = isAdmin ? 'member' : 'viewer'

  const roomRequest = authenticatedRoomRequest(c.req.raw, auth, { role })

  const stub = c.env.CRON_ROOMS.get(c.env.CRON_ROOMS.idFromName(roomId))
  return stub.fetch(roomRequest)
})

app.get(
  '/ws/jobs/:roomId',
  wsRoute((env) => env.JOB_ROOMS),
)

// ---------------------------------------------------------------------------
// Server actions
// ---------------------------------------------------------------------------

app.post('/api/actions/:name', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Unauthorized' }, 401)
  const name = c.req.param('name')
  const action = lookupOwn(actions, name)
  if (typeof action !== 'function') return c.json({ error: 'Action not found' }, 404)
  // A non-JSON / empty body shouldn't 500 — treat it as no params (matches the
  // chat routes, which all guard `c.req.json()` the same way).
  const params = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>)
  const callerJwt = c.req.header('Authorization')!.slice(7)
  const tools = createActionTools(c.env, {
    userId: auth.userId,
    callerJwt,
    integrations,
    roomId: SCOPE_ID,
  })
  const result = await action({ userId: auth.userId, params, tools, env: c.env, callerJwt })
  return c.json(result as unknown as Record<string, unknown>)
})

// ---------------------------------------------------------------------------
// AI chat — multi-turn tool-use via Vercel AI SDK + DeepSpace proxy
// ---------------------------------------------------------------------------

// Routes implementation lives in `src/ai/chat-routes.ts` to keep this file
// focused on app-level wiring. `resolveAuth` is passed in to avoid a runtime
// circular import (chat-routes imports `Env`/`AppContext` as types only).
registerAiChatRoutes(app, resolveAuth)

// ---------------------------------------------------------------------------
// Scoped R2 files → platform-worker
//
// The app has no local R2 binding by design; the platform-worker holds a
// shared `APP_FILES` bucket and scopes keys per-app via the `?scope=`
// query string:
//
//   POST   /api/files/upload?scope=app    → uploads under apps/<APP_NAME>/
//   POST   /api/files/upload              → uploads under apps/<APP_NAME>/users/<userId>/
//   GET    /api/files                     → list (same scoping)
//   GET    /api/files/<key>               → public read (no auth)
//   DELETE /api/files/<key>               → delete (auth required, scope-checked)
//
// Use `?scope=app` for content that belongs to the app as a whole (library
// preview images, AI-generated assets, etc.). Use the default user scope
// for per-user uploads (avatars, project assets). All write paths require
// a signed user JWT; reads are public.
// ---------------------------------------------------------------------------

app.all('/api/files/*', async (c) => {
  // A same-origin GET/HEAD without a bearer is identified by the session cookie,
  // so private files render in <img>, <audio> and <video>. Reads only.
  const auth =
    (await resolveAuth(c.req.raw, c.env)) ?? (await resolveSessionReadAuth(c.req.raw, c.env))
  const userId = auth?.userId ?? null

  const url = new URL(c.req.url)
  const platformUrl = new URL(c.req.url)
  platformUrl.pathname = url.pathname.replace('/api/files', '/internal/files')

  const headers = new Headers(c.req.raw.headers)
  headers.delete('x-user-id')
  reassertAppIdentity(headers, c.env)
  if (userId) headers.set('x-user-id', userId)

  const resp = await platformWorkerFetch(
    c.env,
    new Request(platformUrl.toString(), {
      method: c.req.method,
      headers,
      body: c.req.raw.body,
    }),
  )

  // Rewrite URLs in JSON responses to use the app's origin
  const contentType = resp.headers.get('content-type') ?? ''
  if (contentType.includes('application/json') && c.req.method !== 'HEAD') {
    const body = (await resp.json()) as Record<string, unknown>
    const rewriteUrl = (u: string) => u.replace(/^https?:\/\/[^/]+/, url.origin)
    if (typeof body.url === 'string') body.url = rewriteUrl(body.url)
    if (Array.isArray(body.files)) {
      for (const f of body.files as Array<Record<string, unknown>>) {
        if (typeof f.url === 'string') f.url = rewriteUrl(f.url)
      }
    }
    return c.json(body, resp.status as ContentfulStatusCode)
  }

  return new Response(resp.body, { status: resp.status, headers: resp.headers })
})

// ---------------------------------------------------------------------------
// /_deepspace/* — same-origin proxy to api-worker for authenticated SDK
// hooks. Attaches APP_IDENTITY_TOKEN + DEEPSPACE_APP_ID so the browser never sees
// the platform secret. Every request requires a signed user JWT.
//
// SECURITY: an exact (method, path) allowlist from the SDK, never a prefix match:
// a prefix would also expose the platform's deploy and command-line routes.
// ---------------------------------------------------------------------------

app.all('/_deepspace/*', async (c) => {
  const url = new URL(c.req.url)
  const method = c.req.method
  const route = BROWSER_PROXY_ROUTES.find(
    (r) => r.method === method && r.path === url.pathname,
  )
  if (!route) {
    return c.json({ error: 'not_found' }, 404)
  }

  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth?.userId) return c.json({ error: 'unauthorized' }, 401)

  // Always overwrite caller input with this worker's immutable app id.
  const forwardedParams = new URLSearchParams(url.search)
  forwardedParams.set('appId', c.env.DEEPSPACE_APP_ID)
  const queryString = forwardedParams.toString()
  const apiPath =
    url.pathname.replace('/_deepspace/', '/api/') + (queryString ? `?${queryString}` : '')

  const headers = new Headers(c.req.raw.headers)
  headers.delete('x-user-id')
  reassertAppIdentity(headers, c.env)
  headers.set('x-user-id', auth.userId)

  return apiWorkerFetch(c.env, apiPath, {
    method,
    headers,
    body: ['GET', 'HEAD'].includes(method) ? undefined : c.req.raw.body,
  })
})

// ---------------------------------------------------------------------------
// Static assets (SPA fallback) — keep last
// ---------------------------------------------------------------------------

// An unmatched API call, with any method, is a JSON 404 and never the app shell.
app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404))

app.get('*', async (c) => {
  const response = await c.env.ASSETS.fetch(c.req.raw)
  if (response.status !== 404) return response

  // A missing file is a real 404; anything else is a client route.
  const url = new URL(c.req.url)
  const lastSegment = url.pathname.slice(url.pathname.lastIndexOf('/') + 1)
  if (lastSegment.includes('.') || isPlatformReservedPath(url.pathname)) {
    return c.json({ error: 'not_found' }, 404)
  }
  url.pathname = '/'
  return c.env.ASSETS.fetch(new Request(url.toString(), c.req.raw))
})

app.onError(workerErrorHandler('error'))

export default app
