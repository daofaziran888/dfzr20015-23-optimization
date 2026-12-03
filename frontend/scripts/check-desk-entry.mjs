/**
 * 并行入口的版本一致性检查。
 *
 * 观察页（public/desk）先由 scripts/stamp-desk.mjs 写版本号，
 * 这里再核对：sw.js、index.html 和 main.js?v= 是否指向同一个版本，
 * 以及 Service Worker 的缓存清单是否覆盖页面引用的全部脚本和样式。
 * 任何一项不一致，说明“页面、脚本和样式”可能被拆成两套入口，构建失败。
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const deskDir = path.join(root, 'public', 'desk')
const failures = []

async function read(name) {
  return readFile(path.join(deskDir, name), 'utf8')
}

function fail(message) {
  failures.push(message)
}

function referencedAssets(html) {
  const assets = []
  const patterns = [
    /<script[^>]+src="([^"]+)"/g,
    /<link[^>]+href="([^"]+)"/g,
  ]
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(html))) {
      const src = match[1]
      if (!src.startsWith('./')) continue
      assets.push(src.split('?')[0])
    }
  }
  return [...new Set(assets)]
}

const [html, worker, main] = await Promise.all([
  read('index.html'),
  read('sw.js'),
  read('main.js'),
])

const versionMatch = worker.match(/const VERSION = "([^"]+)"/)
const tagMatch = worker.match(/const BUILD_TAG = "([^"]+)"/)
if (!versionMatch || versionMatch[1].includes('__')) {
  fail('sw.js 没有写入构建版本号，请先运行 npm run build（scripts/stamp-desk.mjs）')
}
if (!tagMatch || tagMatch[1].includes('__')) {
  fail('sw.js 没有写入构建标记，请先运行 npm run build')
}
if (versionMatch && tagMatch && versionMatch[1] !== tagMatch[1]) {
  fail('sw.js 的 VERSION 与 BUILD_TAG 不一致')
}

const version = versionMatch ? versionMatch[1] : null
const scriptMatch = html.match(/main\.js\?v=([^"'&]+)/)
if (!scriptMatch) {
  fail('index.html 的 main.js 没有带版本号，页面与脚本无法成对打开')
} else if (scriptMatch[1].includes('__')) {
  fail('index.html 的版本号占位符未替换')
} else if (version && scriptMatch[1] !== version) {
  fail(`index.html 版本 v${scriptMatch[1]} 与 sw.js 版本 v${version} 不一致`)
}

const manifestMatch = html.match(/manifest\.webmanifest/)
if (!manifestMatch) fail('index.html 缺少 manifest 引用')

// main.js 注册的 Service Worker 必须是本目录的这一份。
if (!/register\(\s*["']\.\/sw\.js["']/.test(main)) {
  fail('main.js 没有注册 ./sw.js')
}

// sw.js 的预缓存清单必须覆盖页面与 main.js 依赖的全部本地资源。
const cached = [...worker.matchAll(/"(\.\/[^"]+)"/g)].map((item) => item[1])
const required = [
  ...referencedAssets(html),
  './client.js',
  './notebook-core.js',
]
for (const asset of required) {
  if (!cached.includes(asset)) fail(`sw.js 预缓存清单缺少 ${asset}`)
}

// 观察页不能引用工作台的打包产物，避免两套入口混用同一份脚本。
for (const asset of referencedAssets(html)) {
  if (asset.startsWith('/src/') || asset.includes('/assets/')) {
    fail(`index.html 引用了构建产物 ${asset}，请使用 public/desk 下的成对入口`)
  }
}

if (failures.length) {
  console.error('离线入口一致性检查未通过：')
  for (const message of failures) console.error(` - ${message}`)
  process.exit(1)
}
console.log(`离线入口一致性检查通过（v${version}）`)
