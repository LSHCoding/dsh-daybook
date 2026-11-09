#!/usr/bin/env node
// 在 Docker 的 Linux 容器里跑 pnpm install、typecheck、lint、test、build 和冒烟测试（implementation-plan S16）。
//
// 用法：node scripts/linux-docker.mjs [--skip-smoke] [--platform linux/arm64|linux/amd64] [--rebuild-image]
//
// 做法：
// - 源码按 git 认可的文件集合（已跟踪的文件 + 未跟踪但没被忽略的文件）打成 tar，从 stdin 送进容器。不挂载仓库目录，
//   容器里装依赖、构建都在容器自己的目录里，不会把 Linux 的 node_modules 或 lib/ 写回本机。
// - pnpm 的包存储和冒烟用的 Electron 运行时放在两个具名卷里，第二次运行不用重新下载。
// - 构建和测试在镜像自带的非 root 用户 node 下跑：Electron 以 root 运行需要 --no-sandbox，非 root 才是 CI 的真实情况。
// - 冒烟测试在 xvfb-run 提供的无头显示上跑。

import { spawn, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const IMAGE = 'daybook-linux-ci:1'
const DOCKERFILE = join(ROOT, 'scripts', 'docker', 'linux.Dockerfile')
const STORE_VOLUME = 'daybook-pnpm-store'
const RUNTIME_VOLUME = 'daybook-smoke-runtime'

function parseArgs(argv) {
  const options = { smoke: true, platform: null, rebuild: false }
  for (const arg of argv) {
    if (arg === '--skip-smoke') options.smoke = false
    else if (arg === '--rebuild-image') options.rebuild = true
    else if (arg.startsWith('--platform=')) options.platform = arg.slice('--platform='.length)
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('node scripts/linux-docker.mjs [--skip-smoke] [--platform=linux/arm64|linux/amd64] [--rebuild-image]\n')
      process.exit(0)
    } else {
      process.stderr.write(`unknown argument: ${arg}\n`)
      process.exit(2)
    }
  }
  return options
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.error !== undefined) throw result.error
  return result.status ?? 1
}

function imageExists(platform) {
  const args = ['image', 'inspect', IMAGE]
  const result = spawnSync('docker', args, { stdio: 'ignore' })
  if (result.status !== 0) return false
  if (platform === null) return true
  // 同名镜像可能是另一个架构构建的：核对一下
  const arch = spawnSync('docker', ['image', 'inspect', '--format', '{{.Architecture}}', IMAGE], { encoding: 'utf8' })
  return arch.status === 0 && platform.endsWith(`/${arch.stdout.trim()}`)
}

function buildImage(platform) {
  const args = ['build', '-t', IMAGE, '-f', DOCKERFILE]
  if (platform !== null) args.push('--platform', platform)
  args.push(join(ROOT, 'scripts', 'docker'))
  process.stdout.write(`[linux-docker] building image ${IMAGE}\n`)
  if (run('docker', args) !== 0) throw new Error('docker build failed')
}

/** 列出要送进容器的文件（以 NUL 分隔）。 */
function listFiles() {
  const result = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: ROOT, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error('git ls-files failed')
  return result.stdout
}

function containerScript(smoke) {
  // 在容器里先以 root 把两个卷交给 node 用户，再切到 node 用户执行全部步骤。
  const steps = [
    'set -euo pipefail',
    'cd /home/node/work',
    'pnpm config set store-dir /pnpm-store >/dev/null',
    'echo "[linux-docker] node $(node --version), pnpm $(pnpm --version), $(uname -m)"',
    'pnpm install --frozen-lockfile',
    'pnpm typecheck',
    'pnpm lint',
    'pnpm test',
    'pnpm build',
  ]
  if (smoke) {
    steps.push('export DAYBOOK_SMOKE_RUNTIME_DIR=/smoke-runtime')
    steps.push('xvfb-run -a pnpm exec vitest run --config vitest.smoke.config.ts')
  }
  steps.push('echo "[linux-docker] all steps passed"')
  const inner = steps.join('\n')
  return [
    'set -euo pipefail',
    'mkdir -p /home/node/work',
    'tar -x -C /home/node/work',
    'chown -R node:node /home/node/work /pnpm-store /smoke-runtime',
    `exec runuser -u node -- bash -c ${shellQuote(inner)}`,
  ].join('\n')
}

function shellQuote(text) {
  return `'${text.replaceAll("'", "'\\''")}'`
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.rebuild || !imageExists(options.platform)) buildImage(options.platform)

  const files = listFiles()
  // macOS 的 bsdtar 默认把扩展属性和 AppleDouble 文件也打进去，容器里的 GNU tar 会对每个文件报警告：关掉它们。
  const macArgs = process.platform === 'darwin' ? ['--no-mac-metadata', '--no-xattrs'] : []
  const tar = spawn('tar', ['--null', ...macArgs, '-T', '-', '-cf', '-'], {
    cwd: ROOT, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  tar.stdin.end(files)

  const args = ['run', '--rm', '-i', '-v', `${STORE_VOLUME}:/pnpm-store`, '-v', `${RUNTIME_VOLUME}:/smoke-runtime`]
  if (options.platform !== null) args.push('--platform', options.platform)
  args.push(IMAGE, 'bash', '-c', containerScript(options.smoke))
  const docker = spawn('docker', args, { stdio: ['pipe', 'inherit', 'inherit'] })
  tar.stdout.pipe(docker.stdin)

  const [tarCode, dockerCode] = await Promise.all([
    new Promise(resolve => tar.on('close', resolve)),
    new Promise(resolve => docker.on('close', resolve)),
  ])
  if (tarCode !== 0) {
    process.stderr.write(`[linux-docker] tar exited with ${tarCode}\n`)
    process.exit(1)
  }
  process.exit(dockerCode ?? 1)
}

main().catch((error) => {
  process.stderr.write(`[linux-docker] ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
