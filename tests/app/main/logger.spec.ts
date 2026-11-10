// 改编自 dsh-promptx 的 tests/app/main/logger.spec.ts（同一维护者，MIT）。
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  errorCode, FileLogger, formatLogLine, formatLogValue, LOG_FILE_NAME, LOG_KEEP_FILES, LOG_MAX_BYTES, parseFailureFields,
} from '../../../src/app/main/logger.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import { RpcError } from '../../../src/shared/rpc.ts'
import { trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('logs')

/** 哨兵字符串：任何一处日志里出现它，就说明内容漏进了日志（N-02、N-03，design-spec 14）。 */
const SENTINEL = 'DAYBOOK_SENTINEL_记录正文 secret'
const TIME = new Date('2026-11-09T01:02:03.004Z')

describe('formatLogValue', () => {
  it('数字、布尔、null 和像标识符的短字符串原样写', () => {
    expect(formatLogValue(12.345)).toBe('12.35')
    expect(formatLogValue(Number.NaN)).toBe('NaN')
    expect(formatLogValue(true)).toBe('true')
    expect(formatLogValue(null)).toBe('null')
    expect(formatLogValue(undefined)).toBe('undefined')
    expect(formatLogValue('daybook/channel/unauthenticated')).toBe('daybook/channel/unauthenticated')
    expect(formatLogValue('tool.materials')).toBe('tool.materials')
    expect(formatLogValue('Control+Alt+N')).toBe('Control+Alt+N')
    expect(formatLogValue('44.10.2')).toBe('44.10.2')
    expect(formatLogValue('')).toBe('""')
  })

  it('可能是内容的一律遮掉', () => {
    expect(formatLogValue(SENTINEL)).toBe('[redacted]')
    expect(formatLogValue('two words')).toBe('[redacted]')
    expect(formatLogValue('中文')).toBe('[redacted]')
    expect(formatLogValue('a'.repeat(81))).toBe('[redacted]')
    expect(formatLogValue('line\nbreak')).toBe('[redacted]')
    expect(formatLogValue({ text: SENTINEL })).toBe('[object]')
    expect(formatLogValue([SENTINEL])).toBe('[object]')
  })

  it('异常只写错误码，从不写 message', () => {
    expect(formatLogValue(new Error(SENTINEL))).toBe('Error')
  })
})

describe('errorCode', () => {
  it('DaybookError 与 RpcError 取业务错误码', () => {
    expect(errorCode(new DaybookError('daybook/db/write-failed', SENTINEL))).toBe('daybook/db/write-failed')
    expect(errorCode(new RpcError(-32010, { code: 'daybook/not-found', detail: SENTINEL }))).toBe('daybook/not-found')
    expect(errorCode(new RpcError(-32010, { code: SENTINEL }))).toBe('RpcError')
  })

  it('系统错误取类名和 errno', () => {
    const error = Object.assign(new Error(`EACCES: permission denied, open '/x/${SENTINEL}'`), { code: 'EACCES' })
    expect(errorCode(error)).toBe('Error:EACCES')
    expect(errorCode(new SyntaxError(`Unexpected token in JSON at "${SENTINEL}"`))).toBe('SyntaxError')
    expect(errorCode(SENTINEL)).toBe('non-error')
  })
})

describe('parseFailureFields', () => {
  it('解析用户内容失败时只记类别和偏移量', () => {
    let caught: unknown
    try {
      JSON.parse(`{"body": "${SENTINEL}",}`)
    } catch (error) {
      caught = error
    }
    const fields = parseFailureFields('draft', caught)
    expect(fields.category).toBe('draft')
    expect(typeof fields.offset === 'number' || fields.offset === null).toBe(true)
    expect(JSON.stringify(fields)).not.toContain('SENTINEL')
    expect(parseFailureFields('prefs', new SyntaxError('Unexpected token } in JSON at position 42'))).toEqual({ category: 'prefs', offset: 42 })
    expect(parseFailureFields('prefs', 'not an error')).toEqual({ category: 'prefs', offset: null })
  })
})

describe('formatLogLine', () => {
  it('一行：时间、进程号、级别、事件，然后是 key=value', () => {
    expect(formatLogLine(TIME, 4242, 'INFO', 'rpc.slow', { method: 'tool.search', ms: 1234.5 })).toBe(
      '2026-11-09T01:02:03.004Z 4242 INFO rpc.slow method=tool.search ms=1234.5\n',
    )
  })

  it('键名不合规的字段丢掉，事件名不合规时遮掉', () => {
    expect(formatLogLine(TIME, 1, 'WARN', SENTINEL, { [SENTINEL]: 1, ok: true })).toBe('2026-11-09T01:02:03.004Z 1 WARN [redacted] ok=true\n')
  })
})

describe('FileLogger', () => {
  const dir = (): string => join(tempDir(), 'logs')

  it('建目录并追加到 companion.log', () => {
    const logger = new FileLogger({ dir: dir(), now: () => TIME, pid: 7 })
    logger.info('start', { electron: '44.10.2' })
    logger.warn('ipc.auth-timeout')
    logger.error('main.uncaught', { error: new Error(SENTINEL) })
    expect(logger.file).toBe(join(dir(), LOG_FILE_NAME))
    expect(readFileSync(logger.file, 'utf8')).toBe([
      '2026-11-09T01:02:03.004Z 7 INFO start electron=44.10.2',
      '2026-11-09T01:02:03.004Z 7 WARN ipc.auth-timeout',
      '2026-11-09T01:02:03.004Z 7 ERROR main.uncaught error=Error',
      '',
    ].join('\n'))
  })

  it.skipIf(process.platform === 'win32')('目录 0700、文件 0600', () => {
    const logger = new FileLogger({ dir: dir() })
    logger.info('start')
    expect(statSync(dir()).mode & 0o777).toBe(0o700)
    expect(statSync(logger.file).mode & 0o777).toBe(0o600)
  })

  it('不管调用方传什么，都不写内容', () => {
    const logger = new FileLogger({ dir: dir() })
    logger.info('entry.saved', { body: SENTINEL, nested: { body: SENTINEL } })
    logger.warn(SENTINEL, { error: new DaybookError('daybook/internal', SENTINEL) })
    logger.error('x', { [SENTINEL]: SENTINEL })
    expect(readFileSync(logger.file, 'utf8')).not.toContain('SENTINEL')
  })

  it('WARN、ERROR 另抄一份（入口里是 stderr），INFO 不抄', () => {
    const echoed: string[] = []
    const logger = new FileLogger({ dir: dir(), now: () => TIME, pid: 1, echo: line => echoed.push(line) })
    logger.info('a')
    logger.warn('b')
    logger.error('c')
    expect(echoed).toEqual(['2026-11-09T01:02:03.004Z 1 WARN b\n', '2026-11-09T01:02:03.004Z 1 ERROR c\n'])
  })

  it('抄送抛错时照样写文件', () => {
    const logger = new FileLogger({
      dir: dir(),
      echo: () => {
        throw new Error('EPIPE')
      },
    })
    logger.warn('still.logged')
    expect(readFileSync(logger.file, 'utf8')).toContain('still.logged')
  })

  it('到上限时轮换，一共保留三份', () => {
    const logger = new FileLogger({ dir: dir(), maxBytes: 200, now: () => TIME, pid: 1 })
    for (let i = 0; i < 40; i++) logger.info('rotation.test', { index: i })
    const files = readdirSync(dir()).sort()
    expect(files).toEqual([LOG_FILE_NAME, `${LOG_FILE_NAME}.1`, `${LOG_FILE_NAME}.2`])
    for (const file of files) expect(statSync(join(dir(), file)).size).toBeLessThanOrEqual(200)
    expect(readFileSync(join(dir(), LOG_FILE_NAME), 'utf8')).toContain('index=39')
    expect(readFileSync(join(dir(), `${LOG_FILE_NAME}.2`), 'utf8')).not.toContain('index=0\n')
  })

  it('默认 1 MiB、三份（design-spec 14）', () => {
    expect(LOG_MAX_BYTES).toBe(1024 * 1024)
    expect(LOG_KEEP_FILES).toBe(3)
  })

  it('按天轮换（需求 6.1）：文件最后一次写在前几天时先轮换；同一天里只按大小轮换', () => {
    const logs = join(tempDir(), 'logs-daily')
    mkdirSync(logs, { recursive: true })
    const file = join(logs, LOG_FILE_NAME)
    writeFileSync(file, 'old line\n', { mode: 0o600 })
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3_600_000)
    utimesSync(file, twoDaysAgo, twoDaysAgo)
    const logger = new FileLogger({ dir: logs, now: () => TIME, pid: 1 })
    logger.info('new.day')
    logger.info('same.day')
    expect(readFileSync(join(logs, `${LOG_FILE_NAME}.1`), 'utf8')).toBe('old line\n')
    const current = readFileSync(file, 'utf8')
    expect(current).not.toContain('old line')
    expect(current).toContain('new.day')
    expect(current).toContain('same.day')
    // 今天写过的文件，新进程接着写，不轮换
    const again = new FileLogger({ dir: logs, now: () => TIME, pid: 2 })
    again.info('restarted')
    expect(readdirSync(logs).sort()).toEqual([LOG_FILE_NAME, `${LOG_FILE_NAME}.1`])
    expect(readFileSync(file, 'utf8')).toContain('restarted')
  })

  it('重启后把已有文件的大小算进上限', () => {
    const existing = join(tempDir(), 'logs-existing')
    const first = new FileLogger({ dir: existing, maxBytes: 120, now: () => TIME, pid: 1 })
    first.info('first.process', { index: 1 })
    first.info('first.process', { index: 2 })
    const second = new FileLogger({ dir: existing, maxBytes: 120, now: () => TIME, pid: 2 })
    second.info('second.process', { index: 3 })
    expect(existsSync(join(existing, `${LOG_FILE_NAME}.1`))).toBe(true)
    expect(readFileSync(join(existing, LOG_FILE_NAME), 'utf8')).toContain('second.process')
  })

  it('文件错误一律吞掉，日志写不进去不影响小程序', () => {
    const blocker = join(tempDir(), 'blocker')
    writeFileSync(blocker, 'x')
    const logger = new FileLogger({ dir: join(blocker, 'logs') })
    expect(() => {
      logger.info('cannot.write')
      logger.error('still.cannot')
    }).not.toThrow()
  })
})
