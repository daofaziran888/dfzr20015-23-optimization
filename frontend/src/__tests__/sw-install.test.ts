/**
 * Service Worker 安装/清理的原子性测试：在沙箱里加载 public/desk/sw.js，
 * 用假的 caches 模拟“新版下载到一半断网”。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

type Handler = (event: any) => void

class FakeCache {
  entries = new Map<string, string>()
  constructor(private name: string, private caches: FakeCaches, private failAdd = false) {}
  async addAll(urls: string[]) {
    if (this.failAdd) throw new Error('网络中断')
    for (const url of urls) this.entries.set(url, `${this.name}:${url}`)
  }
  async add(request: any) {
    if (this.failAdd) throw new Error('网络中断')
    const url = typeof request === 'string' ? request : request.url
    this.entries.set(url, `${this.name}:${url}`)
  }
  async put(request: any, response: any) {
    const url = typeof request === 'string' ? request : request.url
    this.entries.set(url, `put:${url}`)
  }
  async match(request: any) {
    const url = typeof request === 'string' ? request : request.url
    return this.entries.get(url) ? new Response(this.entries.get(url)) : undefined
  }
  async keys() {
    return [...this.entries.keys()].map((url) => new Request(url))
  }
}

class FakeCaches {
  stores = new Map<string, FakeCache>()
  failOn = new Set<string>()
  async keys() {
    return [...this.stores.keys()]
  }
  async open(name: string) {
    if (!this.stores.has(name)) {
      this.stores.set(name, new FakeCache(name, this, this.failOn.has(name)))
    }
    return this.stores.get(name) as any
  }
  async delete(name: string) {
    return this.stores.delete(name)
  }
}

function loadWorker(caches: FakeCaches) {
  const source = readFileSync(
    path.resolve(process.cwd(), 'public/desk/sw.js'),
    'utf8',
  )
  const listeners: Record<string, Handler[]> = {}
  const messages: any[] = []
  const self = {
    registration: { scope: 'https://field.example/desk/' },
    addEventListener(type: string, handler: Handler) {
      ;(listeners[type] ||= []).push(handler)
    },
    skipWaiting: async () => {},
    clients: {
      claim: async () => {},
      matchAll: async () => [],
    },
  }
  const navigatorLike = { serviceWorker: { addEventListener() {} } }
  const run = new Function(
    'self',
    'caches',
    'navigator',
    'Response',
    'Request',
    'URL',
    `${source};`,
  )
  run(self, caches, navigatorLike, Response, Request, URL)
  return {
    listeners,
    messages,
    async install() {
      const waiters: Promise<unknown>[] = []
      const event = { waitUntil: (promise: Promise<unknown>) => waiters.push(promise) }
      for (const handler of listeners.install || []) handler(event)
      await Promise.all(waiters)
    },
  }
}

describe('sw.js 安装原子性', () => {
  let caches: FakeCaches
  beforeEach(() => {
    caches = new FakeCaches()
    // 旧版本已经完整可用。
    caches.stores.set('field-notebook:assets:v1', new FakeCache('field-notebook:assets:v1', caches))
    caches.stores.get('field-notebook:assets:v1')!.entries.set(
      'https://field.example/desk/main.js',
      'old-main',
    )
  })

  it('新版下载失败时保留旧版本缓存和旧标签可用资源', async () => {
    caches.failOn.add('field-notebook:staging:1fc098f1')
    const worker = loadWorker(caches)
    await expect(worker.install()).rejects.toThrow()
    // 旧版本缓存没被动过，旧标签还能读取 main.js。
    expect(caches.stores.get('field-notebook:assets:v1')!.entries.get(
      'https://field.example/desk/main.js',
    )).toBe('old-main')
    // 失败下载留下可识别标记，供离线缓存页说明仍待补齐。
    expect(await caches.keys()).toContain('field-notebook:staging:1fc098f1')
    expect((await caches.keys()).some((name) => name.includes('failed'))).toBe(true)
  })

  it('新版下载成功后整套资源一起出现，旧版本保留给正在记录的标签', async () => {
    const worker = loadWorker(caches)
    await worker.install()
    expect(caches.stores.has('field-notebook:assets:1fc098f1')).toBe(true)
    // staging 已被提升并清理。
    expect([...caches.stores.keys()].every((name) => !name.includes('staging'))).toBe(true)
    expect(caches.stores.has('field-notebook:assets:v1')).toBe(true)
    expect(caches.stores.get('field-notebook:assets:1fc098f1')!.entries.get(
      'https://field.example/desk/main.js',
    )).toBeTruthy()
  })
})
