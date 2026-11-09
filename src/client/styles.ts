// 配置页和范围芯片的样式。改编自 dsh-promptx 的 src/client/styles.ts（同一维护者，MIT）；那份样式的尺寸、间距、发丝线和配色
// 照 dsh 自己的设置表单和控件改写，来源：DeepSeek Harness 0.2.2-rc.1（https://github.com/deepseek-ai/deepseek-harness，MIT，
// 许可全文见 THIRD_PARTY_NOTICES.md）的 packages/client/ui-primitives/src/ 下 settings-form/SettingsForm、settings-form/fields、
// Button、StateDot 的 .module.css，以及 ui-plugin-manager 详情页的分区标题。改动只有类名、状态图标和芯片。
//
// 为什么不直接用 dsh 的控件：AGENTS.md 不允许把 dsh 的 Client 包当模块 require（它们会不经通知地变更），
// 所以按 dsh 插件开发的建议把结构和 CSS 抄进来，类名一律换成 daybook- 前缀，避免和 dsh、其他插件撞名。
// 颜色只用 dsh 的主题变量（--dsw-alias-*），明暗切换由 dsh 的主题负责；不写字面颜色值（AGENTS.md「代码分层」）。
// 样式里的 CSS 变量只用 --dsw-alias-*；圆角和焦点环宽度直接写 dsh 的取值（--dsw-radius-md 12px、--dsw-radius-sm 8px、
// --dsw-focus-ring-width 2px），不引用这些非 alias 的变量。
// 样式随组件渲染成一个 <style> 元素，不往 document.head 里插东西，组件卸载时一起移除（AGENTS.md：不改自己组件以外的 DOM）。

export const CONFIG_PAGE_CSS = `
.daybook-config {
  display: flex;
  flex-direction: column;
  min-width: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}

.daybook-section {
  display: flex;
  flex-direction: column;
}

.daybook-section + .daybook-section {
  margin-top: 32px;
}

.daybook-section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}

.daybook-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 0;
}

.daybook-field + .daybook-field {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}

.daybook-field-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-height: 28px;
}

.daybook-label {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}

.daybook-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.daybook-control-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.daybook-input {
  box-sizing: border-box;
  flex: 1;
  min-width: 0;
  width: 100%;
  height: 34px;
  padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-3);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}

.daybook-input::placeholder {
  color: var(--dsw-alias-label-tertiary);
}

.daybook-input:focus-visible {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary);
}

.daybook-input:disabled {
  color: var(--dsw-alias-label-tertiary);
  cursor: default;
}

.daybook-input[aria-invalid='true'] {
  border-color: var(--dsw-alias-state-error-primary);
}

.daybook-select-wrap {
  position: relative;
  display: flex;
  min-width: 0;
}

.daybook-select {
  appearance: none;
  padding-right: 32px;
  cursor: pointer;
}

@media (hover: hover) {
  .daybook-select:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

/* 下拉箭头用两条边框画，颜色跟主题变量走，不用带字面颜色的图片。 */
.daybook-select-wrap::after {
  content: '';
  position: absolute;
  top: 50%;
  right: 14px;
  width: 6px;
  height: 6px;
  margin-top: -5px;
  border-right: 1.5px solid var(--dsw-alias-label-tertiary);
  border-bottom: 1.5px solid var(--dsw-alias-label-tertiary);
  transform: rotate(45deg);
  pointer-events: none;
}

.daybook-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}

.daybook-error {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-state-error-primary);
  overflow-wrap: anywhere;
}

.daybook-warning {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-state-warn-label);
  overflow-wrap: anywhere;
}

.daybook-status-line {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

/* 运行时的状态行可以由脚本聚焦（确认删除后焦点放在这里）：鼠标点到它时不画焦点环，键盘用户要看得出焦点在哪里。 */
.daybook-status-line:focus {
  outline: none;
}

.daybook-status-line:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
  border-radius: 8px;
}

.daybook-status-name {
  flex: none;
  min-width: 96px;
  color: var(--dsw-alias-label-secondary);
}

.daybook-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.daybook-notice {
  margin: 0;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--dsw-alias-bg-module-platform);
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}

.daybook-notice[data-tone='error'] {
  color: var(--dsw-alias-state-error-primary);
}

.daybook-notice[data-tone='warning'] {
  color: var(--dsw-alias-state-warn-label);
}

.daybook-notice + .daybook-section,
.daybook-config > .daybook-notice + .daybook-notice {
  margin-top: 12px;
}

.daybook-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--dsw-alias-bg-module-platform);
}

.daybook-panel p {
  margin: 0;
}

.daybook-button {
  box-sizing: border-box;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border: 0.5px solid transparent;
  border-radius: 8px;
  background: transparent;
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  cursor: pointer;
}

@media (hover: hover) {
  .daybook-button:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.daybook-button:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}

.daybook-button[data-tone='danger'] {
  color: var(--dsw-alias-state-error-primary);
}

.daybook-button:disabled {
  opacity: 0.45;
  cursor: default;
}

.daybook-button:focus-visible,
.daybook-save:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}

.daybook-icon {
  flex: none;
  color: var(--dsw-alias-state-idle-primary);
}

.daybook-icon[data-tone='ok'] {
  color: var(--dsw-alias-state-success-primary);
}

.daybook-icon[data-tone='warning'] {
  color: var(--dsw-alias-state-warn-primary);
}

.daybook-icon[data-tone='error'] {
  color: var(--dsw-alias-state-error-primary);
}

.daybook-icon[data-tone='ongoing'] {
  color: var(--dsw-alias-label-tertiary);
  animation: daybook-pulse 1.5s ease-in-out infinite;
}

.daybook-icon-fill {
  fill: currentColor;
}

.daybook-icon-ring {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
}

.daybook-icon-mark {
  fill: none;
  stroke: var(--dsw-alias-label-primary-foreground);
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

@keyframes daybook-pulse {
  50% { opacity: 0.3; }
}

.daybook-progress {
  position: relative;
  height: 4px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l2);
  overflow: hidden;
}

.daybook-progress-bar {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  border-radius: inherit;
  background: var(--dsw-alias-brand-primary);
  transition: width 200ms ease;
}

.daybook-progress[data-indeterminate] .daybook-progress-bar {
  width: 30%;
  animation: daybook-indeterminate 1.2s ease-in-out infinite;
}

@keyframes daybook-indeterminate {
  from { left: -30%; }
  to { left: 100%; }
}

@media (prefers-reduced-motion: reduce) {
  .daybook-icon[data-tone='ongoing'],
  .daybook-progress[data-indeterminate] .daybook-progress-bar {
    animation: none;
  }

  .daybook-progress-bar {
    transition: none;
  }
}

.daybook-footnote {
  margin: 12px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}

.daybook-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 16px;
}

.daybook-footer-notice {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-state-error-primary);
}

.daybook-save {
  appearance: none;
  flex: none;
  border: 1px solid transparent;
  border-radius: 12px;
  padding: 5px 14px;
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  background: var(--dsw-alias-label-primary);
  color: var(--dsw-alias-bg-layer-3);
  cursor: pointer;
}

.daybook-save:disabled {
  opacity: 0.45;
  cursor: default;
}
`

/**
 * 输入框下方的范围芯片（5.12）。'conversation.composer.dock' 在输入卡片下方给插件留了位置；
 * 芯片只占一行，文字过长时省略，「查看范围」始终可见。
 */
export const SCOPE_CHIP_CSS = `
.daybook-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  padding: 2px 4px 2px 10px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  font-size: 12px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.daybook-chip-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.daybook-chip-separator {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}

.daybook-chip-link {
  appearance: none;
  flex: none;
  padding: 0 6px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  font: inherit;
  color: var(--dsw-alias-state-business-primary);
  cursor: pointer;
}

@media (hover: hover) {
  .daybook-chip-link:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.daybook-chip-link:disabled {
  opacity: 0.45;
  cursor: default;
}

.daybook-chip-link:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}

.daybook-chip-error {
  flex: none;
  padding-right: 6px;
  color: var(--dsw-alias-state-error-primary);
}
`
