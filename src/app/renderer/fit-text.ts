// 周视图、3 天视图的框内文字：所有框从同一个字号起，放不下才缩小；框够高时开始时间另起一行；短框补到能写下一行。
// 结果直接写成元素的内联样式和 data-stack、data-tight，React 不认识这些属性，重算前要自己清掉上次写的。

const MIN_FONT_PX = 10
const FONT_STEP_PX = 0.5
/** 收紧（data-tight）后 10px 字的行高，和 screens.css 的 1.1 倍一致。 */
const TIGHT_LINE_PX = 11
/** 短框最多补到这么高；补完仍不到 SHORT_MIN_PX 的写不下字，只留颜色。 */
const SHORT_PX = 12
const SHORT_MIN_PX = 8
/** 计划块之间留的空隙（块画得比时段矮 2px）。 */
const BLOCK_GAP_PX = 2

function titleOf(box: HTMLElement): HTMLElement | null {
  return box.querySelector<HTMLElement>('.db-block-title, .db-trace-title')
}

/** 给一列里的计划块和专注块定字号、补短框的高度。「+N」没有标题，只当作不能压到的框。 */
export function fitColumn(column: HTMLElement, maxFont: number): void {
  const boxes = [...column.querySelectorAll<HTMLElement>('.db-block, .db-trace')]
  for (const box of boxes) {
    box.style.minHeight = ''
    delete box.dataset.stack
    delete box.dataset.tight
    titleOf(box)?.removeAttribute('style')
    box.querySelector('.db-block-time')?.removeAttribute('style')
  }
  growShort(boxes, [...column.querySelectorAll('.db-trace-pause, .db-trace-gap')])
  for (const box of boxes) {
    const title = titleOf(box)
    if (title !== null && box.dataset.tiny === undefined) fitBox(box, title, maxFont)
  }
}

/** marks 是暂停段和待核对的空心段：画在专注块上面，补高时同样不能伸进去，否则标题被它们盖住。 */
function growShort(boxes: readonly HTMLElement[], marks: readonly Element[]): void {
  if (!boxes.some(box => box.dataset.tiny !== undefined)) return
  // 位置一次量完再写：补高只会往下长，不影响别的框的上边缘
  const rects = [...boxes, ...marks].map(box => box.getBoundingClientRect())
  boxes.forEach((box, index) => {
    const rect = rects[index]
    if (box.dataset.tiny === undefined || rect === undefined) return
    let room = SHORT_PX
    rects.forEach((other, at) => {
      if (other.top <= rect.top || other.left >= rect.right || other.right <= rect.left) return
      const bothPlans = box.classList.contains('db-block') && boxes[at]?.classList.contains('db-block')
      const gap = other.top - rect.top
      // 满 10 分钟（8px）就写字：写不下时连计划块之间的空隙也用上
      room = Math.min(room, bothPlans ? Math.max(gap - BLOCK_GAP_PX, Math.min(gap, SHORT_MIN_PX)) : gap)
    })
    if (room > rect.height) box.style.minHeight = `${room}px`
    const title = titleOf(box)
    // 取整再比：10 分钟的专注正好 8px，浮点误差会让它差一点点
    if (title !== null && Math.round(Math.max(rect.height, room)) < SHORT_MIN_PX) title.style.display = 'none'
  })
}

function fitBox(box: HTMLElement, title: HTMLElement, maxFont: number): void {
  const css = getComputedStyle(box)
  const room = box.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom)
  const time = box.querySelector<HTMLElement>('.db-block-time')
  // 高度量 offsetHeight：行距收紧后字体自身的高度会超出行框，scrollHeight 会多算
  const fits = (): boolean => title.offsetHeight <= room && title.scrollWidth <= title.clientWidth
  /** 按当前字号试「时间另起一行」，放不下就还原。 */
  const tryStack = (): boolean => {
    if (time === null) return false
    const wrap = title.style.overflowWrap
    // 不为了另起一行去拆英文词
    title.style.overflowWrap = ''
    box.dataset.stack = ''
    if (fits()) return true
    delete box.dataset.stack
    title.style.overflowWrap = wrap
    return false
  }
  const tryFonts = (): boolean => {
    // 默认的 overflow-wrap: normal 下，放不进一行的英文词会横向溢出，scrollWidth 变大，由此知道这个字号会拆词
    title.style.overflowWrap = ''
    for (let size = maxFont; size >= MIN_FONT_PX; size -= FONT_STEP_PX) {
      title.style.fontSize = `${size}px`
      if (fits()) return true
    }
    title.style.overflowWrap = 'anywhere'
    // 拆了词还横向溢出的只有时间（nowrap）：当作放不下，下面会先收起时间
    return fits()
  }
  // 时间另起一行只试两档：起始字号，和时间跟在标题后面时得到的字号（放不下时停在 10px，收起时间之前再试一次）。
  // 中间的档会为了大半号字把标题多折一行
  title.style.fontSize = `${maxFont}px`
  if (tryStack()) return
  const inline = tryFonts()
  if (tryStack() || inline) return
  if (time !== null) time.style.display = 'none'
  if (tryFonts()) return
  // 出「…」之前先去掉上下内边距、收紧行距：半小时的框（22px）能多写一行，45 分钟的也是
  box.dataset.tight = ''
  if (title.offsetHeight <= box.clientHeight) return
  // 截断时才换成 -webkit-box：量的时候用普通块，scrollWidth 才可靠
  title.style.display = '-webkit-box'
  title.style.webkitLineClamp = String(Math.max(1, Math.floor(box.clientHeight / TIGHT_LINE_PX)))
}
