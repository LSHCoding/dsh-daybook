// 配置页的暂存表单（design-spec 4.5，沿用 dsh-promptx D12）。纯函数，不碰 React 和 DOM。
// 改编自 dsh-promptx 的 src/client/form.ts（同一维护者，MIT）。
//
// 模型照 dsh 设置表单（dsh-client-ui-primitives 的 form-model）：页面上的改动先暂存成 draft，只有「保存」才写；
// 保存时只提交和 Host 当前值不同的字段，Host 一次校验、一次 settings.update()。
// 材料预算在 draft 里存输入框的原文：用户正在输入的「24」「24,0」还不是合法的值，转成数字就会把输入框改掉。

import { MATERIAL_BUDGET, type ConfigFieldError, type DaybookConfig, type RuntimeSourceSetting } from '../shared/panel.ts'
import { CONFIG_FIELDS } from './api.ts'

export type ConfigField = keyof DaybookConfig

/** 暂存的改动：只含用户动过的字段。材料预算是输入框的原文。 */
export interface Draft {
  readonly materialBudget?: string
  readonly runtimeSource?: RuntimeSourceSetting
}

/** 页面上显示的值。 */
export interface FormValues {
  readonly materialBudget: string
  readonly runtimeSource: RuntimeSourceSetting
}

export type FieldErrors = Partial<Record<ConfigField, ConfigFieldError>>

/** 要提交的改动。 */
export type Patch = Partial<DaybookConfig>

/** 返回改了一个字段的新 draft，不修改原对象。 */
export function withField<K extends ConfigField>(draft: Draft, field: K, value: NonNullable<Draft[K]>): Draft {
  return { ...draft, [field]: value }
}

/** 去掉 draft 的一个字段；没有这个字段时原样返回，React 不会因此重新渲染。 */
function withoutField(draft: Draft, field: ConfigField): Draft {
  if (draft[field] === undefined) return draft
  const { [field]: _removed, ...rest } = draft
  return rest
}

/** 去掉一个字段的错误；没有这个字段时原样返回，React 不会因此重新渲染。 */
export function withoutError(errors: FieldErrors, field: ConfigField): FieldErrors {
  if (errors[field] === undefined) return errors
  const { [field]: _removed, ...rest } = errors
  return rest
}

/** 页面上显示的值：暂存的改动盖在基准值上。 */
export function formValues(base: DaybookConfig, draft: Draft): FormValues {
  return {
    materialBudget: draft.materialBudget ?? String(base.materialBudget),
    runtimeSource: draft.runtimeSource ?? base.runtimeSource,
  }
}

/** 两份配置的每个字段都相同。 */
export function sameConfig(a: DaybookConfig, b: DaybookConfig): boolean {
  return CONFIG_FIELDS.every(field => a[field] === b[field])
}

/**
 * 材料预算输入框的原文 → 数字。允许首尾空白和英文千分位逗号（「24,000」），必须是 2,000 到 400,000 之间的整数
 * （和 Host 的 checkConfigPatch、Config 的 Schema.natural().min().max() 同一个范围）；不合法时返回 null。
 */
export function parseBudget(text: string): number | null {
  const trimmed = text.trim()
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(trimmed)) return null
  const value = Number(trimmed.replaceAll(',', ''))
  if (!Number.isSafeInteger(value) || value < MATERIAL_BUDGET.min || value > MATERIAL_BUDGET.max) return null
  return value
}

/** 要提交的改动：和基准值不同、而且合法的字段。为空表示没有可提交的改动。 */
export function changedPatch(base: DaybookConfig, draft: Draft): Patch {
  const patch: { -readonly [K in keyof Patch]: Patch[K] } = {}
  if (draft.materialBudget !== undefined) {
    const value = parseBudget(draft.materialBudget)
    if (value !== null && value !== base.materialBudget) patch.materialBudget = value
  }
  if (draft.runtimeSource !== undefined && draft.runtimeSource !== base.runtimeSource) patch.runtimeSource = draft.runtimeSource
  return patch
}

/** 页面自己能判断的不合法值：材料预算不是范围内的整数。下载源是下拉框，选不出不合法的值。 */
export function validateDraft(draft: Draft): FieldErrors {
  const errors: FieldErrors = {}
  if (draft.materialBudget !== undefined && parseBudget(draft.materialBudget) === null) errors.materialBudget = 'value-invalid'
  return errors
}

/** 提交时把输入框换成规范写法（「24,000」→「24000」）：保存成功后它和 Host 的新值逐字相同，暂存项才能落定。 */
export function draftFromPatch(patch: Patch): Draft {
  const draft: { -readonly [K in keyof Draft]: Draft[K] } = {}
  if (patch.materialBudget !== undefined) draft.materialBudget = String(patch.materialBudget)
  if (patch.runtimeSource !== undefined) draft.runtimeSource = patch.runtimeSource
  return draft
}

/**
 * 去掉和基准值逐字相等的暂存项：它们已经落定，之后别处的修改才能显示出来，不会被这里的旧暂存值盖住。
 * 用原文比较、不先解析：用户正在输入的「24000 」不会因为去掉空格后等于 Host 的值就被吞掉结尾的空格。
 * 没有可去掉的项时返回原对象，React 不会因此重新渲染。
 */
export function pruneSettled(draft: Draft, base: DaybookConfig): Draft {
  let next = draft
  if (next.materialBudget === String(base.materialBudget)) next = withoutField(next, 'materialBudget')
  if (next.runtimeSource === base.runtimeSource) next = withoutField(next, 'runtimeSource')
  return next
}

/**
 * 上一次保存成功提交的值，以及保存时页面看到的 Host 配置。
 *
 * Host 回复「保存成功」和长轮询带回新配置是两条路，后者可能晚到。这段时间里页面按刚保存的值显示、比较改动，
 * 不然字段会先跳回旧值再变成新值，「保存」也会在这一下变回可用（再点一次就把同样的改动又提交一遍）。
 */
export interface AcceptedSave {
  readonly values: Patch
  readonly base: DaybookConfig
}

/**
 * 判断改动和显示用的基准：平时就是 Host 的配置；刚保存成功、Host 报来的配置还和保存时一样（新配置还没到）时，
 * 盖上刚保存的值。Host 报来的配置一变（保存已经反映进来，或者又被别处改了），以 Host 为准。
 */
export function baseConfig(config: DaybookConfig, accepted: AcceptedSave | null): DaybookConfig {
  if (accepted === null || !sameConfig(accepted.base, config)) return config
  return { ...config, ...accepted.values }
}
