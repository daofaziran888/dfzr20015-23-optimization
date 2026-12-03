<template>
  <section class="page" data-module="offline_cache">
    <header class="page-head">
      <div>
        <h2>离线缓存</h2>
        <p class="page-desc">
          核对本机离线入口的更新是否已整套接管，并可回查曾失败下载的清理结果。
        </p>
      </div>
      <div class="page-actions">
        <button
          class="btn primary"
          data-testid="recheck-update"
          type="button"
          :disabled="checking"
          @click="recheck"
        >
          {{ checking ? '核验中…' : '重新核验本次更新' }}
        </button>
        <button
          class="btn"
          data-testid="cleanup-failed"
          type="button"
          :disabled="cleaning"
          @click="cleanup"
        >
          {{ cleaning ? '清理中…' : '清理曾失败的下载' }}
        </button>
      </div>
    </header>

    <p v-if="errorMessage" class="error-text" data-testid="error">{{ errorMessage }}</p>

    <article class="stat-card update-card" data-testid="update-state" :data-state="summary ? summary.state : 'unknown'">
      <span class="stat-label">本次更新</span>
      <strong class="stat-value">{{ summary ? (summary.state === 'complete' ? '已完成' : '仍待补齐') : '尚未核验' }}</strong>
      <p v-if="summary" class="update-message">{{ summary.message }}</p>
      <p v-if="update" class="update-meta">
        本页 v{{ update.pageVersion }} · 已接管 {{ update.activeVersion ? `v${update.activeVersion}` : '尚未确认' }}
        <span v-if="update.waitingVersion"> · 等待接管 v{{ update.waitingVersion }}</span>
        <span v-if="update.checkedAt"> · {{ formatTime(update.checkedAt) }} 核验</span>
      </p>
    </article>

    <article class="stat-card" data-testid="open-clients">
      <span class="stat-label">仍在记录的观察页</span>
      <strong class="stat-value">{{ clients.length }}</strong>
      <p v-if="!clients.length" class="update-message">当前没有正在记录、且保持心跳的观察页。</p>
      <ul v-else class="client-list">
        <li v-for="client in clients" :key="client.tabId">
          v{{ client.version }} · {{ client.switchState === 'complete' ? '已接管' : '切换中' }} · 最后心跳 {{ formatTime(client.seenAt) }}
        </li>
      </ul>
    </article>

    <article class="stat-card" data-testid="draft-state">
      <span class="stat-label">观察草稿接续</span>
      <strong class="stat-value">{{ draftLabel }}</strong>
      <p v-if="draft" class="update-message">
        {{ draft.available ? `还有一笔未保存的草稿（${draft.version ? `v${draft.version}` : '来源未知'}），可回观察页继续写入。` : '没有待接续的观察草稿。' }}
      </p>
    </article>

    <div class="controls">
      <h3>清理记录</h3>
      <small>只清理未完成/失败的下载，完整版本缓存与旧标签入口都保留。</small>
    </div>
    <table class="data-table" data-testid="cleanup-audits">
      <thead>
        <tr>
          <th>时间</th>
          <th>清理数</th>
          <th>完整版本保留</th>
          <th>失败项</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="audit in audits" :key="audit.id">
          <td>{{ formatTime(audit.at) }}</td>
          <td>{{ audit.removed.length }}</td>
          <td>{{ audit.kept.length }} 套</td>
          <td>{{ audit.failed.length ? audit.failed.join('；') : '—' }}</td>
        </tr>
        <tr v-if="!audits.length">
          <td colspan="4" class="empty-state">尚无清理记录。</td>
        </tr>
      </tbody>
    </table>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

import {
  CLIENT_TTL_MS,
  UPDATE_REQUEST_KEY,
  cleanupFailedDownloads,
  readCleanupAudits,
  readUpdateState,
  summarizeUpdate,
  type CleanupAudit,
} from '@/shared/notebook-core'

type ClientView = {
  tabId: string
  version: string
  switchState: string
  seenAt: number
}

const update = ref<ReturnType<typeof readUpdateState>>(null)
const audits = ref<CleanupAudit[]>([])
const checking = ref(false)
const cleaning = ref(false)
const errorMessage = ref('')

const summary = computed(() => {
  const state = update.value
  if (!state) return null
  return summarizeUpdate({
    pageVersion: state.pageVersion,
    activeVersion: state.activeVersion,
    installing: state.installing,
    waiting: state.waiting || Boolean(state.waitingVersion),
    cacheNames: state.caches,
  })
})

const clients = computed<ClientView[]>(() => {
  const state = update.value
  const raw = state && state.clients
  if (!raw || typeof raw !== 'object') return []
  const now = Date.now()
  return Object.entries(raw as Record<string, unknown>)
    .filter((entry): entry is [string, Record<string, unknown>] => {
      const record = entry[1]
      if (!record || typeof record !== 'object') return false
      const seenAt = Number((record as Record<string, unknown>).seenAt) || 0
      return now - seenAt <= CLIENT_TTL_MS
    })
    .map(([tabId, record]) => ({
      tabId,
      version: String(record.version ?? ''),
      switchState: String(record.switchState ?? 'pending'),
      seenAt: Number(record.seenAt) || 0,
    }))
    .sort((a, b) => b.seenAt - a.seenAt)
})

const draft = computed(() => {
  const state = update.value
  const draftState = state && (state.draft as Record<string, unknown> | undefined)
  return draftState ?? null
})

const draftLabel = computed(() => {
  if (!draft.value) return '尚未核验'
  if (draft.value.available) {
    return draft.value.complete ? '可继续写入' : '等待新版补齐后接续'
  }
  return '无待接续草稿'
})

function formatTime(value: string | number | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
}

function refreshLocalState() {
  update.value = readUpdateState(window.localStorage)
  audits.value = readCleanupAudits(window.localStorage)
}

/**
 * 单独核验：先看本地缓存的真实状态（caches.keys 在当前设备即可读），
 * 再结合观察页写下的接管版本判断这次更新是否仍待补齐。
 * 不会因为观察页没开着就误报“已完成”。
 */
async function recheck() {
  checking.value = true
  errorMessage.value = ''
  try {
    refreshLocalState()
    const state = update.value
    // 缓存清单以当前设备实际存在的为准，避免页面写下的状态过期。
    const names = typeof caches === 'undefined' ? [] : await caches.keys()
    if (state) update.value = { ...state, caches: names }
    // 请求观察页重新核验接管版本；观察页会把结果写回同一状态键。
    window.localStorage.setItem(
      UPDATE_REQUEST_KEY,
      String(Date.now()),
    )
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '核验失败'
  } finally {
    checking.value = false
  }
}

async function cleanup() {
  cleaning.value = true
  errorMessage.value = ''
  try {
    if (typeof caches === 'undefined') throw new Error('此设备不支持缓存清理')
    const audit = await cleanupFailedDownloads({
      cacheStore: caches,
      storage: window.localStorage,
      requestedBy: `workbench:${update.value ? update.value.pageVersion : 'unknown'}`,
      activeVersion: update.value ? update.value.activeVersion : null,
    })
    refreshLocalState()
    if (audit.failed.length) {
      errorMessage.value = `部分失败下载未能清理：${audit.failed.join('；')}`
    }
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '清理失败'
  } finally {
    cleaning.value = false
  }
}

onMounted(refreshLocalState)
</script>
