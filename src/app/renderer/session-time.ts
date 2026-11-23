// 会话累计时长的显示（需求 R-01，design-spec 9.7）：各运行区间之和，不含暂停。
// 待核对的会话在用户选择之前不改数据，界面上的累计时长按「截止到最后活动时间」显示，不把空白算进去。
// 顶栏、任务详情、项目时间线、改归属对话框、核对对话框都用这一处，免得有的地方把空白算进去、有的地方不算。
// 算法放在 shared/time-rules.ts：主进程的任务详情也要用同一口径，渲染进程的代码它不能引用。

export { intervalElapsed, sessionElapsed, sessionRangeEnd } from '../../shared/time-rules.ts'
