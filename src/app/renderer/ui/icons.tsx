// 界面用的小图标（内联 SVG，不加载外部资源，CSP 只允许本地文件）。状态图标用形状区分，不只靠颜色（N-08）。

import type { ReactElement } from 'react'

export type IconName =
  | 'new-chat' | 'dot' | 'ring' | 'half' | 'warning' | 'pause' | 'play' | 'stop' | 'search' | 'plus' | 'left' | 'right' | 'flag' | 'close' | 'chevron-down' | 'chevron-left' | 'chevron-right'
  | 'check' | 'done' | 'calendar' | 'clock' | 'folder' | 'more' | 'pencil' | 'trash' | 'lock' | 'archive' | 'sidebar'
  | 'inbox' | 'external' | 'info' | 'task' | 'grid' | 'wait' | 'timer' | 'note' | 'moveIn' | 'review' | 'confirm' | 'link' | 'eye'

const PATHS: Record<IconName, ReactElement> = {
  'new-chat': (
    <>
      <path d="M13.25 7.6v2.15a1.5 1.5 0 0 1-1.5 1.5H7.6L4.75 13.5v-2.25h-.5a1.5 1.5 0 0 1-1.5-1.5v-5.5a1.5 1.5 0 0 1 1.5-1.5H8.4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M12.25 1.75v4M10.25 3.75h4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </>
  ),
  eye: (
    <>
      <path d="M1.8 8C3.2 5.3 5.4 4 8 4s4.8 1.3 6.2 4c-1.4 2.7-3.6 4-6.2 4S3.2 10.7 1.8 8z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <circle cx="8" cy="8" r="1.9" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </>
  ),
  dot: <circle cx="8" cy="8" r="5" fill="currentColor" />,
  ring: <circle cx="8" cy="8" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" />,
  half: (
    <>
      <circle cx="8" cy="8" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M8 3.5a4.5 4.5 0 0 1 0 9z" fill="currentColor" />
    </>
  ),
  warning: (
    <>
      <path d="M8 2.2 14.2 13H1.8z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M8 6.5v3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="8" cy="11.3" r="0.9" fill="currentColor" />
    </>
  ),
  pause: <path d="M5.5 3.5v9M10.5 3.5v9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />,
  play: <path d="M5 3.2v9.6L12.6 8z" fill="currentColor" />,
  stop: <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" />,
  search: (
    <>
      <circle cx="7" cy="7" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10.2 10.2 3.3 3.3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </>
  ),
  review: <><path d="M2.9 8a5.1 5.1 0 1 0 1.5-3.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><path d="M2.6 2.6v2.4H5M8 5.4V8l1.8 1.1" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></>,
  plus: <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />,
  left: <path d="m10 3.5-4.5 4.5 4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />,
  right: <path d="m6 3.5 4.5 4.5-4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />,
  flag: <path d="M4 14V2.5m0 .5h7.5l-1.8 2.8 1.8 2.7H4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />,
  close: <path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />,
  // 原型的 chevDown / chevLeft / chevRight：比 left / right 小一圈、线 1.5，用在翻页按钮、折叠箭头和下拉。
  'chevron-down': <path d="m4.5 6.25 3.5 3.5 3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  'chevron-left': <path d="m9.75 4.5-3.5 3.5 3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  'chevron-right': <path d="m6.25 4.5 3.5 3.5-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  check: <path d="m4 8.4 2.7 2.7L12 5.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />,
  // 已完成：实心圆里一个对勾，和「待办」的空心圆、「进行中」的半圆在形状上就能分开（N-08）。
  done: (
    <>
      <circle cx="8" cy="8" r="5.5" fill="currentColor" />
      <path d="m5.6 8.1 1.7 1.7 3.2-3.4" fill="none" stroke="var(--db-surface)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  calendar: (
    <>
      <rect x="2.5" y="3.5" width="11" height="10" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2.5 6.6h11M5.5 2v3M10.5 2v3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </>
  ),
  clock: (
    <>
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 5v3.2l2 1.3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  folder: <path d="M2.5 4.6a1 1 0 0 1 1-1h2.9l1.5 1.5h4.6a1 1 0 0 1 1 1v5.8a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />,
  more: (
    <>
      <circle cx="3.5" cy="8" r="1.3" fill="currentColor" />
      <circle cx="8" cy="8" r="1.3" fill="currentColor" />
      <circle cx="12.5" cy="8" r="1.3" fill="currentColor" />
    </>
  ),
  note: <path d="M8.2 2.6H4.1a1.6 1.6 0 0 0-1.6 1.6v7.7a1.6 1.6 0 0 0 1.6 1.6h7.7a1.6 1.6 0 0 0 1.6-1.6V7.8M11.7 2.1l2.2 2.2-5.4 5.4-2.8.6.6-2.8z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  moveIn: <path d="M2.5 4.6a1 1 0 0 1 1-1h2.9l1.5 1.5h4.6a1 1 0 0 1 1 1v5.8a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM5.4 9.1h4.4M8.4 7.6l1.5 1.5-1.5 1.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  pencil: <path d="M10.4 3.1 12.9 5.6 6.1 12.4l-3.2.7.7-3.2z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />,
  trash: <path d="M3 4.6h10M6.4 4.6V3h3.2v1.6M4.4 4.6l.6 8.1a1 1 0 0 0 1 .9h4a1 1 0 0 0 1-.9l.6-8.1" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />,
  lock: (
    <>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5.5 7V5.3a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </>
  ),
  archive: (
    <>
      <rect x="2.5" y="3" width="11" height="3" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M3.5 6v6.4a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V6M6.5 8.6h3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </>
  ),
  sidebar: (
    <>
      <rect x="2.2" y="3" width="11.6" height="10" rx="1.8" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M9.8 3v10" stroke="currentColor" strokeWidth="1.4" />
    </>
  ),
  inbox: (
    <><path d="M2.5 9.4 4 4.3a1 1 0 0 1 .96-.72h6.08a1 1 0 0 1 .96.72l1.5 5.1v3.1a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><path d="M2.6 9.4h3l.9 1.6h3l.9-1.6h3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></>
  ),
  external: <path d="M9.5 2.5h4v4M13.5 2.5 7.6 8.4M11.5 9.6v2.9a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h2.9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  info: (
    <><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><path d="M8 7.3v3.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><circle cx="8" cy="5.2" r="0.85" fill="currentColor" /></>
  ),
  task: (
    <><circle cx="8" cy="8" r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><path d="m5.7 8.1 1.6 1.6 3-3.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></>
  ),
  grid: (
    <><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><rect x="9" y="2.5" width="4.5" height="4.5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><rect x="2.5" y="9" width="4.5" height="4.5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><rect x="9" y="9" width="4.5" height="4.5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></>
  ),
  confirm: <path d="M2.5 4.4l1.2 1.2 2.1-2.2M2.5 10.1l1.2 1.2 2.1-2.2M8 4.6h5.5M8 10.3h5.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  link: <path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.1-2.1a2.6 2.6 0 0 0-3.7-3.7l-.6.6M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.4 8.9a2.6 2.6 0 0 0 3.7 3.7l.6-.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  wait: <path d="M4.5 2.5h7M4.5 13.5h7M5.25 2.5v1.8c0 1.2 1.1 2.4 2.75 3.7 1.65-1.3 2.75-2.5 2.75-3.7V2.5M5.25 13.5v-1.8c0-1.2 1.1-2.4 2.75-3.7 1.65 1.3 2.75 2.5 2.75 3.7v1.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />,
  timer: (
    <><circle cx="8" cy="9" r="4.9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><path d="M8 9V6.6M6.5 1.9h3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /><circle cx="8" cy="9" r="1.1" fill="currentColor" /></>
  ),
}

export function Icon({ name, className }: { name: IconName; className?: string }): ReactElement {
  return (
    <svg className={`db-icon${className === undefined ? '' : ` ${className}`}`} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  )
}
