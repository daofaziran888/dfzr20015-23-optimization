import { $, list, action, notify } from "./client.js";
import {
  DRAFT_KEY,
  CLIENT_TTL_MS,
  UPDATE_KEY,
  UPDATE_REQUEST_KEY,
  normalizeDraft,
  mergeDrafts,
  applyDraftInput,
  emptyDraft,
  beginDraftSwitch,
  completeDraftSwitch,
  resumeInfo,
  observationFromDraft,
  draftAfterSave,
  uniqueObservations,
  reconcileWithRecords,
  readClients,
  registerClient,
  forgetClient,
  summarizeUpdate,
  cleanupFailedDownloads,
  readCleanupAudits,
} from "./notebook-core.js";

/* -------------------------------------------------------------- 本页版本 */

function rawVersion(value) {
  if (!value || value.includes("__")) return "dev";
  return value;
}

/** 本页脚本自己的版本：构建时写在 main.js?v= 里，样式/页面与它同批发布。 */
function scriptVersion() {
  // 测试可以预置版本；正常运行从页面自己的 main.js?v= 读取。
  if (typeof window.__TEST_SCRIPT_VERSION__ === "string") {
    return rawVersion(window.__TEST_SCRIPT_VERSION__);
  }
  const script = [...document.querySelectorAll("script[src]")].find((item) =>
    /main\.js/.test(item.getAttribute("src") || ""),
  );
  if (!script) return "dev";
  try {
    return rawVersion(
      new URL(script.getAttribute("src"), window.location.href).searchParams.get(
        "v",
      ),
    );
  } catch {
    return "dev";
  }
}

const pageVersion = scriptVersion();
const tabId =
  sessionStorage.getItem("field-notebook-tab") ||
  (() => {
    const id = `tab-${Math.random().toString(16).slice(2)}`;
    sessionStorage.setItem("field-notebook-tab", id);
    return id;
  })();

function localGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function localSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------- 本机日志 */

const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("field-notebook-v1", 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains("observations")) {
      db.createObjectStore("observations", { keyPath: "id" });
    }
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function records() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db
      .transaction("observations")
      .objectStore("observations")
      .getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}

async function store(row) {
  const db = await database;
  await new Promise((resolve, reject) => {
    const tx = db.transaction("observations", "readwrite");
    tx.objectStore("observations").put(row);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
  });
}

/* -------------------------------------------------------------- 草稿 */

function readDraft() {
  const raw = localGet(DRAFT_KEY);
  if (!raw) return emptyDraft();
  try {
    return normalizeDraft(JSON.parse(raw));
  } catch {
    // 损坏的草稿不删除：先备份原文，再给一份空草稿继续写。
    localSet(`${DRAFT_KEY}-damaged`, raw);
    return emptyDraft();
  }
}

let draft = readDraft();
let updateState = null;

function persistDraft(next = draft) {
  draft = next;
  if (!localSet(DRAFT_KEY, JSON.stringify(draft))) {
    notify("草稿写入失败，请检查本机可用空间", true);
    return false;
  }
  return true;
}

function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}

function renderDraft() {
  $("site").value = draft.site || "";
  $("note").value = draft.note || "";
  $("location").textContent = coordinates(draft.point);
  renderResume();
}

function renderResume() {
  const info = resumeInfo(draft, updateState ? updateState.activeVersion : null);
  $("resume").hidden = !info.available && !info.pending;
  $("resume-button").hidden = !info.available;
  $("resume-status").textContent = info.complete
    ? `新版 v${info.version} 已接管，草稿可以继续写入`
    : info.pending
      ? `草稿来自 ${info.fromVersion ? `v${info.fromVersion}` : "旧版"}，新版入口尚未补齐；已有文字和坐标都保留`
      : "";
  $("resume-version").textContent = info.version ? `v${info.version}` : "";
}

function saveDraftInput() {
  const site = $("site").value;
  const note = $("note").value;
  if (!site.length && !note.length && !draft.site && !draft.note) return;
  persistDraft(applyDraftInput(draft, { site, note }));
}

/* -------------------------------------------------------------- 更新核验 */

async function askWorker(worker, message, timeout = 3000) {
  if (!worker) return null;
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), timeout);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data || null);
    };
    try {
      worker.postMessage(message, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

async function cacheNames() {
  if (typeof caches === "undefined") return [];
  try {
    return await caches.keys();
  } catch {
    return [];
  }
}

async function verifyUpdate() {
  if (!("serviceWorker" in navigator) || !navigator.serviceWorker) {
    updateState = {
      pageVersion,
      activeVersion: null,
      waitingVersion: null,
      ...summarizeUpdate({ pageVersion, supported: false }),
      caches: [],
    };
    publishUpdate();
    return updateState;
  }
  const registration = await navigator.serviceWorker.getRegistration();
  const activeState = await askWorker(registration && registration.active, {
    type: "STATE",
  });
  const activeVersion = (activeState && activeState.version) || null;
  const waiting = Boolean(registration && registration.waiting);
  const installing = Boolean(registration && registration.installing);
  const waitingState = waiting
    ? await askWorker(registration.waiting, { type: "STATE" })
    : null;
  const names = await cacheNames();
  const summary = summarizeUpdate({
    pageVersion,
    activeVersion,
    installing,
    waiting,
    cacheNames: names,
  });
  updateState = {
    pageVersion,
    activeVersion,
    waitingVersion: (waitingState && waitingState.version) || null,
    installing,
    waiting,
    ...summary,
    caches: names,
  };
  // 只有当前页面版本就是已接管版本，才把这次切换标记为完成；
  // 旧版页面仍然打开时不能替新版宣告完成。
  const completion = completeDraftSwitch(
    draft,
    activeVersion === pageVersion ? activeVersion : null,
  );
  if (completion.draft.switchState !== draft.switchState) {
    persistDraft(completion.draft);
  }
  publishUpdate();
  renderResume();
  return updateState;
}

function publishUpdate() {
  if (!updateState) return;
  const payload = {
    ...updateState,
    checkedAt: new Date().toISOString(),
    tabId,
    clients: readClients(localStorage),
    draft: resumeInfo(draft, updateState.activeVersion),
  };
  localSet(UPDATE_KEY, JSON.stringify(payload));
  window.__FIELD_NOTEBOOK_UPDATE__ = payload;
  $("update").textContent = updateState.message;
  $("update").classList.toggle("error", updateState.state !== "complete");
}

async function recheck() {
  const names = await cacheNames();
  if (updateState) updateState.caches = names;
  await verifyUpdate();
  notify(
    updateState.state === "complete"
      ? "核验完成：本次更新已整套接管"
      : "核验完成：本次更新仍待补齐，旧版草稿入口保持可用",
  );
}

/* -------------------------------------------------------------- 接续入口 */

async function resumeDraft() {
  const saved = readDraft();
  if (saved.savedAt && !saved.site && !saved.note) {
    notify("上一笔已经保存到本机日志，没有未完成的草稿");
    return;
  }
  const rows = await records();
  const merged = mergeDrafts(draft, saved);
  // 已保存过的那一笔不再出现在待办，即便草稿里还留着它的文字。
  persistDraft(reconcileWithRecords(merged, rows).draft);
  renderDraft();
  $("note").focus();
  notify(
    draft.previousVersion && draft.version !== draft.previousVersion
      ? `已接续 v${draft.previousVersion} 写的草稿，可以继续写入`
      : "已恢复上次草稿，可以继续写入",
  );
}

/* -------------------------------------------------------------- 清理与回查 */

function renderAudits(rows) {
  list(
    rows,
    (el, row) => {
      const title = document.createElement("strong");
      const text = document.createElement("p");
      const meta = document.createElement("small");
      title.textContent = `${new Date(row.at).toLocaleString()} · 清理 ${row.removed.length} 个未完成下载`;
      text.textContent = row.failed.length
        ? `未能清理：${row.failed.join("；")}`
        : `完整版本保留 ${row.kept.length} 套，正在记录的旧标签仍可继续读取`;
      meta.textContent = row.kept
        .filter((item) => item.version)
        .map((item) => `v${item.version}`)
        .join(" · ");
      el.append(title, text, meta);
    },
    "尚无清理记录。",
  );
}

action($("reset-audit"), "click", async () => {
  if (typeof caches === "undefined") throw new Error("此设备不支持缓存清理");
  const audit = await cleanupFailedDownloads({
    cacheStore: caches,
    storage: localStorage,
    requestedBy: pageVersion,
    activeVersion: updateState ? updateState.activeVersion : null,
  });
  renderAudits(readCleanupAudits(localStorage));
  await verifyUpdate();
  notify(
    audit.removed.length
      ? `已清理 ${audit.removed.length} 个失败下载，结果已记录可回查`
      : "没有可清理的失败下载，结果已记录可回查",
  );
});

/* -------------------------------------------------------------- 页面装配 */

renderDraft();

$("form").addEventListener("input", () => {
  saveDraftInput();
  publishUpdate();
});
window.addEventListener("pagehide", () => {
  saveDraftInput();
  forgetClient(localStorage, tabId);
  publishUpdate();
});

window.addEventListener("storage", (event) => {
  if (event.key === DRAFT_KEY) {
    let incoming = null;
    try {
      incoming = event.newValue ? normalizeDraft(JSON.parse(event.newValue)) : null;
    } catch {
      return;
    }
    if (!incoming) return;
    // 已保存的那一笔不能被另一标签的旧内容复活。
    const savedAt = draft.savedAt ? Date.parse(draft.savedAt) : 0;
    if (savedAt && !incoming.savedAt && incoming.updatedAt <= savedAt) return;
    draft = incoming.savedAt ? incoming : mergeDrafts(draft, incoming);
    renderDraft();
  }
  if (event.key === UPDATE_KEY) {
    verifyUpdate().catch(() => {});
  }
  if (event.key === UPDATE_REQUEST_KEY) {
    // 离线缓存页请求单独核验本次更新时，观察页重新检查接管状态。
    verifyUpdate().catch(() => {});
  }
});

action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  // 定位期间另一标签可能写入了更新的文字，先合并再落坐标。
  draft = mergeDrafts(draft, readDraft());
  persistDraft(
    applyDraftInput(draft, {
      point: {
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
      },
    }),
  );
  $("location").textContent = coordinates(draft.point);
  publishUpdate();
  notify("定位已加入草稿");
});

action($("resume-button"), "click", resumeDraft);
action($("export"), "click", async () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(uniqueObservations(await records()), null, 2)], {
      type: "application/json",
    }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "field-notebook.json";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

async function refresh() {
  list(
    uniqueObservations(await records()),
    (el, row) => {
      const title = document.createElement("strong");
      const text = document.createElement("p");
      const meta = document.createElement("small");
      title.textContent = row.site;
      text.textContent = row.note;
      meta.textContent = `${new Date(row.createdAt || row.created).toLocaleString()} · ${coordinates(row.point)}${row.version ? ` · v${row.version}` : ""}`;
      el.append(title, text, meta);
    },
    "本机尚无观察记录。",
  );
}

action($("form"), "submit", async () => {
  saveDraftInput();
  if (draft.savedAt) {
    notify("这一笔已经保存在本机日志，不会重复提交");
    return;
  }
  const observation = observationFromDraft(draft);
  const existing = await records();
  const duplicate = existing.find(
    (row) => String(row.id) === String(observation.id),
  );
  if (duplicate) {
    // 保存成功但刷新回退到旧草稿：按草稿编号对齐，不新增待办。
    persistDraft(reconcileWithRecords(draft, existing).draft);
    renderDraft();
    await refresh();
    notify("这一笔已在本机日志中，无需重复保存");
    return;
  }
  try {
    await store(observation);
  } catch (error) {
    // 保存失败时保留草稿文字和坐标，下次可继续写入。
    notify(`保存失败：${error.message}`, true);
    throw error;
  }
  persistDraft(draftAfterSave(draft, observation.id));
  renderDraft();
  publishUpdate();
  await refresh();
  notify("已保存在这台设备");
});

/* -------------------------------------------------------------- 启动 */

async function start() {
  // 刷新回退到旧草稿时，按草稿编号与本机日志对齐，已保存的观察不变成新待办。
  const startupRows = await records();
  draft = reconcileWithRecords(draft, startupRows).draft;
  draft = beginDraftSwitch(draft, pageVersion);
  persistDraft(draft);
  renderDraft();
  renderAudits(readCleanupAudits(localStorage));
  await refresh();

  registerClient(localStorage, tabId, pageVersion, draft.switchState);
  publishUpdate();
  setInterval(() => {
    registerClient(
      localStorage,
      tabId,
      pageVersion,
      draft.switchState,
      Date.now(),
      CLIENT_TTL_MS,
    );
    publishUpdate();
  }, 20000);

  if ("serviceWorker" in navigator) {
    try {
      const registration = await navigator.serviceWorker.register("./sw.js", {
        type: "module",
      });
      registration.addEventListener("updatefound", () => {
        verifyUpdate().catch(() => {});
      });
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        verifyUpdate().catch(() => {});
      });
      if (registration.waiting) {
        // 草稿每次输入都已落盘，激活新版不会影响这一笔。
        registration.waiting.postMessage({ type: "SKIP_WAITING" });
      }
      await verifyUpdate();
    } catch {
      notify("离线启动未就绪，请联网重开一次", true);
      await verifyUpdate().catch(() => {});
    }
  } else {
    await verifyUpdate();
  }
}

start().catch((error) => {
  notify(error.message || "本机数据读取失败", true);
});
