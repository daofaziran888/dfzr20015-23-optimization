/**
 * 观察草稿、版本切换与离线缓存清理的纯逻辑。
 *
 * 这里不读全局对象，只做数据合并、幂等判断和状态汇总。
 * 田间观察页（public/desk）与工作台的离线缓存页共用这一份规则：
 * 观察页使用脚本同步生成的 public/desk/notebook-core.js。
 */

export type Point = { lat: number; lon: number; accuracy: number }
export type DraftField = "site" | "note" | "point"
export type SwitchState = "new" | "pending" | "complete"
export type Observation = {
  id: string
  site: string
  note: string
  point: Point | null
  createdAt: string
  savedAt: string
  version: string | null
  pending: boolean
}
export type Draft = {
  id: string
  site: string
  note: string
  point: Point | null
  createdAt: string | null
  updatedAt: number
  fieldUpdatedAt: Record<DraftField, number>
  version: string | null
  previousVersion: string | null
  switchState: SwitchState
  switchedAt: number | null
  switchCompletedAt: number | null
  savedAt: string | null
  savedObservationId: string | null
}
export type ClientRecord = {
  version: string
  switchState: string
  seenAt: number
}

export const DRAFT_KEY = "field-notebook-draft"
export const CLIENTS_KEY = "field-notebook-open-clients"
export const UPDATE_KEY = "field-notebook-update"
export const UPDATE_REQUEST_KEY = "field-notebook-update-request"
export const CLEANUP_KEY = "field-notebook-cleanup"
export const CACHE_PREFIX = "field-notebook:"
export const ASSET_CACHE_PREFIX = `${CACHE_PREFIX}assets:`
export const STAGING_CACHE_PREFIX = `${CACHE_PREFIX}staging:`
export const FAILED_CACHE_PREFIX = `${CACHE_PREFIX}failed:`
/** 标签页心跳超过这个时间就不算“正在记录”。 */
export const CLIENT_TTL_MS = 120000
/** 清理记录最多保留多少条。 */
export const MAX_CLEANUP_AUDITS = 20

const text = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback

/** 本地存储的最小接口，便于在测试里替换。 */
export interface KeyValueStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}
export interface CacheStore {
  keys(): Promise<string[]>
  delete(name: string): Promise<boolean>
}

export function assetCacheName(version: string): string {
  return `${ASSET_CACHE_PREFIX}${version}`
}

export function newDraftId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

/**
 * 空白草稿。version / previousVersion 记录“这次切换”的来源，
 * 而不是把新版号直接盖在旧文字上。
 */
export function emptyDraft(now = Date.now(), id = newDraftId()): Draft {
  return {
    id,
    site: "",
    note: "",
    point: null,
    createdAt: null,
    updatedAt: now,
    fieldUpdatedAt: { site: 0, note: 0, point: 0 },
    version: null,
    previousVersion: null,
    switchState: "new",
    switchedAt: null,
    switchCompletedAt: null,
    savedAt: null,
    savedObservationId: null,
  }
}

function pointFrom(raw: unknown): Point | null {
  if (!raw || typeof raw !== "object") return null
  const source = raw as Record<string, unknown>
  const lat = Number(source.lat)
  const lon = Number(source.lon)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  const accuracy = Number(source.accuracy)
  return { lat, lon, accuracy: Number.isFinite(accuracy) ? accuracy : 0 }
}

/**
 * 兼容旧版扁平草稿 {id, site, note, point}，并补齐字段时间戳。
 * 已解析的 JSON 才进这里；损坏的原文由页面另行备份。
 */
export function normalizeDraft(raw: unknown, now = Date.now()): Draft {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyDraft(now)
  }
  const source = raw as Record<string, unknown>
  const base = emptyDraft(now, text(source.id) || newDraftId())
  const stamps =
    source.fieldUpdatedAt &&
    typeof source.fieldUpdatedAt === "object" &&
    !Array.isArray(source.fieldUpdatedAt)
      ? (source.fieldUpdatedAt as Record<string, unknown>)
      : {}
  const legacyStamp = Number(source.updatedAt) || now
  return {
    ...base,
    site: text(source.site),
    note: text(source.note),
    point: pointFrom(source.point),
    createdAt: text(source.createdAt) || null,
    updatedAt: legacyStamp,
    fieldUpdatedAt: {
      site: Number(stamps.site) || legacyStamp,
      note: Number(stamps.note) || legacyStamp,
      point: Number(stamps.point) || (source.point ? legacyStamp : 0),
    },
    version: text(source.version) || null,
    previousVersion: text(source.previousVersion) || null,
    switchState:
      source.switchState === "complete" || source.switchState === "pending"
        ? source.switchState
        : "new",
    switchedAt: Number(source.switchedAt) || null,
    switchCompletedAt: Number(source.switchCompletedAt) || null,
    savedAt: text(source.savedAt) || null,
    savedObservationId: text(source.savedObservationId) || null,
  }
}

export function hasDraftContent(draft: Draft | null | undefined): boolean {
  return Boolean(
    draft && (text(draft.site).trim() || text(draft.note).trim() || draft.point),
  )
}

/**
 * 合并两个标签页里的同一份草稿。旧标签正在定位、新标签刚恢复时，
 * 不能让任意一方用较旧的内容覆盖另一方：逐字段看时间戳。
 */
export function mergeDrafts(local: unknown, incoming: unknown): Draft {
  const a = normalizeDraft(local)
  const b = normalizeDraft(incoming)
  if (a.id !== b.id) {
    const aHas = hasDraftContent(a)
    const bHas = hasDraftContent(b)
    if (bHas && !aHas) return b
    if (aHas && !bHas) return a
    return b.updatedAt >= a.updatedAt ? b : a
  }
  const next: Draft = {
    ...a,
    fieldUpdatedAt: { ...a.fieldUpdatedAt },
  }
  let touched = false
  for (const field of ["site", "note", "point"] as DraftField[]) {
    if (b.fieldUpdatedAt[field] > next.fieldUpdatedAt[field]) {
      next[field] = b[field] as never
      next.fieldUpdatedAt[field] = b.fieldUpdatedAt[field]
      touched = true
    }
  }
  // 另一个标签在上一次保存之后重新动笔：这是一笔新的内容，
  // 不能因为本页还留着“已保存”标记就把它锁住。
  if (touched && !b.savedAt) {
    next.savedAt = null
    next.savedObservationId = null
  }
  if (b.updatedAt > next.updatedAt) next.updatedAt = b.updatedAt
  if ((b.switchedAt || 0) > (next.switchedAt || 0)) {
    next.version = b.version
    next.previousVersion = b.previousVersion
    next.switchedAt = b.switchedAt
  }
  if (b.switchState === "complete" || next.switchState === "complete") {
    next.switchState = "complete"
  } else if (b.switchState === "pending" || next.switchState === "pending") {
    next.switchState = "pending"
  }
  if ((b.switchCompletedAt || 0) > (next.switchCompletedAt || 0)) {
    next.switchCompletedAt = b.switchCompletedAt
  }
  if (b.savedAt && (!next.savedAt || b.savedAt > next.savedAt)) {
    next.savedAt = b.savedAt
    next.savedObservationId = b.savedObservationId
  }
  return next
}

/**
 * 记录一次输入。点位单独打时间戳，避免“刚定位成功”被随后的一次
 * 文字输入覆盖，反之亦然。
 */
export function applyDraftInput(
  draft: unknown,
  values: Partial<Record<DraftField, unknown>>,
  now = Date.now(),
): Draft {
  const next = normalizeDraft(draft)
  next.fieldUpdatedAt = { ...next.fieldUpdatedAt }
  if (Object.prototype.hasOwnProperty.call(values, "site")) {
    next.site = text(values.site)
    next.fieldUpdatedAt.site = now
  }
  if (Object.prototype.hasOwnProperty.call(values, "note")) {
    next.note = text(values.note)
    next.fieldUpdatedAt.note = now
  }
  if (Object.prototype.hasOwnProperty.call(values, "point")) {
    next.point = pointFrom(values.point)
    next.fieldUpdatedAt.point = now
  }
  next.updatedAt = now
  // 已保存过的那一笔只是“上一次”，重新动笔就是新的一笔，
  // 清掉已保存标记，否则下一笔永远提交不出去。
  next.savedAt = null
  next.savedObservationId = null
  return next
}

/**
 * 页面看到的新版本号与草稿里记录的不同时，标记“切换中”，
 * 但字、坐标和草稿编号都原样保留。
 */
export function beginDraftSwitch(
  draft: unknown,
  version: string | null,
  now = Date.now(),
): Draft {
  const next = normalizeDraft(draft)
  if (!version || next.version === version) return next
  next.previousVersion = next.version
  next.version = version
  next.switchState = "pending"
  next.switchedAt = now
  next.switchCompletedAt = null
  return next
}

/**
 * 只有新版 Service Worker 已完整接管（活动版本与草稿记录的版本一致），
 * 才把这次切换标成完成，并允许“继续写入”的接续入口。
 */
export function completeDraftSwitch(
  draft: unknown,
  activeVersion: string | null,
  now = Date.now(),
) {
  const next = normalizeDraft(draft)
  const complete = Boolean(activeVersion) && next.version === activeVersion
  if (complete && (next.switchState !== "complete" || !next.switchCompletedAt)) {
    next.switchState = "complete"
    next.switchCompletedAt = now
  }
  return {
    draft: next,
    complete,
    resumeReady: complete && hasDraftContent(next) && !next.savedAt,
  }
}

/**
 * “继续写入”入口只恢复材料，不重新编号：
 * 已保存的草稿不会因此重新变成待办。
 */
export function resumeInfo(draft: unknown, activeVersion: string | null) {
  const normalized = normalizeDraft(draft)
  const sameVersion =
    Boolean(activeVersion) && normalized.version === activeVersion
  const complete = normalized.switchState === "complete" && sameVersion
  return {
    available: hasDraftContent(normalized) && !normalized.savedAt,
    complete,
    pending: hasDraftContent(normalized) && !complete,
    fromVersion: normalized.previousVersion,
    version: normalized.version,
    site: normalized.site,
    note: normalized.note,
    point: normalized.point,
  }
}

/**
 * 旧版保存后若没来得及清空草稿，刷新时按草稿编号与本机日志对齐，
 * 避免已保存的观察回退成一份新的待办。
 */
export function reconcileWithRecords(
  draft: unknown,
  records: Array<Record<string, unknown>>,
) {
  const normalized = normalizeDraft(draft)
  const match = (Array.isArray(records) ? records : []).find(
    (row) => row && String(row.id) === normalized.id,
  )
  if (!match) {
    return { draft: normalized, alreadySaved: false }
  }
  const consumed: Draft = {
    ...emptyDraft(Date.now(), normalized.id),
    version: normalized.version,
    previousVersion: normalized.previousVersion,
    switchState: normalized.switchState,
    switchedAt: normalized.switchedAt,
    switchCompletedAt: normalized.switchCompletedAt,
    savedAt:
      text(match.savedAt) || text(match.created) || new Date().toISOString(),
    savedObservationId: String(match.id),
  }
  return { draft: consumed, alreadySaved: true }
}

/**
 * 由草稿生成观察记录。编号就是草稿编号，因此刷新、重开或再次提交
 * 都只会落在同一条上。
 */
export function observationFromDraft(
  draft: unknown,
  now = Date.now(),
): Observation {
  const normalized = normalizeDraft(draft)
  if (!text(normalized.site).trim() || !text(normalized.note).trim()) {
    throw new Error("请填写点位和笔记")
  }
  if (normalized.savedAt || normalized.savedObservationId) {
    throw new Error("这一笔已经保存过，不会重复提交")
  }
  return {
    id: normalized.id,
    site: text(normalized.site).trim(),
    note: text(normalized.note).trim(),
    point: normalized.point,
    createdAt: normalized.createdAt || new Date(now).toISOString(),
    savedAt: new Date(now).toISOString(),
    version: normalized.version,
    pending: true,
  }
}

/** 保存成功后的空白草稿；版本标记保留，下次恢复仍知道从哪一版接续。 */
export function draftAfterSave(
  draft: unknown,
  observationId: string,
  now = Date.now(),
): Draft {
  const previous = normalizeDraft(draft)
  const next = emptyDraft(now, newDraftId())
  next.version = previous.version
  next.previousVersion = previous.previousVersion
  next.switchState = previous.switchState
  next.switchedAt = previous.switchedAt
  next.switchCompletedAt = previous.switchCompletedAt
  next.savedAt = new Date(now).toISOString()
  next.savedObservationId = String(observationId)
  return next
}

/**
 * 幂等写入：同编号的观察只保留一份。已经存在的记录沿用原有状态，
 * 不把待办计数再加一次。
 */
export function upsertObservation(
  records: Observation[] | undefined,
  observation: Observation,
) {
  const rows = Array.isArray(records) ? records.slice() : []
  const index = rows.findIndex(
    (row) => row && String(row.id) === String(observation.id),
  )
  if (index >= 0) {
    const existing = rows[index]
    const merged: Observation = {
      ...existing,
      site: observation.site,
      note: observation.note,
      point: observation.point,
      createdAt: existing.createdAt || observation.createdAt,
      savedAt: existing.savedAt || observation.savedAt,
      version: existing.version || observation.version,
    }
    rows[index] = merged
    return { records: rows, row: merged, duplicate: true, added: false }
  }
  rows.push(observation)
  return { records: rows, row: observation, duplicate: false, added: true }
}

/** 本机日志去重：即便旧版本留下了重复数据，也只显示/导出一份。 */
export function uniqueObservations<T extends Record<string, unknown>>(
  records: T[] | undefined,
): T[] {
  const seen = new Map<string, T>()
  for (const row of Array.isArray(records) ? records : []) {
    if (!row || !row.id) continue
    const key = String(row.id)
    const previous = seen.get(key)
    const time = text(row.savedAt) || text(row.created) || text(row.createdAt)
    const previousTime = previous
      ? text(previous.savedAt) || text(previous.created) || text(previous.createdAt)
      : ""
    if (!previous || time >= previousTime) seen.set(key, row)
  }
  return [...seen.values()].sort((a, b) =>
    (text(b.createdAt) || text(b.created) || "").localeCompare(
      text(a.createdAt) || text(a.created) || "",
    ),
  )
}

/** 标签页心跳登记，用于判断清理缓存时哪些版本仍有旧标签在记录。 */
export function readClients(
  storage: KeyValueStore,
  now = Date.now(),
  ttl = CLIENT_TTL_MS,
): Record<string, ClientRecord> {
  let raw: unknown
  try {
    raw = JSON.parse(storage.getItem(CLIENTS_KEY) || "{}")
  } catch {
    return {}
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const active: Record<string, ClientRecord> = {}
  for (const [tabId, record] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    if (!record || typeof record !== "object") continue
    const item = record as Record<string, unknown>
    if (!item.version) continue
    if (now - Number(item.seenAt || 0) > ttl) continue
    active[tabId] = {
      version: text(item.version),
      switchState: text(item.switchState, "pending"),
      seenAt: Number(item.seenAt) || 0,
    }
  }
  return active
}

export function registerClient(
  storage: KeyValueStore,
  tabId: string,
  version: string,
  switchState: string,
  now = Date.now(),
): Record<string, ClientRecord> {
  const active = readClients(storage, now)
  active[tabId] = { version, switchState, seenAt: now }
  try {
    storage.setItem(CLIENTS_KEY, JSON.stringify(active))
  } catch {
    // 心跳失败不影响记录本身。
  }
  return active
}

export function forgetClient(
  storage: KeyValueStore,
  tabId: string,
  now = Date.now(),
): Record<string, ClientRecord> {
  const active = readClients(storage, now)
  delete active[tabId]
  try {
    storage.setItem(CLIENTS_KEY, JSON.stringify(active))
  } catch {
    // ignore
  }
  return active
}

export type CleanupPlan = {
  remove: string[]
  keep: string[]
  keptForClients: string[]
  other: string[]
}

/**
 * 清理计划：只清明确的失败/未完成下载（staging、failed），
 * 所有完整的版本缓存都保留——旧标签可能正从其中读取脚本、样式，
 * 正在记录的草稿也依赖它们继续工作。
 */
export function cleanupPlan(
  cacheNames: string[] | undefined,
  options: { activeVersion?: string | null; clientVersions?: string[] } = {},
): CleanupPlan {
  const activeVersion = options.activeVersion ?? null
  const clientVersions = options.clientVersions ?? []
  const remove: string[] = []
  const keep: string[] = []
  const keptForClients: string[] = []
  const other: string[] = []
  for (const name of Array.isArray(cacheNames) ? cacheNames : []) {
    if (
      name.startsWith(STAGING_CACHE_PREFIX) ||
      name.startsWith(FAILED_CACHE_PREFIX)
    ) {
      remove.push(name)
      continue
    }
    if (name.startsWith(ASSET_CACHE_PREFIX)) {
      keep.push(name)
      const version = name.slice(ASSET_CACHE_PREFIX.length)
      if (version !== activeVersion || clientVersions.includes(version)) {
        keptForClients.push(name)
      }
      continue
    }
    keep.push(name)
    other.push(name)
  }
  return { remove, keep, keptForClients, other }
}

export type UpdateSummary = {
  state: "complete" | "pending"
  reason:
    | "complete"
    | "in-progress"
    | "not-active"
    | "version-mismatch"
    | "cache-missing"
    | "unsupported"
  message: string
}

/**
 * 核验“这次更新是否仍待补齐”。
 * 只要还有下载中/等待接管的版本，或最新页面版本与已接管资源版本不一致，
 * 或当前版本缓存不完整，都算待补齐。
 */
export function summarizeUpdate(input: {
  pageVersion: string
  activeVersion?: string | null
  installing?: boolean
  waiting?: boolean
  cacheNames?: string[]
  supported?: boolean
}): UpdateSummary {
  const {
    pageVersion,
    activeVersion = null,
    installing = false,
    waiting = false,
    cacheNames = [],
    supported = true,
  } = input
  if (!supported) {
    return {
      state: "pending",
      reason: "unsupported",
      message: "此浏览器不支持离线接管，请以本机日志与草稿为准。",
    }
  }
  if (installing || waiting) {
    return {
      state: "pending",
      reason: "in-progress",
      message: "新版仍在下载或等待接管，本次更新待补齐。旧版入口与草稿保持可用。",
    }
  }
  if (!activeVersion) {
    return {
      state: "pending",
      reason: "not-active",
      message: "尚未确认新版已接管，本次更新待补齐。可稍后再次核验。",
    }
  }
  if (activeVersion !== pageVersion) {
    return {
      state: "pending",
      reason: "version-mismatch",
      message: `最新页面 v${pageVersion} 与已接管资源 v${activeVersion} 不一致，本次更新待补齐。`,
    }
  }
  if (!cacheNames.includes(assetCacheName(pageVersion))) {
    return {
      state: "pending",
      reason: "cache-missing",
      message: `已接管 v${pageVersion}，但本版本缓存不完整，本次更新待补齐。`,
    }
  }
  return {
    state: "complete",
    reason: "complete",
    message: `v${pageVersion} 的页面、脚本与样式已整套接管，本次更新已完成。`,
  }
}

export type CleanupAudit = {
  id: string
  at: string
  requestedBy: string
  removed: string[]
  kept: { name: string; version: string | null }[]
  keptForClients: string[]
  failed: string[]
  activeVersion: string | null
}

function versionFromCacheName(name: string): string | null {
  return name.startsWith(ASSET_CACHE_PREFIX)
    ? name.slice(ASSET_CACHE_PREFIX.length)
    : null
}

/**
 * 执行清理并把结果写成可回查的记录。
 * 只删除计划内的失败下载；任何删除失败都原样记进 failed。
 */
export async function cleanupFailedDownloads(input: {
  cacheStore: CacheStore
  storage: KeyValueStore
  requestedBy: string
  activeVersion?: string | null
  now?: Date
}): Promise<CleanupAudit> {
  const now = input.now ?? new Date()
  const names = await input.cacheStore.keys()
  const clients = readClients(input.storage, now.getTime())
  const clientVersions = Object.values(clients).map((item) => item.version)
  const plan = cleanupPlan(names, {
    activeVersion: input.activeVersion ?? null,
    clientVersions,
  })
  const audit: CleanupAudit = {
    id: `${now.getTime()}-${Math.random().toString(16).slice(2)}`,
    at: now.toISOString(),
    requestedBy: input.requestedBy,
    removed: [],
    kept: plan.keep.map((name) => ({
      name,
      version: versionFromCacheName(name),
    })),
    keptForClients: plan.keptForClients,
    failed: [],
    activeVersion: input.activeVersion ?? null,
  }
  for (const name of plan.remove) {
    try {
      if (await input.cacheStore.delete(name)) audit.removed.push(name)
      else audit.failed.push(name)
    } catch (error) {
      audit.failed.push(`${name}: ${error instanceof Error ? error.message : "删除失败"}`)
    }
  }
  try {
    const previous = readCleanupAudits(input.storage)
    input.storage.setItem(
      CLEANUP_KEY,
      JSON.stringify([audit, ...previous].slice(0, MAX_CLEANUP_AUDITS)),
    )
  } catch {
    // 清理本身已完成；记录写不下时由页面提示，但已删的失败下载不必重复删。
  }
  return audit
}

export function normalizeAudit(raw: unknown): CleanupAudit | null {
  if (!raw || typeof raw !== "object") return null
  const item = raw as Record<string, unknown>
  if (!text(item.at) || !text(item.id)) return null
  return {
    id: text(item.id),
    at: text(item.at),
    requestedBy: text(item.requestedBy),
    removed: Array.isArray(item.removed) ? item.removed.map(String) : [],
    kept: Array.isArray(item.kept)
      ? item.kept
          .filter((entry) => entry && typeof entry === "object")
          .map((entry) => {
            const kept = entry as Record<string, unknown>
            return {
              name: text(kept.name),
              version: text(kept.version) || null,
            }
          })
      : [],
    keptForClients: Array.isArray(item.keptForClients)
      ? item.keptForClients.map(String)
      : [],
    failed: Array.isArray(item.failed) ? item.failed.map(String) : [],
    activeVersion: text(item.activeVersion) || null,
  }
}

export function readCleanupAudits(storage: KeyValueStore): CleanupAudit[] {
  try {
    const parsed = JSON.parse(storage.getItem(CLEANUP_KEY) || "[]")
    return Array.isArray(parsed)
      ? parsed.map(normalizeAudit).filter((item): item is CleanupAudit => Boolean(item))
      : []
  } catch {
    return []
  }
}

/** 读取观察页写入的更新状态；无法识别时返回 null。 */
export function readUpdateState(storage: KeyValueStore) {
  try {
    const raw = JSON.parse(storage.getItem(UPDATE_KEY) || "null")
    if (!raw || typeof raw !== "object") return null
    const item = raw as Record<string, unknown>
    if (!text(item.pageVersion)) return null
    return {
      pageVersion: text(item.pageVersion),
      activeVersion: text(item.activeVersion) || null,
      waitingVersion: text(item.waitingVersion) || null,
      installing: Boolean(item.installing),
      waiting: Boolean(item.waiting),
      state: text(item.state, "pending"),
      reason: text(item.reason),
      message: text(item.message),
      checkedAt: text(item.checkedAt) || null,
      tabId: text(item.tabId) || null,
      caches: Array.isArray(item.caches) ? item.caches.map(String) : [],
      clients: item.clients,
      draft: item.draft,
    }
  } catch {
    return null
  }
}
