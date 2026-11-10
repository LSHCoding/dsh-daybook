import { defineConfig, type UserConfig } from 'tsdown'

// tsdown 只做转译与打包，类型检查由 `pnpm typecheck` 负责。
// 打包规则用 tsdown 0.22 的 deps.neverBundle / deps.alwaysBundle（旧的 external / noExternal 已弃用，语义相同）。
// 五个产物：Host、Client、小程序主进程、预加载脚本、小程序界面（照 dsh-promptx）。
// 所有条目都 clean: false，由 build 脚本先删 lib/，避免数组里的条目并行构建时互相清掉产物。

const production = JSON.stringify(process.env.NODE_ENV ?? 'production')

/** Host 半边：Node 库 lib/index.js，dsh 按包名加载。dsh 自己的包从宿主解析，其余内联。 */
const host: UserConfig = {
  name: 'host',
  entry: { index: 'src/index.ts' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  dts: false,
  clean: false,
  fixedExtension: false,
  deps: {
    neverBundle: [/^@deepseek-ai\//],
    alwaysBundle: (id: string) => (id.startsWith('@deepseek-ai/') ? undefined : true),
  },
}

// Client 半边：照搬 kun2-5code/dsh-plugin-template 的做法，产物包成 __ModuleLoader__ 格式，
// React 从 dsh 页面的模块表取，其余（包括 shared 代码）内联。
const CLIENT_EXTERNALS = ['react', 'react/jsx-runtime']
const client: UserConfig = {
  name: 'client',
  entry: { client: 'src/client/index.tsx' },
  outDir: 'lib',
  format: ['cjs'],
  platform: 'browser',
  target: 'es2022',
  dts: false,
  clean: false,
  sourcemap: false,
  deps: {
    neverBundle: CLIENT_EXTERNALS,
    alwaysBundle: (id: string) => (CLIENT_EXTERNALS.includes(id) ? undefined : true),
  },
  define: { 'process.env.NODE_ENV': production },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: 'window.__ModuleLoader__.load({ id: "dsh-daybook", factory: (require) => {',
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

/** 小程序主进程：CJS，electron 由运行时提供，node:* 是内置模块，其余内联。 */
const appMain: UserConfig = {
  name: 'app-main',
  entry: { main: 'src/app/main/index.ts' },
  outDir: 'lib/app',
  format: ['cjs'],
  platform: 'node',
  target: 'es2024',
  dts: false,
  clean: false,
  deps: {
    neverBundle: ['electron'],
    alwaysBundle: (id: string) => (id === 'electron' ? undefined : true),
  },
  outputOptions: { entryFileNames: 'main.cjs' },
}

// 预加载脚本：Electron 44 起沙箱预加载只能 require 'electron'，所以只外部化它。
const appPreload: UserConfig = {
  name: 'app-preload',
  entry: { preload: 'src/app/preload/index.ts' },
  outDir: 'lib/app',
  format: ['cjs'],
  platform: 'node',
  target: 'es2024',
  dts: false,
  clean: false,
  deps: {
    neverBundle: ['electron'],
    alwaysBundle: (id: string) => (id === 'electron' ? undefined : true),
  },
  outputOptions: { entryFileNames: 'preload.cjs' },
}

/**
 * 恢复用的工作线程（design-spec 11.2）：读文件、解析、校验都在 worker_threads 里做，不卡主进程。单独打一个 CJS：
 * 主进程的 main.cjs 不能兼作 worker，工作线程里 require('electron') 会报 MODULE_NOT_FOUND（S14 在 Electron 44.10.2 上核对过）。
 */
const appDataioWorker: UserConfig = {
  name: 'app-dataio-worker',
  entry: { 'dataio-worker': 'src/app/main/domain/dataio/worker.ts' },
  outDir: 'lib/app',
  format: ['cjs'],
  platform: 'node',
  target: 'es2024',
  dts: false,
  clean: false,
  deps: { alwaysBundle: () => true },
  outputOptions: { entryFileNames: 'dataio-worker.cjs' },
}

/** 小程序界面：IIFE，React 全部打包进来。主窗口和快速记录小窗共用一个产物，按 URL 参数选根组件。 */
const appRenderer: UserConfig = {
  name: 'app-renderer',
  entry: { renderer: 'src/app/renderer/index.tsx' },
  outDir: 'lib/app/renderer',
  format: ['iife'],
  platform: 'browser',
  target: 'es2022',
  dts: false,
  clean: false,
  // 界面有意把 React 全部打进 IIFE（design-spec 3.2）：onlyBundle: false 关掉 tsdown「检测到打包了依赖」的提示。
  deps: { alwaysBundle: () => true, onlyBundle: false },
  define: { 'process.env.NODE_ENV': production },
  outputOptions: { entryFileNames: 'renderer.js' },
}

export default defineConfig([host, client, appMain, appPreload, appDataioWorker, appRenderer])
