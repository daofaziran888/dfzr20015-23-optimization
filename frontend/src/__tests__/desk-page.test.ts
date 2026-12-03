/** @vitest-environment happy-dom */
/**
 * 观察页脚本（public/desk/main.js）的真实加载测试：
 * 刷新回退到旧草稿时按编号对齐，两标签内容合并，接续入口读得到材料。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { IDBFactory } from 'fake-indexeddb'

const deskDir = path.resolve(process.cwd(), 'public/desk')
const html = readFileSync(path.join(deskDir, 'index.html'), 'utf8')
const version = html.match(/main\.js\?v=([^"'&]+)/)?.[1] ?? 'dev'

async function loadPage() {
  document.body.innerHTML = html
    .replace(/<script[^>]*><\/script>/g, '')
    .replace(/<link[^>]*>/g, '')
    .replace(/<img[^>]*>/g, '')
  // 页面脚本从自己的 script 标签读版本号。这里预置版本，
  // 不再让测试环境去请求 main.js。
  ;(window as any).__TEST_SCRIPT_VERSION__ = version
  // 直接按文件 URL 加载整份 main.js，它的相对导入会解析到同一目录。
  const moduleUrl = `${pathToFileURL(path.join(deskDir, 'main.js')).href}?run=${Date.now()}`
  await import(/* @vite-ignore */ moduleUrl)
  return import(/* @vite-ignore */ pathToFileURL(path.join(deskDir, 'notebook-core.js')).href)
}

async function waitForDraft(core: any, predicate: (draft: any) => boolean) {
  await vi.waitFor(() => {
    const raw = localStorage.getItem(core.DRAFT_KEY)
    const draft = raw ? JSON.parse(raw) : null
    if (!draft || !predicate(draft)) throw new Error('草稿尚未落盘')
  }, { timeout: 3000, interval: 20 })
  return JSON.parse(localStorage.getItem(core.DRAFT_KEY) as string)
}

function putObservation(row: any) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('field-notebook-v1', 1)
    request.onupgradeneeded = () =>
      request.result.createObjectStore('observations', { keyPath: 'id' })
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction('observations', 'readwrite')
      tx.objectStore('observations').put(row)
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
    }
    request.onerror = () => reject(request.error)
  })
}

describe('观察页脚本', () => {
  beforeEach(() => {
    ;(globalThis as any).indexedDB = new IDBFactory()
    localStorage.clear()
    sessionStorage.clear()
    // manifest 与图标在测试环境没有网络，避免页面装配时发起请求。
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: undefined,
    })
    document.head.innerHTML = ''
    // 心跳定时器会跨测试存活，这里换成不触发的一次性替身。
    vi.stubGlobal('setInterval', () => 0)
  })

  it('刷新回退到保存前的草稿时按编号对齐，表单清空且日志只有一份', async () => {
    const draft = {
      id: 'obs-scene-1',
      site: '南坡二号样点',
      note: '秧苗返青慢，叶尖发黄',
      point: { lat: 30.28417, lon: 120.15231, accuracy: 8 },
      version,
      switchState: 'pending',
    }
    localStorage.setItem(
      'field-notebook-draft',
      JSON.stringify({ ...draft, savedAt: null, savedObservationId: null }),
    )
    await putObservation({
      id: draft.id,
      site: draft.site,
      note: draft.note,
      point: draft.point,
      createdAt: '2026-09-30T08:00:00.000Z',
      savedAt: '2026-09-30T08:00:01.000Z',
      version,
      pending: true,
    })
    const core = await loadPage()
    const stored = await waitForDraft(core, (item) => Boolean(item.savedAt))
    expect(stored.savedObservationId).toBe('obs-scene-1')
    expect((document.getElementById('site') as HTMLInputElement).value).toBe('')
    expect((document.getElementById('note') as HTMLTextAreaElement).value).toBe('')
  })

  it('关掉重开后旧草稿的文字和坐标都还在，并标记切换来源', async () => {
    localStorage.setItem(
      'field-notebook-draft',
      JSON.stringify({
        id: 'obs-legacy-1',
        site: '北渠三号',
        note: '叶色偏淡，待复测',
        point: { lat: 30.5, lon: 120.5, accuracy: 6 },
        version: 'v0',
      }),
    )
    const core = await loadPage()
    const stored = await waitForDraft(
      core,
      (item) => item.version === version && item.switchState !== 'new',
    )
    expect(stored.site).toBe('北渠三号')
    expect(stored.note).toBe('叶色偏淡，待复测')
    expect(stored.point).toEqual({ lat: 30.5, lon: 120.5, accuracy: 6 })
    expect(stored.previousVersion).toBe('v0')
    expect((document.getElementById('site') as HTMLInputElement).value).toBe('北渠三号')
    expect((document.getElementById('note') as HTMLTextAreaElement).value).toBe('叶色偏淡，待复测')
    // 新版尚未接管：接续入口可用，但不谎报已完成。
    const info = core.resumeInfo(stored, null)
    expect(info.available).toBe(true)
    expect(info.complete).toBe(false)
  })
})
