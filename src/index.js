/**
 * dsh-plugin-dsh-favorites — Host half.
 *
 * Session favorites ("收藏夹"): durable folders + per-session favorite
 * entries stored through the host `storageDomain` service (domain
 * `dsh_favorites`), served to the browser half over a webServer route
 * guarded by the connection trust barrier.
 *
 * The client half (`client/bundle.js`) registers:
 * - a favorite toggle in each session row's "..." menu and a star hover
 *   button (`sidebar.workspaces.session.menu.item` / `...row.action`),
 * - a favorites main panel (sidebar.panellist + `main` keyed slot) with
 *   folders, notes, custom display names, open / fork / rename actions,
 *   basic session stats, and a fork-relationship graph.
 *
 * Zero behavior lives here beyond storage + HTTP: every UI concern belongs
 * to the client half, every durable byte belongs to the domain below.
 */

const { z } = require('zod')

const PLUGIN_NAME = 'dsh-favorites'
const ROUTE_PREFIX = '/dsh-favorites/api'

/** Maximum request body the API accepts (folder/entry payloads are tiny). */
const MAX_BODY_BYTES = 64 * 1024

/** Field length limits (mirror-checked client side; enforced here). */
const LIMITS = {
  sessionId: 200,
  folderId: 100,
  name: 200,
  note: 4000,
}

// ── storage schemas ─────────────────────────────────────────────────────────
// The stored-record schemas are deliberately LOOSE (zod.looseObject):
// DomainFacility.open re-parses every record already on disk, so a strict
// schema would turn any future field addition into a boot-killing change for
// deployments holding records written by older versions (the dsh-tasks
// lesson). Strict shaping happens in normalizeEntry/normalizeFolder at read
// time and in the write-path validators below.

/** One favorites folder. Keyed by `id`; `parentId: ''` = top level. */
const folderSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  parentId: z.string().optional(),
  createdAt: z.string().optional(),
  order: z.number().optional(),
})

/** One favorited session. Keyed by `sessionId`; `folderId: ''` = unfiled. */
const entrySchema = z.looseObject({
  sessionId: z.string(),
  folderId: z.string().optional(),
  /** Custom display name shown by the favorites UI ('' = use session title). */
  name: z.string().optional(),
  /** Free-form user note ('' = none). */
  note: z.string().optional(),
  addedAt: z.string().optional(),
  order: z.number().optional(),
})

const domainSpec = {
  name: 'dsh_favorites',
  version: 1,
  tables: {
    folders: { valueSchema: folderSchema },
    entries: { valueSchema: entrySchema },
  },
}

// ── pure helpers (exported for offline tests) ───────────────────────────────

/** Trim to a string; anything non-string collapses to ''. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Validate + normalize an entry upsert body. Absent optional fields are
 * `undefined` (keep the stored value); explicit `null` clears the field.
 * @returns the normalized patch, or throws on invalid input.
 */
function normalizeEntryInput(body) {
  const sessionId = textOf(body.sessionId)
  if (!sessionId) throw new Error('sessionId must not be empty')
  if (sessionId.length > LIMITS.sessionId) throw new Error('sessionId too long')
  const patch = { sessionId }
  if (body.folderId !== undefined) {
    const folderId = body.folderId === null ? '' : textOf(body.folderId)
    if (folderId.length > LIMITS.folderId) throw new Error('folderId too long')
    patch.folderId = folderId
  }
  for (const field of ['name', 'note']) {
    if (body[field] !== undefined) {
      const value = body[field] === null ? '' : textOf(body[field])
      if (value.length > LIMITS[field]) throw new Error(`${field} too long`)
      patch[field] = value
    }
  }
  return patch
}

/**
 * Validate + normalize a folder upsert body. `id` absent → create; `null`
 * parentId / '' both mean top level.
 */
function normalizeFolderInput(body) {
  const name = textOf(body.name)
  if (!name) throw new Error('folder name must not be empty')
  if (name.length > LIMITS.name) throw new Error('folder name too long')
  const patch = { name }
  if (body.id !== undefined && body.id !== null) {
    const id = textOf(body.id)
    if (!id) throw new Error('folder id must not be empty')
    if (id.length > LIMITS.folderId) throw new Error('folder id too long')
    patch.id = id
  }
  if (body.parentId !== undefined) {
    const parentId = body.parentId === null ? '' : textOf(body.parentId)
    if (parentId.length > LIMITS.folderId) throw new Error('parentId too long')
    patch.parentId = parentId
  }
  return patch
}

/** Read one table row map as a plain array, tolerant of a missing table.
 *  The real KvTable handle's `keys()` returns an iterator (not an array),
 *  so this must iterate — never `.map()` it. */
function rowsOf(table) {
  if (!table || typeof table.keys !== 'function') return []
  const rows = []
  for (const key of table.keys()) {
    const row = table.get(key)
    if (row !== undefined) rows.push(row)
  }
  return rows
}

/** Every folder id in the subtree rooted at `rootId` (inclusive). */
function subtreeIds(folders, rootId) {
  const byParent = new Map()
  for (const folder of folders) {
    const parent = textOf(folder.parentId) || ''
    if (!byParent.has(parent)) byParent.set(parent, [])
    byParent.get(parent).push(folder.id)
  }
  const seen = new Set([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const id = queue.pop()
    for (const child of byParent.get(id) || []) {
      if (!seen.has(child)) {
        seen.add(child)
        queue.push(child)
      }
    }
  }
  return seen
}

/**
 * Whether moving `folderId` under `parentId` would create a cycle
 * (parentId inside folderId's subtree).
 */
function moveCreatesCycle(folders, folderId, parentId) {
  if (!parentId) return false
  return subtreeIds(folders, folderId).has(parentId)
}

/** Short random id for created folders (`f-<base36 time>-<base36 rand>`). */
function newFolderId() {
  return 'f-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
}

// ── DSH 0.3 宿主鉴权契约 ─────────────────────────────────────────────────
// 0.3.x 已移除 connection.requestRejection：webServer 按路由 auth:'required'
// 在进入 handler 前完成 Host/Origin + 凭据准入，并把准入的 Peer 作为末尾参数
// 传入。旧宿主（<= 0.2.2）只传 (req, res)，继续用 requestRejection 兜底。
// 进入插件 handler 后的鉴权拒绝都返回非空 JSON；访问/调用抛错一律 fail-closed
// 403。0.3.x 宿主在进入 handler 前的准入失败由宿主直接返回纯文本（无 peer 时
// 503、peer 已中止时 401；真实组合下无凭据通常由 connection 返回 401）。

function normalizeAuthStatus(status) {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 403
}

function authErrorMessage(status) {
  if (status === 401) return 'unauthorized: connection trust check rejected the request'
  if (status === 503) return 'authentication unavailable: connection trust check failed'
  return 'forbidden: connection trust check rejected the request'
}

function sendAuthError(res, status, error) {
  const safe = normalizeAuthStatus(status)
  const message = typeof error === 'string' && error !== '' ? error : authErrorMessage(safe)
  try {
    res.writeHead(safe, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: message }))
  } catch { /* 客户端早断：响应写不回去就算了 */ }
}

function resolvePermissionRejection(ctx, req, hasPeerArg, peer) {
  if (hasPeerArg) {
    try {
      if (peer === null || typeof peer !== 'object') {
        return { status: 403, error: 'forbidden: authenticated peer required' }
      }
      if (peer.signal !== undefined && peer.signal !== null && peer.signal.aborted === true) {
        return { status: 401, error: 'unauthorized: peer is no longer active' }
      }
      const principal = peer.principal
      if (principal === null || typeof principal !== 'object' || principal.kind !== 'owner') {
        return { status: 403, error: 'forbidden: owner access required' }
      }
      return undefined
    } catch {
      return { status: 403, error: 'forbidden: peer validation failed' }
    }
  }
  let connection
  try {
    connection = ctx.connection
  } catch {
    return { status: 403, error: 'forbidden: connection trust check failed' }
  }
  if (connection === undefined || connection === null) return undefined
  try {
    // 必须保留 connection 作为 receiver 直接调用（不能先解构再裸调用）：真实旧
    // 宿主的 Cordis service 方法依赖 this（requestRejection 内部会调用 this.admit）。
    if (typeof connection.requestRejection === 'function') {
      const rejection = connection.requestRejection(req)
      if (rejection === undefined || rejection === null) return undefined
      const status = normalizeAuthStatus(rejection)
      return { status, error: authErrorMessage(status) }
    }
    // 只有 admit() 的过渡宿主本应经 webServer 传入 peer；没有 peer 就 fail-closed。
    // 两者都没有的更早宿主没有鉴权栅栏，保持放行。
    if (typeof connection.admit === 'function') {
      return { status: 403, error: 'forbidden: authenticated peer required' }
    }
    return undefined
  } catch {
    return { status: 403, error: 'forbidden: connection trust check failed' }
  }
}

/**
 * The HTTP API handler factory. Split from `apply` so offline tests can
 * drive the full request journey (barrier → dispatch → storage).
 *
 * @param options.whenReady - Promise of `{ folders, entries }` table pair;
 *   every request awaits it first (the domain opens asynchronously, and an
 *   early save must never be silently dropped).
 * @param options.resolveAuth - (req, hasPeerArg, peer) → { status, error } | undefined;
 *   new host passes an admitted owner peer, legacy host falls back here.
 * @returns the webServer route handler.
 */
function createApiHandler({ whenReady, resolveAuth } = {}) {
  return async function handler(req, res, ...hostArgs) {
    const sendJson = (res2, status, payload) => {
      if (res2.headersSent) return
      res2.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res2.end(JSON.stringify(payload))
    }
    try {
      // 与其它 host 路由一致的信任栅栏：新宿主（0.3.x）由 webServer 按
      // auth:'required' 准入并传入 owner peer；旧宿主回退到 requestRejection。
      // 新宿主路径绝不触碰 connection API。
      const authError = typeof resolveAuth === 'function'
        ? resolveAuth(req, hostArgs.length > 0, hostArgs[hostArgs.length - 1])
        : undefined
      if (authError !== undefined) {
        sendAuthError(res, authError.status, authError.error)
        return
      }

      const method = (req.method || 'GET').toUpperCase()
      const url = new URL(req.url || '/', 'http://dsh.local')
      const apiPath = url.pathname.replace(/\/+$/, '')
      if (!apiPath.endsWith(ROUTE_PREFIX) && !apiPath.startsWith(ROUTE_PREFIX + '/')) {
        return sendJson(res, 404, { error: 'not found' })
      }
      const action = apiPath === ROUTE_PREFIX ? '' : apiPath.slice(ROUTE_PREFIX.length).replace(/^\//, '')

      const { folders, entries } = await whenReady

      if (method === 'GET' && action === 'state') {
        return sendJson(res, 200, { folders: rowsOf(folders), entries: rowsOf(entries) })
      }

      if (method === 'PUT' && action === 'entry') {
        const body = await readBody(req)
        const patch = normalizeEntryInput(body)
        const existing = entries.get(patch.sessionId)
        const next = {
          sessionId: patch.sessionId,
          folderId: patch.folderId !== undefined ? patch.folderId : textOf(existing && existing.folderId),
          name: patch.name !== undefined ? patch.name : textOf(existing && existing.name),
          note: patch.note !== undefined ? patch.note : textOf(existing && existing.note),
          addedAt: (existing && existing.addedAt) || new Date().toISOString(),
        }
        // put/delete are async (backend durability → memory → change event):
        // a 200 must mean the record is already durable, so await every write.
        await entries.put(patch.sessionId, next)
        return sendJson(res, 200, { ok: true, entry: next })
      }

      if (method === 'DELETE' && action === 'entry') {
        const sessionId = textOf(url.searchParams.get('sessionId'))
        if (!sessionId) return sendJson(res, 400, { error: 'sessionId must not be empty' })
        if (entries.get(sessionId) !== undefined) await entries.delete(sessionId)
        return sendJson(res, 200, { ok: true })
      }

      if (method === 'PUT' && action === 'folder') {
        const body = await readBody(req)
        const patch = normalizeFolderInput(body)
        if (patch.id !== undefined) {
          const existing = folders.get(patch.id)
          if (existing === undefined) return sendJson(res, 404, { error: 'folder not found' })
          const next = {
            id: patch.id,
            name: patch.name,
            parentId: patch.parentId !== undefined ? patch.parentId : textOf(existing.parentId),
            createdAt: existing.createdAt || new Date().toISOString(),
          }
          if (next.parentId && next.parentId !== next.id) {
            if (moveCreatesCycle(rowsOf(folders), next.id, next.parentId)) {
              return sendJson(res, 400, { error: 'cannot move a folder into its own subtree' })
            }
            if (folders.get(next.parentId) === undefined) {
              return sendJson(res, 404, { error: 'parent folder not found' })
            }
          } else {
            next.parentId = ''
          }
          await folders.put(next.id, next)
          return sendJson(res, 200, { ok: true, folder: next })
        }
        const id = newFolderId()
        const next = {
          id,
          name: patch.name,
          parentId: patch.parentId !== undefined ? patch.parentId : '',
          createdAt: new Date().toISOString(),
        }
        if (next.parentId && folders.get(next.parentId) === undefined) {
          return sendJson(res, 404, { error: 'parent folder not found' })
        }
        await folders.put(id, next)
        return sendJson(res, 200, { ok: true, folder: next })
      }

      if (method === 'DELETE' && action === 'folder') {
        const id = textOf(url.searchParams.get('id'))
        if (!id) return sendJson(res, 400, { error: 'id must not be empty' })
        if (folders.get(id) === undefined) return sendJson(res, 404, { error: 'folder not found' })
        // 递归删除子文件夹；被删文件夹（含自身）里的收藏全部回落到
        // 「未分类」，收藏本身永不因文件夹删除而丢失。
        const doomed = subtreeIds(rowsOf(folders), id)
        for (const folderId of doomed) {
          if (folders.get(folderId) !== undefined) await folders.delete(folderId)
        }
        for (const key of entries.keys()) {
          const entry = entries.get(key)
          if (entry !== undefined && doomed.has(textOf(entry.folderId))) {
            await entries.put(key, { ...entry, folderId: '' })
          }
        }
        return sendJson(res, 200, { ok: true })
      }

      return sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      return sendJson(res, 400, { error: String((error && error.message) || error) })
    }
  }
}

/** Read and size-cap a JSON request body. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text) return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new Error('request body must be JSON'))
      }
    })
    req.on('error', reject)
  })
}

// ── cordis plugin ───────────────────────────────────────────────────────────

const plugin = {
  name: PLUGIN_NAME,
  inject: ['storageDomain', 'webServer', 'connection'],
  apply(ctx) {
    const log = (msg) => {
      try {
        ctx.logger.info(msg)
      } catch {
        console.log(msg)
      }
    }
    const warn = (msg) => {
      try {
        ctx.logger.warn(msg)
      } catch {
        console.warn(msg)
      }
    }

    // The cleanup effect must be registered synchronously while the plugin's
    // cordis fiber is still active: calling ctx.effect() after an await
    // throws "cannot create effect on inactive context" and takes the whole
    // host boot down with it (dsh-tasks lesson).
    const domainPromise = ctx.storageDomain.open(domainSpec)
    ctx.effect(() => () => {
      domainPromise.then((domain) => domain.close()).catch(() => {})
    }, 'dsh-favorites: domain close')

    const whenReady = domainPromise.then((domain) => ({
      folders: domain.table('folders'),
      entries: domain.table('entries'),
    }))
    whenReady.catch((error) => warn(`dsh-favorites: storage domain unavailable — ${String((error && error.message) || error)}`))

    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      // 新宿主（0.3.x）由 webServer 按 auth:'required' 完成准入并传入 owner
      // peer；旧宿主只传 (req, res)，由 resolvePermissionRejection 回退到
      // connection.requestRejection。
      auth: 'required',
      handler: createApiHandler({
        whenReady: whenReady.then((tables) => {
          if (!tables.folders || !tables.entries) throw new Error('storage tables unavailable')
          return tables
        }),
        resolveAuth: (req, hasPeerArg, peer) => resolvePermissionRejection(ctx, req, hasPeerArg, peer),
      }),
    }), 'dsh-favorites: api route')

    log('dsh-favorites: host half ready')
  },
}

module.exports = {
  ...plugin,
  __internals: {
    PLUGIN_NAME,
    ROUTE_PREFIX,
    LIMITS,
    MAX_BODY_BYTES,
    folderSchema,
    entrySchema,
    domainSpec,
    textOf,
    normalizeEntryInput,
    normalizeFolderInput,
    rowsOf,
    subtreeIds,
    moveCreatesCycle,
    createApiHandler,
  },
}
