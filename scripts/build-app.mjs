// tsdown 之后的第二步：把小程序组装成 Electron 能直接加载的目录 lib/app/，并复制技能文件到 lib/skills/。
// Electron 以「可执行文件 <小程序目录>」启动，读取这里的 package.json 的 main。
// 最后算出 lib/app/ 全部文件的 SHA-256 写进 build.json：Host 用它区分同一版本号的不同构建（design-spec 5.3）。
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const app = join(root, 'lib', 'app')

for (const file of ['main.cjs', 'preload.cjs', 'dataio-worker.cjs', join('renderer', 'renderer.js')]) {
  if (!existsSync(join(app, file))) throw new Error(`缺少构建产物 lib/app/${file}，先运行 tsdown`)
}

// 预加载脚本只能依赖 electron：44 的沙箱预加载还能 require events/timers/url，45 起只剩 electron，
// 在构建阶段挡住，升级 Electron 时不会在运行时才发现（沿用 dsh-promptx）。
const preloadRequires = [...readFileSync(join(app, 'preload.cjs'), 'utf8').matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map(m => m[1])
const unexpected = preloadRequires.filter(name => name !== 'electron')
if (unexpected.length > 0) throw new Error(`lib/app/preload.cjs 只能 require electron，发现：${[...new Set(unexpected)].join(', ')}`)
// 恢复用的工作线程跑在 worker_threads 里，那里没有 electron 模块：只能依赖 Node 内置模块。
const workerRequires = [...readFileSync(join(app, 'dataio-worker.cjs'), 'utf8').matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map(m => m[1])
const workerUnexpected = workerRequires.filter(name => !name.startsWith('node:'))
if (workerUnexpected.length > 0) throw new Error(`lib/app/dataio-worker.cjs 只能 require node: 内置模块，发现：${[...new Set(workerUnexpected)].join(', ')}`)

writeFileSync(join(app, 'package.json'), `${JSON.stringify({
  name: 'daybook-companion',
  productName: 'daybook',
  version: pkg.version,
  private: true,
  main: 'main.cjs',
}, null, 2)}\n`)

const rendererSrc = join(root, 'src', 'app', 'renderer')
cpSync(join(rendererSrc, 'index.html'), join(app, 'renderer', 'index.html'))
// 样式整个 styles/ 目录（含 pages/）原样拷过去，index.html 按 styles/... 引用。
const stylesDir = join(rendererSrc, 'styles')
if (existsSync(stylesDir)) cpSync(stylesDir, join(app, 'renderer', 'styles'), { recursive: true })

const assets = join(root, 'assets')
for (const sub of ['tray', 'icon']) {
  const from = join(assets, sub)
  if (!existsSync(from)) continue
  const out = join(app, 'assets', sub)
  mkdirSync(out, { recursive: true })
  for (const name of readdirSync(from)) {
    if (name.endsWith('.png')) cpSync(join(from, name), join(out, name))
  }
}

// 协作规则的初始版本（V0.1.9）：小程序第一次用到时从 lib/app/rules/ 拷进数据目录，跟着安装副本走。
cpSync(join(root, 'src', 'app', 'rules'), join(app, 'rules'), { recursive: true })

// 技能正文：Host 运行时从 lib/skills/ 读取（design-spec 10.5）。
const skillsSrc = join(root, 'src', 'skills')
if (existsSync(skillsSrc)) cpSync(skillsSrc, join(root, 'lib', 'skills'), { recursive: true })

/** 递归列出目录下的文件（相对路径，正斜杠，排序后稳定）。 */
function listFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...listFiles(full))
    else out.push(relative(app, full).split(sep).join('/'))
  }
  return out.sort()
}
const hash = createHash('sha256')
for (const rel of listFiles(app)) {
  if (rel === 'build.json') continue
  hash.update(rel)
  hash.update('\0')
  hash.update(readFileSync(join(app, rel)))
  hash.update('\0')
}
writeFileSync(join(app, 'build.json'), `${JSON.stringify({ version: pkg.version, hash: hash.digest('hex') }, null, 2)}\n`)
console.log('assembled lib/app')
