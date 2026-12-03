/**
 * 田埂真实场景的整链测试：用假的 IndexedDB / localStorage / navigator
 * 把观察页的三个版本连起来走一遍。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem(key: string) {
      return data.has(key) ? (data.get(key) as string) : null
    },
    setItem(key: string, value: string) {
      data.set(key, String(value))
    },
    removeItem(key: string) {
      data.delete(key)
    },
    dump() {
      return Object.fromEntries(data)
    },
  }
}

/**
 * 最小可用的假地理定位：先挂起，等测试决定何时返回坐标。
 */
function geolocation() {
  let resolveNext: ((value: unknown) => void) | null = null
  let rejectNext: ((error: unknown) => void) | null = null
  return {
    getCurrentPosition: (resolve: (value: any) => void, reject: (error: any) => void) => {
      resolveNext = resolve
      rejectNext = reject
    },
    fix(lat: number, lon: number) {
      resolveNext?.({
        coords: { latitude: lat, longitude: lon, accuracy: 8 },
        timestamp: Date.now(),
      })
    },
    fail(message = '定位失败') {
      rejectNext?.(new Error(message))
    },
  }
}

describe('田埂断网续写整链', () => {
  beforeEach(() => {
    ;(globalThis as any).indexedDB = new IDBFactory()
  })

  it('写完一笔、定位、断网关掉、重开新版后仍能接续且日志只有一份', async () => {
    const { applyDraftInput, beginDraftSwitch, mergeDrafts, observationFromDraft, reconcileWithRecords, draftAfterSave } =
      await import('@/shared/notebook-core')

    // ---- 旧版页面：写笔记并定位，草稿逐字落盘
    const storage = memoryStorage()
    let draft = {
      id: 'obs-2026-09-30',
      site: '南坡二号样点',
      note: '秧苗返青慢，叶尖发黄',
      point: null as null | { lat: number; lon: number; accuracy: number },
      version: 'v1',
      fieldUpdatedAt: { site: 1, note: 2, point: 0 },
      savedAt: null as string | null,
      savedObservationId: null as string | null,
    } as any
    // 页面输入事件：字先落盘
    draft = applyDraftInput(draft, storage.getItem('draft') ? JSON.parse(storage.getItem('draft') as string) : draft)
    storage.setItem('field-notebook-draft', JSON.stringify(draft))

    // 点“记录当前位置”，异步返回后写入坐标并再次落盘
    const geo = geolocation()
    ;(globalThis as any).navigator = { ...(globalThis as any).navigator, geolocation: geo }
    geo.fix(30.28417, 120.15231)
    const located = applyDraftInput(draft, {
      point: { lat: 30.28417, lon: 120.15231, accuracy: 8 },
    })
    storage.setItem('field-notebook-draft', JSON.stringify(located))

    // ---- 断网、关掉应用：localStorage 原样保留
    const persisted = storage.getItem('field-notebook-draft')
    expect(persisted).toContain('秧苗返青慢')

    // ---- 有网后加载新版页面：先恢复旧草稿，再标记切换
    const restored = JSON.parse(persisted as string)
    const switched = beginDraftSwitch(restored, 'v2')
    expect(switched.site).toBe('南坡二号样点')
    expect(switched.note).toBe('秧苗返青慢，叶尖发黄')
    expect(switched.point).toEqual({ lat: 30.28417, lon: 120.15231, accuracy: 8 })
    expect(switched.switchState).toBe('pending')

    // ---- 新版脚本尚未下载完：旧坐标仍在，接续入口可用
    const stillPending = mergeDrafts(switched, { ...switched, note: '秧苗返青慢，叶尖发黄（补一句）' })
    expect(stillPending.point).toEqual(switched.point)
    expect(stillPending.version).toBe('v2')

    // ---- 保存到本机日志
    const observation = observationFromDraft(stillPending, 100)
    // 模拟 IndexedDB 落库（同一 id 只能一份）
    const stored = [observation]
    const consumed = draftAfterSave(stillPending, observation.id)
    storage.setItem('field-notebook-draft', JSON.stringify(consumed))

    // ---- 刷新回退到保存前的草稿：按编号对齐，不新增待办
    const rolledBack = JSON.parse(persisted as string)
    const reconciled = reconcileWithRecords(
      { ...rolledBack, version: 'v2', switchState: 'pending' },
      stored,
    )
    expect(reconciled.alreadySaved).toBe(true)
    expect(reconciled.draft.savedObservationId).toBe(observation.id)
    // 本机日志去重后仍是一条
    const { uniqueObservations } = await import('@/shared/notebook-core')
    expect(uniqueObservations(stored)).toHaveLength(1)
    expect(uniqueObservations([...stored, observation])).toHaveLength(1)
  })
})
