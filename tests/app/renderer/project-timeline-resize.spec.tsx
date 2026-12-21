// @vitest-environment jsdom
// 项目页时间线栏左边缘的拖动把手：宽窗口有把手，方向键改宽度并写存储；紧凑档（抽屉）没有。
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import type { ProjectDetail } from '../../../src/shared/types.ts'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, project, settle } from './helpers.tsx'

const KEY = 'daybook.timelineWidth'
const DETAIL: ProjectDetail = { project: project({ id: 'prj_1', name: '方案验证' }), tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 } }
const originalWidth = window.innerWidth
const setWidth = (value: number): void => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value })
}

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
  setWidth(originalWidth)
})

async function open(width: number): Promise<void> {
  setWidth(width)
  await mountMain(mainBridge().handle('projects.get', () => ok(DETAIL)), { name: 'project', id: 'prj_1' })
  await settle()
  if (screen.queryByRole('complementary', { name: '时间线' }) === null) fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
}

describe('项目页：时间线宽度把手', () => {
  it('宽窗口：有把手；默认 360，向左键变宽 16 并写存储，右键变窄，双击恢复', async () => {
    await open(1280)
    const handle = screen.getByRole('separator', { name: '调整时间线宽度' })
    expect(handle.getAttribute('aria-valuemin')).toBe('280')
    expect(handle.getAttribute('aria-valuemax')).toBe('560')
    expect(handle.getAttribute('aria-valuenow')).toBe('360')
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(handle.getAttribute('aria-valuenow')).toBe('376')
    expect(localStorage.getItem(KEY)).toBe('376')
    expect(screen.getByRole('complementary', { name: '时间线' }).style.getPropertyValue('--db-timeline-width')).toBe('376px')
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(handle.getAttribute('aria-valuenow')).toBe('344')
    fireEvent.doubleClick(handle)
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(handle.getAttribute('aria-valuenow')).toBe('360')
  })

  it('紧凑档（宽 < 1080）：抽屉没有把手', async () => {
    await open(1024)
    expect(screen.getByRole('complementary', { name: '时间线' })).toBeTruthy()
    expect(screen.queryByRole('separator', { name: '调整时间线宽度' })).toBeNull()
  })
})
