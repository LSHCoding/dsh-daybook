// 程序直接听得懂的几句话（V0.1.9 talk-spec 3「按钮和按键」、4）：整句的确认、算了、撤回、先别写，和选项的回答。中英文都认。
// 范围宁小勿大：这里只认整句就是这个意思的，拿不准的一律返回「不认得」，交给模型。认错一句确认就是一次误写入。

/** 去掉空白和没有意义的标点；问号留着，「可以？」不是「可以」。 */
function bare(text: string): string {
  return text.replace(/[\s，,。.！!~～、]+/g, '')
}

/** 英文：小写、空白并成一个、去掉两头的标点和客气话。 */
function plain(text: string): string {
  return text.toLowerCase().replace(/[’‘]/g, '\'').replace(/\s+/g, ' ').replace(/^[\s,.!]+|[\s,.!]+$/g, '').replace(/^(?:please,? |ok(?:ay)?,? please )|,? (?:please|thanks|thank you)$/g, '')
}

const CONFIRM = /^(?:嗯+|那就?|都|就)?(?:(?:确认(?:写入)?|可以(?:写入?)?|写入|写吧|好|好的|行|没问题|ok)(?:啊|呀|哈|啦|吧|的|哦|呢|嘛)*|可以了|可以写了|可以可以|就这样(?:吧|写)?)$/i
const CONFIRM_EN = /^(?:ok(?:ay)?|yes|yep|yeah|sure|confirm(?:ed)?|(?:write|save)(?: it| them)?|go ahead|do it|(?:looks|sounds) good|lgtm)$/
const DROP = /^(?:算了|不要了|先不写)(?:吧)?$/
const DROP_EN = /^(?:never ?mind|cancel(?: it| that)?|drop it|forget it|discard(?: it)?)$/
const UNDO = /^(?:撤回|撤销)$/
const UNDO_EN = /^undo(?: it| that)?$/
/** 「先别写入」「等一下」：预览和问题都不动。 */
const HOLD = /^(?:嗯+|好|那|你)?(?:先|暂时|现在|等等|等一下)*(?:别|不要|不用|不急着?)急?着?(?:写入?|写进去|存|确认)(?:了|呢|吧)?$|^(?:先)?(?:等等|等一下|等一等|等会儿?|稍等)$/
const HOLD_EN = /^(?:wait|hold on|hold off|not yet|(?:don'?t|do not) (?:write|save)(?: it| that| them| anything)?(?: yet)?)$/

export type Command = 'confirm' | 'drop' | 'undo' | 'hold'

export function commandOf(text: string): Command | null {
  const zh = bare(text)
  const en = plain(text)
  if (CONFIRM.test(zh) || CONFIRM_EN.test(en)) return 'confirm'
  if (DROP.test(zh) || DROP_EN.test(en)) return 'drop'
  if (UNDO.test(zh) || UNDO_EN.test(en)) return 'undo'
  if (HOLD.test(zh) || HOLD_EN.test(en)) return 'hold'
  return null
}

/**
 * 整句的确认里，也能当成「好，就这么办」来答一句问话的：「可以」「好」「行」。
 * 「写入」「确认」说的只能是眼前的预览。
 */
export function mayAnswer(text: string): boolean {
  const pieces = piecesOf(text)
  // 「好的，可以」「可以，没问题」：每一截都只是应一声
  return pieces.length > 0 && pieces.every(piece => YES.test(bare(piece))
    || (commandOf(piece) === 'confirm' && !/确认|写|就这样/.test(bare(piece)) && !/confirm|write|save/.test(plain(piece))))
}

/** 明说了要写的整句：「写入」「确认写入」「只写 1 和 3」。不管它问着什么，都和点「写入」按钮一个意思。 */
export function saysWrite(text: string, count: number): boolean {
  return (onlyOf(text, count) !== null || commandOf(text) === 'confirm') && (/写/.test(bare(text)) || /write|save/.test(plain(text)))
}

/** 它收尾时问的只是「要写入吗？」「可以确认吗？」：答「可以」就是确认。 */
export function asksToWrite(text: string): boolean {
  return /(?:写入|写进去|确认)(?:了)?(?:吗|么|吧)?[?？]\s*$/.test(text.trim())
}

/** 「不要了」：没人问的时候是算了；正问着「要不要……」时是回答不要。 */
export function declines(text: string): boolean {
  return /^不要了?吧?$/.test(bare(text))
}

/** 它写在说明里的一句是不是在问用户。网址和引用的标题里的问号不算。 */
export function asksUser(remark: string): boolean {
  const own = remark.replace(/https?:\/\/[^\s，。；、）)]+/gi, '').replace(/「[^」]*」|『[^』]*』|《[^》]*》|“[^”]*”|"[^"]*"/g, '')
  return /[?？]|要不要|是否/.test(own)
}

// ───────────────────────────── 编号 ─────────────────────────────

const DIGITS: Readonly<Record<string, number>> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

/** 「3」「三」「十二」→ 数；编号用不到二十以上的中文数字。 */
function numberOf(text: string): number | null {
  if (/^\d{1,2}$/.test(text)) return Number(text)
  const ten = /^十([一二三四五六七八九])?$/.exec(text)
  if (ten !== null) return 10 + (ten[1] === undefined ? 0 : DIGITS[ten[1]] ?? 0)
  return DIGITS[text] ?? null
}

const NUMBER = '(?:\\d{1,2}|十[一二三四五六七八九]?|[一二两三四五六七八九])'
const NUMBERS = `第?${NUMBER}(?:条|个)?(?:(?:、|和|跟|与|,|，)第?${NUMBER}(?:条|个)?)*`

function numbersIn(text: string): number[] {
  return [...new Set([...text.matchAll(new RegExp(NUMBER, 'g'))].map(match => numberOf(match[0])).filter(n => n !== null))]
}

const ONLY = new RegExp(`^(?:那就|就|先)*(?:只写入?|只要|只留|写入?|先写)(${NUMBERS})(?:就行|就好|吧)?$`)
const ONLY_EN = /^(?:just|only)(?: write)? (?:items? |numbers? |#)?(\d{1,2}(?:(?:, and |, | and |,)#?\d{1,2})*)$/

/**
 * 「只写 1 和 3」「写入第 2 条」→ 编号；「写入 2 条」照着按钮念，count 就是预览的条数时是全部（返回 'all'）。
 * 「只写 2 条」说不清是第 2 条还是随便两条，不认。
 */
export function onlyOf(text: string, count: number): number[] | 'all' | null {
  const zh = text.replace(/[\s。.！!~～]+/g, '')
  const all = new RegExp(`^写入?(${NUMBER})条$`).exec(zh)
  if (all !== null) return numberOf(all[1] ?? '') === count ? 'all' : null
  if (new RegExp(`^(?:那就|就|先)*(?:只写入?|只要|只留|先写|写)${NUMBER}(?:条|个)$`).test(zh)) return null
  const said = ONLY.exec(zh)?.[1]
  // 「写入 3」没有「第」也没有「只」，可能是「写入 3 条」没说完
  if (said !== undefined) return /^(?:那就|就|先)*写入?\d/.test(zh) && !/[、和跟与,，]/.test(said) ? null : numbersIn(said)
  const en = ONLY_EN.exec(plain(text))?.[1]
  return en === undefined ? null : [...new Set((en.match(/\d+/g) ?? []).map(Number))]
}

/** 「撤回第 2 条」「撤掉刚才改图那条」→ 撤写进去的哪一条。没说名字的 name 是空串。 */
export function undoOneOf(text: string): { n: number } | { name: string } | null {
  const zh = bare(text)
  const byNumber = new RegExp(`^(?:撤掉|撤回|撤销)第(${NUMBER})[条个件]?(?:了|吧)?$`).exec(zh) ?? /^undo (?:item |number |#)?(\d{1,2})$/.exec(plain(text))
  if (byNumber !== null) {
    const n = numberOf(byNumber[1] ?? '')
    return n === null ? null : { n }
  }
  const byName = /^(?:把)?(?:撤掉|撤回|撤销)(?:刚才|刚刚)?(?:写?的)?(.*?)(?:那|这)一?[条个件](?:了|吧)?$/.exec(zh)
    ?? /^(?:把)?(?:刚才|刚刚)?(?:写?的)?(.*?)(?:那|这)一?[条个件](?:给)?(?:撤掉|撤回|撤销)(?:了|吧)?$/.exec(zh)
  return byName === null ? null : { name: byName[1] ?? '' }
}

/** 「第 2 条改成休息」：开头就指着某一条说的。在新框里说时，上一段还没确认就是在说它。 */
export function pointsAtItem(text: string): boolean {
  return new RegExp(`^(?:把|去掉|删掉|撤掉|撤回|恢复|只写|写入|先写|写)?第${NUMBER}(?:条|个|件)`).test(bare(text)) || /^(?:make |change |remove |drop )?(?:item |#)\d/.test(plain(text))
}

const NAMED_EN = /(?:\b(?:items?|numbers?|move|rename|change|make|drop|remove|delete|skip) |#)(\d{1,2}(?:(?:, and |, | and )#?\d{1,2})*)\b/g

/**
 * 这句话里点了名的是哪几条：编号、「最后一条」、照着标题说的；预览里只有一条时说的就是它。
 * 只用来判断「其他可以」时哪几条的改动是用户要的，认不全没关系：没认出来的会再给他看一眼。
 */
export function namedItems(text: string, items: ReadonlyArray<{ n: number; title: string }>): Set<number> {
  return new Set([...explicitItems(text, items), ...items.length === 1 ? items.map(x => x.n) : []])
}

function explicitItems(text: string, items: ReadonlyArray<{ n: number; title: string }>): Set<number> {
  const named = new Set<number>()
  const zh = text.replace(/\s+/g, '')
  const add = (part: string | undefined): void => {
    for (const n of numbersIn(part ?? '')) named.add(n)
  }
  for (const match of zh.matchAll(new RegExp(`第${NUMBER}(?:条|个|件|项)?(?:(?:、|和|跟|与|,|，)第?${NUMBER}(?:条|个|件|项)?)*`, 'g'))) add(match[0])
  // 「1 不要了」「1、2 挪到……」：没有「第」，开头是数、后面跟着动作才算
  const bareNumbers = `(?:^|[，,。；;！!])(${NUMBER}(?:(?:、|和|跟|与)${NUMBER})*)(?:不要|去掉|删|改|换|挪|推迟|提前|标题|到)`
  for (const match of zh.matchAll(new RegExp(bareNumbers, 'g'))) add(match[1])
  for (const match of text.toLowerCase().matchAll(NAMED_EN)) for (const n of match[1]?.match(/\d+/g) ?? []) named.add(Number(n))
  const word = /\bthe (first|second|third|fourth)(?: one| item)\b/.exec(text.toLowerCase())?.[1]
  if (word !== undefined) named.add(EN_ORDINALS[word] ?? 0)
  if (/最后(?:一|那)?(?:条|个|件)/.test(zh) || /\bthe last (?:one|item)\b/i.test(text)) named.add(Math.max(0, ...items.map(x => x.n)))
  for (const x of items) if (bare(x.title).length >= 2 && bare(text).includes(bare(x.title))) named.add(x.n)
  return named
}

// ───────────────────────────── 选项的回答 ─────────────────────────────

const EN_ORDINALS: Readonly<Record<string, number>> = { first: 1, second: 2, third: 3, fourth: 4 }
/** 一天里的几段，和界面上说「上午、下午、晚上」的口径一致；左闭右开，按小时。 */
const PARTS: ReadonlyArray<readonly [RegExp, number, number]> = [
  [/^(?:早上|上午|早晨)$|^(?:the )?morning(?: one)?$/, 5, 12],
  [/^中午$|^(?:the )?noon(?: one)?$/, 11, 14],
  [/^下午$|^(?:the )?afternoon(?: one)?$/, 12, 18],
  [/^(?:晚上|傍晚)$|^(?:the )?evening(?: one)?$/, 18, 24],
]

/** 选的是第几个（从 0 数）；说的不是选项、或者对上不止一个，返回 null。 */
export function pickOption(text: string, options: ReadonlyArray<{ label: string; detail?: string }>): number | null {
  const zh = bare(text).toLowerCase()
  const en = plain(text)
  const at = (index: number): number | null => (index >= 0 && index < options.length ? index : null)
  if (/^[a-d]$/.test(zh)) return at(zh.charCodeAt(0) - 97)
  const nth = /^(?:选|就|只要|只留|先写)?第([一二两三四1-4])(?:个|条|项)?(?:吧)?$/.exec(zh) ?? /^(?:选)?([1-4])$/.exec(zh)
  if (nth !== null) return at((numberOf(nth[1] ?? '') ?? 0) - 1)
  const word = /^(?:the )?(first|second|third|fourth)(?: one)?$/.exec(en)?.[1]
  if (word !== undefined) return at((EN_ORDINALS[word] ?? 0) - 1)
  const only = (match: (option: { label: string; detail?: string }) => boolean): number | null => {
    const hits = options.flatMap((option, index) => (match(option) ? [index] : []))
    return hits.length === 1 ? hits[0] ?? null : null
  }
  const exact = only(option => bare(option.label).toLowerCase() === zh)
  if (exact !== null) return exact
  const name = zh.replace(/^(?:选|是)/, '').replace(/(?:那个|那条|那一个|那一条)(?:吧)?$/, '')
  const hours = (option: { label: string; detail?: string }): number[] =>
    [...`${option.label} ${option.detail ?? ''}`.matchAll(/(\d{1,2}):\d{2}/g)].slice(0, 1).map(match => Number(match[1]))
  for (const [pattern, from, to] of PARTS) {
    if (pattern.test(name) || pattern.test(en)) return only(option => hours(option).some(hour => hour >= from && hour < to))
  }
  const clock = /^(\d{1,2}|[一二两三四五六七八九]|十[一二]?)点$/.exec(name)
  if (clock !== null) {
    const said = numberOf(clock[1] ?? '')
    return said === null ? null : only(option => hours(option).some(hour => hour === said || (said < 12 && hour === said + 12)))
  }
  // 只说了选项里的一截：两个字以上、只对上一个才算
  return name.length < 2 ? null : only(option => bare(`${option.label}${option.detail ?? ''}`).toLowerCase().includes(name))
}

const YES = /^(?:要|是|是的|对|嗯+|一起改|都改|改|改吧|顺延)$/
const NO = /^(?:不用了?|不要|不改|不用改|别改|不是)$/

/** 「截止要不要一起改」的回答：true 改，false 不改。 */
export function yesOrNo(text: string): boolean | null {
  const zh = bare(text)
  const en = plain(text)
  if (YES.test(zh) || commandOf(text) === 'confirm') return true
  if (NO.test(zh) || /^(?:no|nope|don'?t(?: change it)?|leave it|keep it)$/.test(en)) return false
  return null
}

const UNDO_YES = /^(?:(?:嗯|那|就|对|是的?|要|还是|仍然|都|全)*撤[回销掉]?(?:了|吧)?|要|是的?|对|嗯+)$/
const UNDO_NO = /^(?:那|就|先|都|还是)*(?:留[着下]?|保留|(?:别|不要?|不用)撤[回销掉]?)(?:了|吧)?$|^算了吧?$/
const UNDO_YES_EN = /^(?:yes )?(?:undo|undo (?:it|that|them|all|anyway|it anyway|them anyway)|still undo)$/
const UNDO_NO_EN = /^(?:(?:no )?(?:keep|leave)(?: it| them| that)?|(?:don'?t|do not) undo(?: it| them| that)?|never ?mind)$/

/** 「还是要撤回吗」的回答：true 撤，false 留着。这时的「撤回」是答应，「算了」是不撤。 */
export function undoOrKeep(text: string): boolean | null {
  const zh = bare(text)
  const en = plain(text)
  if (UNDO_NO.test(zh) || UNDO_NO_EN.test(en)) return false
  if (UNDO_YES.test(zh) || UNDO_YES_EN.test(en) || commandOf(text) === 'confirm') return true
  return yesOrNo(text) === false ? false : null
}

/** 「半小时」「一个半小时」「45 分钟」「an hour」→ 分钟。只认整句就是一个时长的；「到三点半」交给模型。 */
export function minutesOf(text: string): number | null {
  const zh = bare(text).replace(/^(?:大概|大约|差不多|就|要)+/, '').replace(/(?:吧|左右|差不多|就行|就够了?)+$/, '')
  const en = plain(text).replace(/^(?:about|around|maybe|roughly) /, '')
  if (/^半个?小时$/.test(zh) || /^(?:half an hour|a half hour|half hour)$/.test(en)) return 30
  if (/^一刻钟$/.test(zh)) return 15
  if (/^三刻钟$/.test(zh)) return 45
  if (/^(?:an|one) hour(?: and a half)$/.test(en)) return 90
  if (/^an hour$/.test(en)) return 60
  const half = new RegExp(`^(${NUMBER})个半(?:小时|钟头)$`).exec(zh)
  if (half !== null) return valid((numberOf(half[1] ?? '') ?? 0) * 60 + 30)
  const hours = new RegExp(`^(\\d{1,2}(?:\\.\\d)?|${NUMBER})个?(?:小时|钟头)$`).exec(text.replace(/[\s，,。！!~～、]+/g, '').replace(/^(?:大概|大约|差不多|就|要)+/, '').replace(/(?:吧|左右|就行)+$/, ''))
    ?? /^(\d{1,2}(?:\.\d)?) ?(?:h|hours?|hrs?)$/.exec(en)
  if (hours !== null) return valid((/^[\d.]+$/.test(hours[1] ?? '') ? Number(hours[1]) : numberOf(hours[1] ?? '') ?? 0) * 60)
  const minutes = /^(\d{1,3})分钟?$/.exec(zh) ?? /^(\d{1,3}) ?(?:m|mins?|minutes?)$/.exec(en)
  if (minutes !== null) return valid(Number(minutes[1]))
  const spelled = /^(十|[二三四五]十)(五)?分钟$/.exec(zh)
  if (spelled === null) return null
  const tens = spelled[1] === '十' ? 1 : DIGITS[(spelled[1] ?? '')[0] ?? ''] ?? 0
  return valid(tens * 10 + (spelled[2] === undefined ? 0 : 5))
}

function valid(minutes: number): number | null {
  return Number.isInteger(minutes) && minutes > 0 && minutes <= 1440 ? minutes : null
}

// ───────────────────────────── 同意 ─────────────────────────────

/** 「其他可以」。 */
const REST_OK = /^(?:其他|其余|别的|剩下的?|另外的?|其它|剩余)(?:几条|的)?(?:都|就)?(?:可以|没问题|照写|写入|好的?|行|ok|没意见)(?:了|的)?$/i
const REST_OK_EN = /^(?:and |but )?(?:the )?(?:rest|others|other ones|everything else)(?: is| are|'s|'re)? (?:ok(?:ay)?|fine|good)$/
/** 「改完就写入」。 */
const THEN_WRITE = /^(?:改完|然后)(?:就|直接)*(?:写入|写吧|可以写了)$|^直接写入?吧?$/
const THEN_WRITE_EN = /^(?:then|and) (?:go ahead|write it|write them|save it)$/

/** 一句话拆成几截：「第 1 条改到五点，其他可以」是两截。 */
function piecesOf(text: string): string[] {
  return text.split(/[，,；;。\n！!]+|(?<=\S)\.(?=\s|$)/).map(piece => piece.trim()).filter(piece => piece !== '')
}

/** 这一截是「其他可以」「改完就写入」「只写 1 和 3」。 */
function agreesIn(piece: string): boolean {
  const zh = bare(piece)
  const en = plain(piece)
  return REST_OK.test(zh) || REST_OK_EN.test(en) || THEN_WRITE.test(zh) || THEN_WRITE_EN.test(en) || Array.isArray(onlyOf(piece, -1))
}

/**
 * 这句话里有没有同意写的说法。模型说「用户同意了」（approved）时用它再核对一遍，两边都认才直接写。
 * 有「先别写」「不可以」就不算；「可以，第 1 条改成五点」是先应一声再提修改，也不算：改完要给用户再看一眼。
 */
export function consentIn(text: string): boolean {
  const pieces = piecesOf(text)
  if (pieces.some(piece => commandOf(piece) === 'hold' || /[?？]|别写|不要写|不写|不可以|不行|don'?t|do not|not yet/i.test(piece))) return false
  const last = pieces.at(-1)
  if (last === undefined) return false
  return commandOf(last) === 'confirm' || pieces.some(agreesIn)
}

/** 「只写 1 和 3」在哪几截：编号之间也会用逗号隔开，所以连着的几截合起来试，取最长的；说了两遍以后一遍为准。 */
function splitOnly(text: string): { only: number[] | null; rest: string[] } {
  const pieces = piecesOf(text)
  for (let from = pieces.length - 1; from >= 0; from--) {
    for (let to = pieces.length; to > from; to--) {
      const only = onlyOf(pieces.slice(from, to).join(', '), -1)
      if (Array.isArray(only)) return { only, rest: [...pieces.slice(0, from), ...pieces.slice(to)] }
    }
  }
  return { only: null, rest: pieces }
}

/** 原话里说了只写哪几条；没说是 null。 */
export function onlyIn(text: string): number[] | null {
  return splitOnly(text).only
}

const KEEPS = new RegExp(`^${NUMBERS}(?:都|也|就|保持)*(?:不变|不用改|照旧|没问题|可以)(?:了|的)?$`)
const NO_CHANGE = /(?:不用|不必|无需|没有?(?:什么)?(?:需?要)?)再?改(?:的|了|动)?/g
const CHANGE = /[改换挪删延缩加减]|推迟|提前|往[前后]|去掉|不要|不对|不是|取消/
const CHANGE_EN = /\b(?:change|move|make|rename|push|shift|extend|shorten|remove|drop|delete|add|wrong|earlier|later|instead)\b/

/**
 * 说了不对、要改、不要的是哪几条：点了名的都算（「只写 1 和 3」里的编号不算）。它们在新的一版里总得变了或者没了，
 * 原样还在就是模型漏了。预览里只有一条时不会点名，看这句话里有没有要改的说法，「直接写入」不算。
 */
export function pointedItems(text: string, items: ReadonlyArray<{ n: number; title: string }>): Set<number> {
  // 「第 1 条不变，第 2 条改到五点」：说了不变的那条不用变
  const rest = splitOnly(text).rest.filter(piece => !KEEPS.test(piece.replace(/\s+/g, '')))
  const pointed = explicitItems(rest.join('\n'), items)
  const asks = (piece: string): boolean => !agreesIn(piece) && (CHANGE.test(piece.replace(NO_CHANGE, '')) || CHANGE_EN.test(piece.toLowerCase()))
  if (items.length === 1 && rest.some(asks)) for (const x of items) pointed.add(x.n)
  return pointed
}
