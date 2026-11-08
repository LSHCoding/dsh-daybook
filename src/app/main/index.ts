// 小程序主进程入口（S4 实现）。
import { app } from 'electron'

app.whenReady().then(() => {
  app.quit()
}).catch(() => {
  app.exit(1)
})
