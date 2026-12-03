// src/shared/notebook-core.ts
var DRAFT_KEY = "field-notebook-draft";
var CLIENTS_KEY = "field-notebook-open-clients";
var UPDATE_KEY = "field-notebook-update";
var UPDATE_REQUEST_KEY = "field-notebook-update-request";
var CLEANUP_KEY = "field-notebook-cleanup";
var CACHE_PREFIX = "field-notebook:";
var ASSET_CACHE_PREFIX = `${CACHE_PREFIX}assets:`;
var STAGING_CACHE_PREFIX = `${CACHE_PREFIX}staging:`;
var FAILED_CACHE_PREFIX = `${CACHE_PREFIX}failed:`;
var CLIENT_TTL_MS = 12e4;
var MAX_CLEANUP_AUDITS = 20;
var text = (value, fallback = "") => typeof value === "string" ? value : fallback;
function assetCacheName(version) {
  return `${ASSET_CACHE_PREFIX}${version}`;
}
function newDraftId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
function emptyDraft(now = Date.now(), id = newDraftId()) {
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
    savedObservationId: null
  };
}
function pointFrom(raw) {
  if (!raw || typeof raw !== "object") return null;
  const source = raw;
  const lat = Number(source.lat);
  const lon = Number(source.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const accuracy = Number(source.accuracy);
  return { lat, lon, accuracy: Number.isFinite(accuracy) ? accuracy : 0 };
}
function normalizeDraft(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyDraft(now);
  }
  const source = raw;
  const base = emptyDraft(now, text(source.id) || newDraftId());
  const stamps = source.fieldUpdatedAt && typeof source.fieldUpdatedAt === "object" && !Array.isArray(source.fieldUpdatedAt) ? source.fieldUpdatedAt : {};
  const legacyStamp = Number(source.updatedAt) || now;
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
      point: Number(stamps.point) || (source.point ? legacyStamp : 0)
    },
    version: text(source.version) || null,
    previousVersion: text(source.previousVersion) || null,
    switchState: source.switchState === "complete" || source.switchState === "pending" ? source.switchState : "new",
    switchedAt: Number(source.switchedAt) || null,
    switchCompletedAt: Number(source.switchCompletedAt) || null,
    savedAt: text(source.savedAt) || null,
    savedObservationId: text(source.savedObservationId) || null
  };
}
function hasDraftContent(draft) {
  return Boolean(
    draft && (text(draft.site).trim() || text(draft.note).trim() || draft.point)
  );
}
function mergeDrafts(local, incoming) {
  const a = normalizeDraft(local);
  const b = normalizeDraft(incoming);
  if (a.id !== b.id) {
    const aHas = hasDraftContent(a);
    const bHas = hasDraftContent(b);
    if (bHas && !aHas) return b;
    if (aHas && !bHas) return a;
    return b.updatedAt >= a.updatedAt ? b : a;
  }
  const next = {
    ...a,
    fieldUpdatedAt: { ...a.fieldUpdatedAt }
  };
  let touched = false;
  for (const field of ["site", "note", "point"]) {
    if (b.fieldUpdatedAt[field] > next.fieldUpdatedAt[field]) {
      next[field] = b[field];
      next.fieldUpdatedAt[field] = b.fieldUpdatedAt[field];
      touched = true;
    }
  }
  if (touched && !b.savedAt) {
    next.savedAt = null;
    next.savedObservationId = null;
  }
  if (b.updatedAt > next.updatedAt) next.updatedAt = b.updatedAt;
  if ((b.switchedAt || 0) > (next.switchedAt || 0)) {
    next.version = b.version;
    next.previousVersion = b.previousVersion;
    next.switchedAt = b.switchedAt;
  }
  if (b.switchState === "complete" || next.switchState === "complete") {
    next.switchState = "complete";
  } else if (b.switchState === "pending" || next.switchState === "pending") {
    next.switchState = "pending";
  }
  if ((b.switchCompletedAt || 0) > (next.switchCompletedAt || 0)) {
    next.switchCompletedAt = b.switchCompletedAt;
  }
  if (b.savedAt && (!next.savedAt || b.savedAt > next.savedAt)) {
    next.savedAt = b.savedAt;
    next.savedObservationId = b.savedObservationId;
  }
  return next;
}
function applyDraftInput(draft, values, now = Date.now()) {
  const next = normalizeDraft(draft);
  next.fieldUpdatedAt = { ...next.fieldUpdatedAt };
  if (Object.prototype.hasOwnProperty.call(values, "site")) {
    next.site = text(values.site);
    next.fieldUpdatedAt.site = now;
  }
  if (Object.prototype.hasOwnProperty.call(values, "note")) {
    next.note = text(values.note);
    next.fieldUpdatedAt.note = now;
  }
  if (Object.prototype.hasOwnProperty.call(values, "point")) {
    next.point = pointFrom(values.point);
    next.fieldUpdatedAt.point = now;
  }
  next.updatedAt = now;
  next.savedAt = null;
  next.savedObservationId = null;
  return next;
}
function beginDraftSwitch(draft, version, now = Date.now()) {
  const next = normalizeDraft(draft);
  if (!version || next.version === version) return next;
  next.previousVersion = next.version;
  next.version = version;
  next.switchState = "pending";
  next.switchedAt = now;
  next.switchCompletedAt = null;
  return next;
}
function completeDraftSwitch(draft, activeVersion, now = Date.now()) {
  const next = normalizeDraft(draft);
  const complete = Boolean(activeVersion) && next.version === activeVersion;
  if (complete && (next.switchState !== "complete" || !next.switchCompletedAt)) {
    next.switchState = "complete";
    next.switchCompletedAt = now;
  }
  return {
    draft: next,
    complete,
    resumeReady: complete && hasDraftContent(next) && !next.savedAt
  };
}
function resumeInfo(draft, activeVersion) {
  const normalized = normalizeDraft(draft);
  const sameVersion = Boolean(activeVersion) && normalized.version === activeVersion;
  const complete = normalized.switchState === "complete" && sameVersion;
  return {
    available: hasDraftContent(normalized) && !normalized.savedAt,
    complete,
    pending: hasDraftContent(normalized) && !complete,
    fromVersion: normalized.previousVersion,
    version: normalized.version,
    site: normalized.site,
    note: normalized.note,
    point: normalized.point
  };
}
function reconcileWithRecords(draft, records) {
  const normalized = normalizeDraft(draft);
  const match = (Array.isArray(records) ? records : []).find(
    (row) => row && String(row.id) === normalized.id
  );
  if (!match) {
    return { draft: normalized, alreadySaved: false };
  }
  const consumed = {
    ...emptyDraft(Date.now(), normalized.id),
    version: normalized.version,
    previousVersion: normalized.previousVersion,
    switchState: normalized.switchState,
    switchedAt: normalized.switchedAt,
    switchCompletedAt: normalized.switchCompletedAt,
    savedAt: text(match.savedAt) || text(match.created) || (/* @__PURE__ */ new Date()).toISOString(),
    savedObservationId: String(match.id)
  };
  return { draft: consumed, alreadySaved: true };
}
function observationFromDraft(draft, now = Date.now()) {
  const normalized = normalizeDraft(draft);
  if (!text(normalized.site).trim() || !text(normalized.note).trim()) {
    throw new Error("请填写点位和笔记");
  }
  if (normalized.savedAt || normalized.savedObservationId) {
    throw new Error("这一笔已经保存过，不会重复提交");
  }
  return {
    id: normalized.id,
    site: text(normalized.site).trim(),
    note: text(normalized.note).trim(),
    point: normalized.point,
    createdAt: normalized.createdAt || new Date(now).toISOString(),
    savedAt: new Date(now).toISOString(),
    version: normalized.version,
    pending: true
  };
}
function draftAfterSave(draft, observationId, now = Date.now()) {
  const previous = normalizeDraft(draft);
  const next = emptyDraft(now, newDraftId());
  next.version = previous.version;
  next.previousVersion = previous.previousVersion;
  next.switchState = previous.switchState;
  next.switchedAt = previous.switchedAt;
  next.switchCompletedAt = previous.switchCompletedAt;
  next.savedAt = new Date(now).toISOString();
  next.savedObservationId = String(observationId);
  return next;
}
function upsertObservation(records, observation) {
  const rows = Array.isArray(records) ? records.slice() : [];
  const index = rows.findIndex(
    (row) => row && String(row.id) === String(observation.id)
  );
  if (index >= 0) {
    const existing = rows[index];
    const merged = {
      ...existing,
      site: observation.site,
      note: observation.note,
      point: observation.point,
      createdAt: existing.createdAt || observation.createdAt,
      savedAt: existing.savedAt || observation.savedAt,
      version: existing.version || observation.version
    };
    rows[index] = merged;
    return { records: rows, row: merged, duplicate: true, added: false };
  }
  rows.push(observation);
  return { records: rows, row: observation, duplicate: false, added: true };
}
function uniqueObservations(records) {
  const seen = /* @__PURE__ */ new Map();
  for (const row of Array.isArray(records) ? records : []) {
    if (!row || !row.id) continue;
    const key = String(row.id);
    const previous = seen.get(key);
    const time = text(row.savedAt) || text(row.created) || text(row.createdAt);
    const previousTime = previous ? text(previous.savedAt) || text(previous.created) || text(previous.createdAt) : "";
    if (!previous || time >= previousTime) seen.set(key, row);
  }
  return [...seen.values()].sort(
    (a, b) => (text(b.createdAt) || text(b.created) || "").localeCompare(
      text(a.createdAt) || text(a.created) || ""
    )
  );
}
function readClients(storage, now = Date.now(), ttl = CLIENT_TTL_MS) {
  let raw;
  try {
    raw = JSON.parse(storage.getItem(CLIENTS_KEY) || "{}");
  } catch {
    return {};
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const active = {};
  for (const [tabId, record] of Object.entries(
    raw
  )) {
    if (!record || typeof record !== "object") continue;
    const item = record;
    if (!item.version) continue;
    if (now - Number(item.seenAt || 0) > ttl) continue;
    active[tabId] = {
      version: text(item.version),
      switchState: text(item.switchState, "pending"),
      seenAt: Number(item.seenAt) || 0
    };
  }
  return active;
}
function registerClient(storage, tabId, version, switchState, now = Date.now()) {
  const active = readClients(storage, now);
  active[tabId] = { version, switchState, seenAt: now };
  try {
    storage.setItem(CLIENTS_KEY, JSON.stringify(active));
  } catch {
  }
  return active;
}
function forgetClient(storage, tabId, now = Date.now()) {
  const active = readClients(storage, now);
  delete active[tabId];
  try {
    storage.setItem(CLIENTS_KEY, JSON.stringify(active));
  } catch {
  }
  return active;
}
function cleanupPlan(cacheNames, options = {}) {
  const activeVersion = options.activeVersion ?? null;
  const clientVersions = options.clientVersions ?? [];
  const remove = [];
  const keep = [];
  const keptForClients = [];
  const other = [];
  for (const name of Array.isArray(cacheNames) ? cacheNames : []) {
    if (name.startsWith(STAGING_CACHE_PREFIX) || name.startsWith(FAILED_CACHE_PREFIX)) {
      remove.push(name);
      continue;
    }
    if (name.startsWith(ASSET_CACHE_PREFIX)) {
      keep.push(name);
      const version = name.slice(ASSET_CACHE_PREFIX.length);
      if (version !== activeVersion || clientVersions.includes(version)) {
        keptForClients.push(name);
      }
      continue;
    }
    keep.push(name);
    other.push(name);
  }
  return { remove, keep, keptForClients, other };
}
function summarizeUpdate(input) {
  const {
    pageVersion,
    activeVersion = null,
    installing = false,
    waiting = false,
    cacheNames = [],
    supported = true
  } = input;
  if (!supported) {
    return {
      state: "pending",
      reason: "unsupported",
      message: "此浏览器不支持离线接管，请以本机日志与草稿为准。"
    };
  }
  if (installing || waiting) {
    return {
      state: "pending",
      reason: "in-progress",
      message: "新版仍在下载或等待接管，本次更新待补齐。旧版入口与草稿保持可用。"
    };
  }
  if (!activeVersion) {
    return {
      state: "pending",
      reason: "not-active",
      message: "尚未确认新版已接管，本次更新待补齐。可稍后再次核验。"
    };
  }
  if (activeVersion !== pageVersion) {
    return {
      state: "pending",
      reason: "version-mismatch",
      message: `最新页面 v${pageVersion} 与已接管资源 v${activeVersion} 不一致，本次更新待补齐。`
    };
  }
  if (!cacheNames.includes(assetCacheName(pageVersion))) {
    return {
      state: "pending",
      reason: "cache-missing",
      message: `已接管 v${pageVersion}，但本版本缓存不完整，本次更新待补齐。`
    };
  }
  return {
    state: "complete",
    reason: "complete",
    message: `v${pageVersion} 的页面、脚本与样式已整套接管，本次更新已完成。`
  };
}
function versionFromCacheName(name) {
  return name.startsWith(ASSET_CACHE_PREFIX) ? name.slice(ASSET_CACHE_PREFIX.length) : null;
}
async function cleanupFailedDownloads(input) {
  const now = input.now ?? /* @__PURE__ */ new Date();
  const names = await input.cacheStore.keys();
  const clients = readClients(input.storage, now.getTime());
  const clientVersions = Object.values(clients).map((item) => item.version);
  const plan = cleanupPlan(names, {
    activeVersion: input.activeVersion ?? null,
    clientVersions
  });
  const audit = {
    id: `${now.getTime()}-${Math.random().toString(16).slice(2)}`,
    at: now.toISOString(),
    requestedBy: input.requestedBy,
    removed: [],
    kept: plan.keep.map((name) => ({
      name,
      version: versionFromCacheName(name)
    })),
    keptForClients: plan.keptForClients,
    failed: [],
    activeVersion: input.activeVersion ?? null
  };
  for (const name of plan.remove) {
    try {
      if (await input.cacheStore.delete(name)) audit.removed.push(name);
      else audit.failed.push(name);
    } catch (error) {
      audit.failed.push(`${name}: ${error instanceof Error ? error.message : "删除失败"}`);
    }
  }
  try {
    const previous = readCleanupAudits(input.storage);
    input.storage.setItem(
      CLEANUP_KEY,
      JSON.stringify([audit, ...previous].slice(0, MAX_CLEANUP_AUDITS))
    );
  } catch {
  }
  return audit;
}
function normalizeAudit(raw) {
  if (!raw || typeof raw !== "object") return null;
  const item = raw;
  if (!text(item.at) || !text(item.id)) return null;
  return {
    id: text(item.id),
    at: text(item.at),
    requestedBy: text(item.requestedBy),
    removed: Array.isArray(item.removed) ? item.removed.map(String) : [],
    kept: Array.isArray(item.kept) ? item.kept.filter((entry) => entry && typeof entry === "object").map((entry) => {
      const kept = entry;
      return {
        name: text(kept.name),
        version: text(kept.version) || null
      };
    }) : [],
    keptForClients: Array.isArray(item.keptForClients) ? item.keptForClients.map(String) : [],
    failed: Array.isArray(item.failed) ? item.failed.map(String) : [],
    activeVersion: text(item.activeVersion) || null
  };
}
function readCleanupAudits(storage) {
  try {
    const parsed = JSON.parse(storage.getItem(CLEANUP_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.map(normalizeAudit).filter((item) => Boolean(item)) : [];
  } catch {
    return [];
  }
}
function readUpdateState(storage) {
  try {
    const raw = JSON.parse(storage.getItem(UPDATE_KEY) || "null");
    if (!raw || typeof raw !== "object") return null;
    const item = raw;
    if (!text(item.pageVersion)) return null;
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
      draft: item.draft
    };
  } catch {
    return null;
  }
}
export {
  ASSET_CACHE_PREFIX,
  CACHE_PREFIX,
  CLEANUP_KEY,
  CLIENTS_KEY,
  CLIENT_TTL_MS,
  DRAFT_KEY,
  FAILED_CACHE_PREFIX,
  MAX_CLEANUP_AUDITS,
  STAGING_CACHE_PREFIX,
  UPDATE_KEY,
  UPDATE_REQUEST_KEY,
  applyDraftInput,
  assetCacheName,
  beginDraftSwitch,
  cleanupFailedDownloads,
  cleanupPlan,
  completeDraftSwitch,
  draftAfterSave,
  emptyDraft,
  forgetClient,
  hasDraftContent,
  mergeDrafts,
  newDraftId,
  normalizeAudit,
  normalizeDraft,
  observationFromDraft,
  readCleanupAudits,
  readClients,
  readUpdateState,
  reconcileWithRecords,
  registerClient,
  resumeInfo,
  summarizeUpdate,
  uniqueObservations,
  upsertObservation
};
