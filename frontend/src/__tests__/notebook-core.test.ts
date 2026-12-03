/**
 * 观察草稿与离线入口切换的可靠性测试。
 *
 * 覆盖田埂场景：旧标签写着字、刚定位，新版脚本没下完，刷新后重开；
 * 以及保存过的观察不因刷新回退而重复出现在待办。
 */
import { describe, expect, it } from 'vitest'
import {
  ASSET_CACHE_PREFIX,
  FAILED_CACHE_PREFIX,
  STAGING_CACHE_PREFIX,
  applyDraftInput,
  beginDraftSwitch,
  cleanupFailedDownloads,
  cleanupPlan,
  completeDraftSwitch,
  draftAfterSave,
  emptyDraft,
  hasDraftContent,
  mergeDrafts,
  normalizeDraft,
  observationFromDraft,
  readCleanupAudits,
  readClients,
  reconcileWithRecords,
  registerClient,
  resumeInfo,
  summarizeUpdate,
  uniqueObservations,
  upsertObservation,
  assetCacheName,
  type Draft,
  type KeyValueStore,
  type Observation,
} from '@/shared/notebook-core'

class MemoryStore implements KeyValueStore {
  private data = new Map<string, string>()
  getItem(key: string) {
    return this.data.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.data.set(key, value)
  }
}

function memoryCache(names: string[]) {
  const removed: string[] = []
  const failing = new Set<string>()
  return {
    removed,
    failOn(name: string) {
      failing.add(name)
    },
    async keys() {
      return [...names]
    },
    async delete(name: string) {
      if (failing.has(name)) throw new Error('缓存被占用')
      removed.push(name)
      return true
    },
  }
}

function draftWith(overrides: Partial<Draft> = {}): Draft {
  return {
    ...emptyDraft(1, 'draft-1'),
    site: '南坡二号样点',
    note: '秧苗返青偏慢，叶尖发黄',
    ...overrides,
  }
}

const point = { lat: 30.28417, lon: 120.15231, accuracy: 8 }

describe('旧草稿在新版本入口下继续可用', () => {
  it('切换版本只改标记，不改已写的字和采集的坐标', () => {
    const draft = draftWith({
      point,
      version: 'v1',
      fieldUpdatedAt: { site: 10, note: 11, point: 12 },
    })
    const switched = beginDraftSwitch(draft, 'v2', 100)
    expect(switched.site).toBe(draft.site)
    expect(switched.note).toBe(draft.note)
    expect(switched.point).toEqual(point)
    expect(switched.id).toBe('draft-1')
    expect(switched.previousVersion).toBe('v1')
    expect(switched.version).toBe('v2')
    expect(switched.switchState).toBe('pending')
  })

  it('新版脚本尚未下载完时，切换保持未完成，但接续入口可继续写入', () => {
    const switched = beginDraftSwitch(draftWith({ point, version: 'v1' }), 'v2', 100)
    const info = resumeInfo(switched, 'v1')
    expect(info.available).toBe(true)
    expect(info.complete).toBe(false)
    expect(info.pending).toBe(true)
    expect(info.fromVersion).toBe('v1')
    expect(info.site).toContain('南坡')
    expect(info.point).toEqual(point)
  })

  it('只有新版 Service Worker 完整接管后才记为完成', () => {
    const switched = beginDraftSwitch(draftWith({ point }), 'v2', 100)
    const notYet = completeDraftSwitch(switched, 'v1', 200)
    expect(notYet.complete).toBe(false)
    expect(notYet.draft.switchState).toBe('pending')

    const done = completeDraftSwitch(switched, 'v2', 300)
    expect(done.complete).toBe(true)
    expect(done.draft.switchState).toBe('complete')
    expect(done.draft.switchCompletedAt).toBe(300)
    expect(done.resumeReady).toBe(true)
    expect(resumeInfo(done.draft, 'v2').complete).toBe(true)
  })

  it('旧版扁平草稿（只有 id/site/note/point）能原样恢复', () => {
    const legacy = normalizeDraft(
      { id: 'legacy-1', site: '北渠', note: '育秧盘温度偏高', point },
      999,
    )
    expect(legacy.id).toBe('legacy-1')
    expect(legacy.site).toBe('北渠')
    expect(legacy.note).toContain('温度')
    expect(legacy.point).toEqual(point)
    expect(legacy.version).toBeNull()
  })

  it('损坏的草稿不抛错，也不会带走已有内容', () => {
    expect(normalizeDraft(null)).toMatchObject({ site: '', note: '', point: null })
    expect(normalizeDraft('broken')).toMatchObject({ site: '' })
  })
})

describe('两个标签同时打开不同版本', () => {
  it('旧标签刚定位的坐标不会被新标签较旧的文字输入覆盖', () => {
    const oldTab = draftWith({ point: null, fieldUpdatedAt: { site: 0, note: 500, point: 0 } })
    const located = applyDraftInput(oldTab, { point }, 1000)
    const newTab = draftWith({ note: '' })
    // 新标签恢复后写下的文字晚于定位，但当时还没有坐标。
    const later = applyDraftInput(newTab, { note: '新标签补了一句叶色' }, 1200)
    const merged = mergeDrafts(located, later)
    expect(merged.point).toEqual(point)
    expect(merged.note).toBe('新标签补了一句叶色')
  })

  it('反过来：定位早于文字时，文字也不丢', () => {
    const before = draftWith({ note: '', fieldUpdatedAt: { site: 0, note: 0, point: 0 } })
    const located = applyDraftInput(before, { point }, 500)
    const typed = applyDraftInput(draftWith(), { note: '叶子发黄' }, 900)
    const merged = mergeDrafts(located, typed)
    expect(merged.point).toEqual(point)
    expect(merged.note).toBe('叶子发黄')
  })

  it('不同编号的草稿不互相覆盖，内容更完整的一份留下', () => {
    const written = draftWith({ id: 'a' })
    const blank = emptyDraft(5, 'b')
    expect(mergeDrafts(written, blank).id).toBe('a')
    expect(mergeDrafts(blank, written).id).toBe('a')
  })
})

describe('保存过的观察不因刷新回退重复进入待办', () => {
  const saved: Observation = {
    ...observationFromDraft(draftWith({ point, version: 'v1' }), 2000),
    savedAt: new Date(2000).toISOString(),
  }

  it('刷新时按草稿编号识别已保存，草稿标记为已消费', () => {
    const rollback = draftWith({
      id: saved.id,
      point,
      version: 'v1',
      savedAt: null,
    })
    const result = reconcileWithRecords(rollback, [saved])
    expect(result.alreadySaved).toBe(true)
    expect(result.draft.savedAt).not.toBeNull()
    expect(resumeInfo(result.draft, 'v1').available).toBe(false)
  })

  it('保存过一次的记录再次写入不会新增第二条', () => {
    const first = upsertObservation([], saved)
    const again = upsertObservation(first.records, {
      ...saved,
      savedAt: new Date(3000).toISOString(),
    })
    expect(again.added).toBe(false)
    expect(again.duplicate).toBe(true)
    expect(again.records).toHaveLength(1)
    expect(again.records[0].createdAt).toBe(saved.createdAt)
  })

  it('旧版本留下的重复记录只显示、导出和统计一份', () => {
    const duplicate = { ...saved, savedAt: new Date(2500).toISOString() }
    const rows = uniqueObservations([saved, duplicate])
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(saved.id)
  })

  it('保存后重新动笔仍能生成新的一笔', () => {
    const consumed = draftAfterSave(draftWith({ point }), 'obs-1', 1000)
    const next = applyDraftInput(
      { ...consumed, site: '东埂一号', note: '新看到螟虫危害' },
      { site: '东埂一号', note: '新看到螟虫危害' },
      1100,
    )
    expect(next.savedAt).toBeNull()
    expect(next.savedObservationId).toBeNull()
    expect(next.id).not.toBe('obs-1')
    expect(observationFromDraft(next, 1200).note).toBe('新看到螟虫危害')
  })

  it('保存后另一个标签补的新内容不会被已保存标记锁住', () => {
    const consumed = draftAfterSave(draftWith({ point }), 'obs-1', 1000)
    const fresh = applyDraftInput(
      emptyDraft(1000),
      { site: '东埂一号', note: '新看到螟虫危害' },
      1100,
    )
    const merged = mergeDrafts(consumed, fresh)
    expect(merged.savedAt).toBeNull()
    expect(merged.note).toBe('新看到螟虫危害')
    expect(merged.id).toBe(fresh.id)
  })

  it('空白表单的事件不会清掉刚保存的标记', () => {
    const consumed = draftAfterSave(draftWith({ point }), 'obs-1', 1000)
    expect(consumed.savedAt).not.toBeNull()
    expect(resumeInfo(consumed, 'v1').available).toBe(false)
    // 页面在 pagehide 时对空表单不会再调用 applyDraftInput。
    expect(hasDraftContent(consumed)).toBe(false)
  })

  it('已经保存的草稿不会再生成观察', () => {
    expect(() =>
      observationFromDraft({ ...draftWith(), savedAt: '2026-09-20T00:00:00.000Z' }),
    ).toThrow(/已经保存/)
  })
})

describe('离线缓存页单独核验更新是否仍待补齐', () => {
  it('下载中或等待接管都算待补齐', () => {
    const pending = summarizeUpdate({
      pageVersion: 'v2',
      activeVersion: 'v1',
      waiting: true,
      cacheNames: [assetCacheName('v1')],
    })
    expect(pending.state).toBe('pending')
    expect(pending.reason).toBe('in-progress')
  })

  it('页面版本与已接管版本不一致算待补齐', () => {
    const pending = summarizeUpdate({
      pageVersion: 'v2',
      activeVersion: 'v1',
      cacheNames: [assetCacheName('v1')],
    })
    expect(pending.reason).toBe('version-mismatch')
  })

  it('已接管但本版本缓存缺失也算待补齐', () => {
    const pending = summarizeUpdate({
      pageVersion: 'v2',
      activeVersion: 'v2',
      cacheNames: [assetCacheName('v1')],
    })
    expect(pending.reason).toBe('cache-missing')
  })

  it('页面、脚本、样式与缓存都成对才算完成', () => {
    const done = summarizeUpdate({
      pageVersion: 'v2',
      activeVersion: 'v2',
      cacheNames: [assetCacheName('v1'), assetCacheName('v2')],
    })
    expect(done.state).toBe('complete')
  })
})

describe('清理曾失败的下载', () => {
  it('只删除未完成/失败下载，旧标签正在用的完整版本保留', () => {
    const names = [
      `${STAGING_CACHE_PREFIX}v2`,
      `${FAILED_CACHE_PREFIX}v2`,
      `${ASSET_CACHE_PREFIX}v1`,
      `${ASSET_CACHE_PREFIX}v2`,
    ]
    const plan = cleanupPlan(names, {
      activeVersion: 'v2',
      clientVersions: ['v1'],
    })
    expect(plan.remove).toEqual([
      `${STAGING_CACHE_PREFIX}v2`,
      `${FAILED_CACHE_PREFIX}v2`,
    ])
    expect(plan.keep).toEqual([
      `${ASSET_CACHE_PREFIX}v1`,
      `${ASSET_CACHE_PREFIX}v2`,
    ])
    expect(plan.keptForClients).toEqual([`${ASSET_CACHE_PREFIX}v1`])
  })

  it('清理结果写入可回查的记录，失败项如实保留', async () => {
    const storage = new MemoryStore()
    const cache = memoryCache([
      `${STAGING_CACHE_PREFIX}v2`,
      `${ASSET_CACHE_PREFIX}v1`,
      `${ASSET_CACHE_PREFIX}v2`,
    ])
    registerClient(storage, 'old-tab', 'v1', 'pending', 100)
    cache.failOn(`${STAGING_CACHE_PREFIX}v2`)
    const audit = await cleanupFailedDownloads({
      cacheStore: cache,
      storage,
      requestedBy: 'desk:v2',
      activeVersion: 'v2',
      now: new Date(200),
    })
    expect(audit.removed).toEqual([])
    expect(audit.failed[0]).toContain(`${STAGING_CACHE_PREFIX}v2`)
    expect(audit.kept.map((item) => item.name)).toContain(
      `${ASSET_CACHE_PREFIX}v1`,
    )
    expect(audit.keptForClients).toContain(`${ASSET_CACHE_PREFIX}v1`)
    const audits = readCleanupAudits(storage)
    expect(audits).toHaveLength(1)
    expect(audits[0].failed[0]).toContain('缓存被占用')
    // 旧标签仍可从完整版本继续读取。
    expect(cache.removed).toEqual([])
  })

  it('清理成功的下载被删除，完整版本一个不少', async () => {
    const storage = new MemoryStore()
    const cache = memoryCache([
      `${STAGING_CACHE_PREFIX}v2`,
      `${FAILED_CACHE_PREFIX}v1`,
      `${ASSET_CACHE_PREFIX}v1`,
      `${ASSET_CACHE_PREFIX}v2`,
    ])
    const audit = await cleanupFailedDownloads({
      cacheStore: cache,
      storage,
      requestedBy: 'desk:v2',
      activeVersion: 'v2',
    })
    expect(audit.removed.sort()).toEqual(
      [`${FAILED_CACHE_PREFIX}v1`, `${STAGING_CACHE_PREFIX}v2`].sort(),
    )
    expect(cache.removed.sort()).toEqual(audit.removed.sort())
    expect(audit.kept.map((item) => item.name).sort()).toEqual(
      [`${ASSET_CACHE_PREFIX}v1`, `${ASSET_CACHE_PREFIX}v2`].sort(),
    )
    expect(readCleanupAudits(storage)[0].removed).toHaveLength(2)
  })

  it('心跳能区分仍在记录的标签，过期后不再占用保留判断', () => {
    const storage = new MemoryStore()
    registerClient(storage, 'tab-a', 'v1', 'pending', 100)
    expect(readClients(storage, 200)['tab-a']?.version).toBe('v1')
    expect(readClients(storage, 200, 60)).toEqual({})
  })
})
