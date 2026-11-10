// daybook 的插件 Config（design-spec 4.3）。改编自 dsh-promptx 的 src/config.ts（同一维护者，MIT）。
//
// 两项都 volatile：修改时插件不重启、和小程序的连接不断，值在原来的引用里原地更新；Host 在 loader/volatile-update 里
// 把新的材料预算推给小程序（host.state），运行时下载源在每次开始下载时现读。配置写在 profile 的 cordis.patch.yml
// 里 `id: daybook` 那一行，由配置页经 Host 校验后 settings.update('daybook', patch) 写入。其余设置（快捷键、自启、
// 周起始、外观等）在小程序里，不进 Config（Q5、U-24）。
//
// 取值范围、默认值只在 shared/panel.ts 写一份（配置页的校验 checkConfigPatch 也用它们），这里引用，不另写数字。

import type { Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_CONFIG, MATERIAL_BUDGET, type DaybookConfig, type RuntimeSourceSetting } from './shared/panel.ts'

/** 插件条目在 cordis.patch.yml 里的 id，也是 dsh 设置的命名空间（settings.update 的 ns）。 */
export const SETTINGS_NAMESPACE = 'daybook'

export const RUNTIME_SOURCES = ['auto', 'mirror', 'official'] as const satisfies readonly RuntimeSourceSetting[]

/** dsh 传给 apply 的配置：每个字段都是可原地更新的引用，用的时候再 get()。 */
export interface ConfigRefs {
  materialBudget: Volatile<number>
  runtimeSource: Volatile<RuntimeSourceSetting>
}

// schemastery 的 object 类型推断出来的是它自己的 ObjectT 形状，这里按 dsh-promptx 的做法收窄成 ConfigRefs
// （tests/host/config.spec.ts 核对两者在运行时一致）。
export const Config: Schema<unknown, ConfigRefs> = Schema.object({
  materialBudget: Schema.natural().min(MATERIAL_BUDGET.min).max(MATERIAL_BUDGET.max).default(MATERIAL_BUDGET.default).volatile()
    .description('Material budget in estimated tokens: the most a preview may send to the model before it has to be narrowed.'),
  runtimeSource: Schema.union(RUNTIME_SOURCES).default(DEFAULT_CONFIG.runtimeSource).volatile()
    .description('Where to download the Electron runtime: auto (mirror first, then official), mirror only, or official only.'),
}) as unknown as Schema<unknown, ConfigRefs>

/** 读出当前值（配置页显示、路由校验都按这份）。 */
export function readConfig(refs: ConfigRefs): DaybookConfig {
  return {
    materialBudget: refs.materialBudget.get(),
    runtimeSource: refs.runtimeSource.get(),
  }
}
