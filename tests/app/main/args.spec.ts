import { describe, expect, it } from 'vitest'
import { ARG_PREFIX, EXIT_CODE_BAD_ARGS, homeArgument, parseArgs } from '../../../src/app/main/args.ts'

const ELECTRON = '/Applications/Electron.app/Contents/MacOS/Electron'
const BOOT = '/Users/x/.dsh/daybook/app/boot'

describe('parseArgs', () => {
  it('解析四个 daybook 参数，跳过可执行文件、引导目录和 Chromium 追加的参数', () => {
    const result = parseArgs([
      ELECTRON, BOOT, '--daybook-home=/Users/x/.dsh/daybook', '--daybook-launch=autostart', '--daybook-open=capture',
      '--daybook-mode=e2e', '--original-process-start-time=13372345',
    ], 'darwin')
    expect(result).toEqual({
      ok: true,
      args: {
        home: '/Users/x/.dsh/daybook',
        homeArg: '--daybook-home=/Users/x/.dsh/daybook',
        launch: 'autostart',
        open: 'capture',
        mode: 'e2e',
        ignored: [],
      },
    })
  })

  it('可选参数缺省时为 null', () => {
    const result = parseArgs([ELECTRON, BOOT, '--daybook-home=/data/daybook'], 'linux')
    expect(result.ok && result.args).toMatchObject({ launch: null, open: null, mode: null })
  })

  it('缺少 --daybook-home 时报告问题（入口以退出码 2 退出）', () => {
    expect(parseArgs([ELECTRON, BOOT, '--daybook-open=main'], 'darwin')).toMatchObject({ ok: false, problem: 'missing-home' })
    expect(parseArgs([ELECTRON, BOOT, '--daybook-home='], 'darwin')).toMatchObject({ ok: false, problem: 'missing-home' })
    expect(EXIT_CODE_BAD_ARGS).toBe(2)
  })

  it('--daybook-home 必须是绝对路径', () => {
    expect(parseArgs(['--daybook-home=relative/dir'], 'darwin')).toMatchObject({ ok: false, problem: 'relative-home' })
    expect(parseArgs(['--daybook-home=C:\\Users\\x\\.dsh\\daybook'], 'win32')).toMatchObject({ ok: true })
    expect(parseArgs(['--daybook-home=Users\\x'], 'win32')).toMatchObject({ ok: false, problem: 'relative-home' })
  })

  it('同一个数据目录参数重复出现不同值时拒绝；相同值可以', () => {
    expect(parseArgs(['--daybook-home=/a', '--daybook-home=/b'], 'linux')).toMatchObject({ ok: false, problem: 'conflicting-home' })
    expect(parseArgs(['--daybook-home=/a', '--daybook-home=/a'], 'linux')).toMatchObject({ ok: true })
  })

  it('不认识的值被忽略并记下参数名（不记值）', () => {
    const result = parseArgs(['--daybook-home=/a', '--daybook-open=everything', '--daybook-mode=prod', '--daybook-launch=x'], 'linux')
    expect(result).toMatchObject({ ok: true, args: { open: null, mode: null, launch: null, ignored: ['open', 'mode', 'launch'] } })
  })

  it('home 规范化，homeArg 保留原文（卡死接管按原文比较）', () => {
    const result = parseArgs(['--daybook-home=/Users/x/.dsh/daybook/'], 'darwin')
    expect(result.ok && result.args.home).toBe('/Users/x/.dsh/daybook')
    expect(result.ok && result.args.homeArg).toBe('--daybook-home=/Users/x/.dsh/daybook/')
  })

  it('路径里的空格、引号原样保留', () => {
    const home = "/Users/a b/it's \"here\"/daybook"
    const result = parseArgs([homeArgument(home)], 'darwin')
    expect(result.ok && result.args.home).toBe(home)
    expect(homeArgument(home)).toBe(`${ARG_PREFIX.home}${home}`)
  })
})
