// 教练（design-spec 10.3、10.5）：技能提供方、教练会话的审批闸门、coach.start 的处理函数。
// Host 核心在 apply 里分别调用 applyCoachSkill、applyCoachGate，并把 createCoachStartHandler 的结果登记到小程序请求的处理表。

export { applyCoachGate, COACH_DIR_NAME, COACH_TOOL_WHITELIST, coachDirOf, coachGateDecision, isWithinDir } from './gate.ts'
export type { CoachGateOptions, GateCall } from './gate.ts'
export {
  applyCoachSkill, COACH_SKILL_PROVIDER, coachSkillDescription, createCoachSkillProvider, resolveCoachLocale, resolveSkillDir,
  settingsLocale, skillFileName,
} from './skill.ts'
export type { CoachSkillLogger, CoachSkillOptions, SettingsLike, SkillProviderLike } from './skill.ts'
export { createCoachStartHandler, MAX_FIRST_MESSAGE_BYTES } from './start.ts'
export type { CoachStartDeps, CoachStartLogger, SessionControllerLike } from './start.ts'
export { COACH_STRINGS } from './strings.ts'
