// 界面和主进程共用的字段长度上限。主进程（app/main/domain/params.ts）按它校验，界面按它说明超长的原因。

/** 标题、名称的字数上限（以 UTF-16 码元计，和 JS 字符串长度一致）。 */
export const TITLE_MAX_LENGTH = 200

/** 搜索关键词的字数上限：搜索框、搜索服务（LIMITS.query）和「上次页面」记住的关键词（prefs）共用同一个值，超过的搜索本来就发不出去。 */
export const SEARCH_QUERY_MAX_LENGTH = 1_000
