// 程序直接听得懂的整句（V0.1.9）：范围宁小勿大。每一组都有「不能认」的反例：认错一句确认就是一次误写入。

import { describe, expect, it } from 'vitest'
import {
  commandOf, consentIn, minutesOf, namedItems, onlyIn, onlyOf, pickOption, pointedItems, pointsAtItem, undoOneOf, undoOrKeep, yesOrNo,
} from '../../../../src/app/main/domain/talks/phrases.ts'

describe('整句', () => {
  it.each([
    ['confirm', ['确认', '确认写入', '可以', '可以啊', '好的呀', '好', '行', '没问题', '写吧', '写入。', '嗯，可以', '就这样', 'OK', 'ok!', 'Go ahead', 'Looks good, thanks', 'yes please']],
    ['drop', ['算了', '算了吧', '不要了', '先不写', 'never mind', 'cancel']],
    ['undo', ['撤回', '撤销', 'undo', 'Undo that.']],
    ['hold', ['先别写', '先别写入', '先不要写', '等一下', 'wait', 'not yet', 'don’t write it yet']],
    [null, [
      '可以？', '可以吗', '不可以', '可以把第 2 条改到五点吗', '好像不太对', '好难', '行程改一下', '写入 2 条', '确认一下时间', '算了一下账', '不要了第 2 条', '撤回第 2 条',
      '写引言', '写', 'ok but move it', 'write the report', 'undo item 2', '等一下开会', 'cancel the meeting', '',
    ]],
  ] as const)('%s', (command, texts) => {
    for (const text of texts) expect(commandOf(text), text).toBe(command)
  })
})

describe('只写其中几条', () => {
  it('说得清的认，照着按钮念是全部，含糊的不认', () => {
    expect(onlyOf('只写 1 和 3', 3)).toEqual([1, 3])
    expect(onlyOf('就写入第 2 条', 3)).toEqual([2])
    expect(onlyOf('先写第一条和第三条吧', 3)).toEqual([1, 3])
    expect(onlyOf('只写第十二条', 12)).toEqual([12])
    expect(onlyOf('write only the first', 3)).toBeNull()
    expect(onlyOf('only 1 and 3', 3)).toEqual([1, 3])
    expect(onlyOf('just write items 1, 2 and 3', 3)).toEqual([1, 2, 3])
    expect(onlyOf('写入 2 条', 2)).toBe('all')
    for (const text of ['写入 2 条', '只写 2 条', '写入 3', '只写标题', '只写 1 和 3，第 2 条改成五点', '写 3 小时', 'only 3 hours']) expect(onlyOf(text, 3), text).toBeNull()
  })
})

describe('指着某一条', () => {
  it('撤哪一条、开头就说第几条', () => {
    expect(undoOneOf('撤回第 2 条')).toEqual({ n: 2 })
    expect(undoOneOf('undo #2')).toEqual({ n: 2 })
    expect(undoOneOf('撤掉刚才改图那条')).toEqual({ name: '改图' })
    expect(undoOneOf('把刚才写的那条撤掉')).toEqual({ name: '' })
    expect(undoOneOf('撤回')).toBeNull()
    expect(undoOneOf('把会议撤掉')).toBeNull()
    expect(pointsAtItem('第 2 条改成休息')).toBe(true)
    expect(pointsAtItem('去掉第二条')).toBe(true)
    expect(pointsAtItem('move item 2 to 5pm')).toBe(false)
    expect(pointsAtItem('第二次组会改到五点')).toBe(false)
  })
})

describe('选项的回答', () => {
  const options = [{ label: '开周会', detail: '12-23 10:00–11:00' }, { label: '开周会', detail: '12-23 14:00–15:00' }, { label: '写周报', detail: '未安排' }]

  it('字母、第几个、时段、选项上的字；对上不止一个就不认', () => {
    for (const text of ['b', 'B', '第二个', '选第2个', '2', 'the second one', '下午那个', '14点那个', '两点那个']) expect(pickOption(text, options), text).toBe(1)
    expect(pickOption('写周报', options)).toBe(2)
    expect(pickOption('周报那个', options)).toBe(2)
    expect(pickOption('上午那个', options)).toBe(0)
    for (const text of ['开周会', '周会', '第五个', 'e', '晚上那个', '都不是', '下午两点开会', '写']) expect(pickOption(text, options), text).toBeNull()
  })

  it('截止要不要一起改', () => {
    for (const text of ['可以', '要', '一起改', '是的', 'yes']) expect(yesOrNo(text), text).toBe(true)
    for (const text of ['不改', '不用', '不要', 'no', 'leave it']) expect(yesOrNo(text), text).toBe(false)
    for (const text of ['改到周五', '不要第 2 条', '要不改到周五']) expect(yesOrNo(text), text).toBeNull()
  })

  it('还是要撤回吗：按钮上的字、再说一次「撤回」都算回答；「算了」是不撤', () => {
    for (const text of ['仍然撤回', '撤回', '撤', '撤吧', '还是撤回吧', '要', '嗯', '是的，撤掉', '可以', 'Undo anyway', 'undo', 'yes']) expect(undoOrKeep(text), text).toBe(true)
    for (const text of ['留着', '留着吧', '先留着', '不撤了', '别撤回', '不用撤', '不用', '算了', 'Keep it', 'don’t undo', 'no']) expect(undoOrKeep(text), text).toBe(false)
    for (const text of ['撤回第 2 条', '不要了', '改', '撤回改图那条', '留到明天', '撤展去看一下', 'undo item 2']) expect(undoOrKeep(text), text).toBeNull()
  })

  it('多久', () => {
    const cases: Array<[string, number]> = [
      ['半小时', 30], ['大概半个小时吧', 30], ['一小时', 60], ['1 个小时', 60], ['一个半小时', 90], ['两小时左右', 120], ['1.5 小时', 90], ['45 分钟', 45], ['四十五分钟', 45],
      ['十分钟', 10], ['一刻钟', 15], ['half an hour', 30], ['an hour', 60], ['an hour and a half', 90], ['90 min', 90], ['2h', 120],
    ]
    for (const [text, minutes] of cases) expect(minutesOf(text), text).toBe(minutes)
    for (const text of ['到三点半', '半天', '半小时后', '一小时够吗', '25 小时', '0 分钟', '2', '推迟半小时']) expect(minutesOf(text), text).toBeNull()
  })
})

describe('点了名的是哪几条', () => {
  const items = [{ n: 1, title: '写摘要' }, { n: 2, title: '改图' }, { n: 4, title: '看文献' }]

  it('编号、最后一条、照着标题说的；时间和数量不当编号', () => {
    const cases: Array<[string, number[]]> = [
      ['第 1 条标题改成 重写，其他可以', [1]], ['第一条和第二个都推迟半小时，其余照写', [1, 2]], ['1 不要了，其余照写', [1]], ['1、2 去掉，其他可以', [1, 2]],
      ['改图那条挪到八点，其他可以', [2]], ['最后一条不要，其他可以', [4]], ['move 2 to 5pm, the rest is fine', [2]], ['Change items 1 and 4. Go ahead.', [1, 4]],
      ['the first one to noon, the rest is fine', [1]], ['其他可以', []], ['再加一条三点取快递，其他可以', []], ['都推迟 2 小时，其他可以', []],
    ]
    for (const [text, numbers] of cases) expect([...namedItems(text, items)].sort(), text).toEqual(numbers)
  })

  it('预览里只有一条：说的就是它', () => {
    expect([...namedItems('改成五点，然后写入', [{ n: 3, title: '改图' }])]).toEqual([3])
  })
})

describe('说了要改、不要的是哪几条，说了只写哪几条', () => {
  const items = [{ n: 1, title: '写摘要' }, { n: 2, title: '改图' }, { n: 3, title: '写结论' }]

  it('「只写 1 和 3」里的编号、说了不变的不算要改；编号之间用逗号隔开也认得全', () => {
    const cases: Array<[string, number[], number[] | null]> = [
      ['第 1 条改到五点，其他可以', [1], null], ['其他可以，第 2 条不对', [2], null], ['改图不要了，其他可以', [2], null],
      ['第 3 条标题改成 重写，只写第 1 条和第 3 条', [3], [1, 3]], ['只写 1，3，第 3 条改到五点', [3], [1, 3]], ['先写第 1 条吧', [], [1]],
      ['第 1 条不变，第 2 条改到五点，其他可以', [2], null], ['rename item 3, only write 1, and 3', [3], [1, 3]], ['其他可以', [], null],
    ]
    for (const [text, pointed, only] of cases) {
      expect([...pointedItems(text, items)].sort(), text).toEqual(pointed)
      expect(onlyIn(text), text).toEqual(only)
    }
  })

  it('预览里只有一条：有要改的说法才算', () => {
    const one = [{ n: 1, title: '开会' }]
    for (const text of ['改到五点，然后写入', '时间不对，确认', 'move it to 5pm, then go ahead']) expect([...pointedItems(text, one)], text).toEqual([1])
    for (const text of ['直接写入', '不用改了，直接写入', '挺好的，确认', '改完就写入']) expect([...pointedItems(text, one)], text).toEqual([])
  })
})

describe('这句话里有没有同意写的说法', () => {
  it('明说了的算；先应一声再提修改、有问号、有「先别写」的不算', () => {
    for (const text of [
      '第 3 条标题改成 重写摘要，其他可以', '1 不要了，其余照写', '第二条改成休息\n确认', '只写 1 和 3', '改成五点，然后写入', 'move 2 to 5pm, the rest is fine', 'Rename item 3. Go ahead.',
    ]) expect(consentIn(text), text).toBe(true)
    for (const text of [
      '第 1 条推迟半小时', '可以，第 1 条改到五点', '其他可以吗？', '第 1 条改到五点，先别写', '其他可以，不过先别写', '不可以', '写入方式改成日常', '帮我写摘要', 'ok, move it to 5pm', '',
    ]) expect(consentIn(text), text).toBe(false)
  })
})
