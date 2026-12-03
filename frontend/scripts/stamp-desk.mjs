/**
 * 把共享草稿逻辑编译成观察页可直接加载的 JS，并给离线入口打上版本号。
 *
 * - src/shared/notebook-core.ts 是唯一业务规则来源，编译到
 *   public/desk/notebook-core.js；
 * - 版本号由入口文件内容计算，页面、脚本、样式因此始终同一套；
 * - 已打版本号的文件在计算时先归一化，重复执行不会产生新的版本。
 */
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const deskDir = path.join(root, 'public', 'desk')

const VERSION = /__APP_VERSION__|__BUILD_TAG__/
const DESK_ASSETS = [
  'index.html',
  'main.js',
  'client.js',
  'desk.css',
  'manifest.webmanifest',
  'notebook-core.js',
  'sw.js',
]

async function compileCore() {
  const result = await build({
    entryPoints: [path.join(root, 'src/shared/notebook-core.ts')],
    bundle: true,
    format: 'esm',
    target: 'es2020',
    charset: 'utf8',
    write: false,
  })
  const source = result.outputFiles[0].text
  await writeFile(path.join(deskDir, 'notebook-core.js'), source)
  return source
}

async function readAll() {
  const files = {}
  for (const name of DESK_ASSETS) {
    files[name] = await readFile(path.join(deskDir, name), 'utf8')
  }
  return files
}

/** 计算版本时把上一次写入的版本号归一化，保证重复执行结果稳定。 */
function normalized(content) {
  return content
    .replace(/(main\.js\?v=)[^"'&]*/g, '$1__APP_VERSION__')
    .replace(/const VERSION = "[^"]*"/, 'const VERSION = "__APP_VERSION__"')
    .replace(/const BUILD_TAG = "[^"]*"/, 'const BUILD_TAG = "__BUILD_TAG__"')
}

async function main() {
  await compileCore()
  const files = await readAll()
  const hash = createHash('sha256')
  for (const name of DESK_ASSETS) {
    hash.update(name)
    hash.update(normalized(files[name]))
  }
  const digest = hash.digest('hex').slice(0, 8)

  let changed = false
  for (const name of ['index.html', 'sw.js']) {
    const next = files[name]
      .replaceAll('__APP_VERSION__', digest)
      .replaceAll('__BUILD_TAG__', digest)
    if (next !== files[name]) {
      await writeFile(path.join(deskDir, name), next)
      changed = true
    }
  }
  const version = await readFile(path.join(deskDir, 'sw.js'), 'utf8')
  const match = version.match(/const VERSION = "([^"]+)"/)
  console.log(`离线入口版本：${match ? match[1] : digest}${changed ? '' : '（未变化）'}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
