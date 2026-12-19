// 项目页的紧凑档（窗口宽 < 1080）：时间线是盖在正文上的抽屉，没有详情栏（任务和笔记改用 Sheet）。
// 用 innerWidth 判断，和总控的 COMPACT_WIDTH、screens.css 的断点一致。项目页和 TaskDetailsHost（紧凑档的笔记 Sheet）共用。

import { useEffect, useState } from 'react'
import { COMPACT_WIDTH } from '../controller.ts'

export function useCompact(): boolean {
  const [compact, setCompact] = useState(() => window.innerWidth < COMPACT_WIDTH)
  useEffect(() => {
    const onResize = (): void => {
      setCompact(window.innerWidth < COMPACT_WIDTH)
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
    }
  }, [])
  return compact
}
