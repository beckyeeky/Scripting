# Pix-Scripting Android 1.8.14.4-alpha.9

修复 Android 17（API 37）设备阅读在线小说时，内嵌插图在「插图加载中…」后消失成空白且无报错卡片的问题。

- **虚拟域名与响应头加固**：`PixWebViewManager` 将本地基址与代理域名由 `.local` 切换为 `https://appassets.androidplatform.net/`，`loadDataWithBaseURL` 将 `historyUrl` 设为 `docUrl`；`allowedImageRoots` 补充 `applicationContext` 目录；本地代理响应补充 `Content-Type`、`Content-Length`、`Access-Control-Allow-Origin: *`、`Cross-Origin-Resource-Policy: cross-origin` 与 `X-Content-Type-Options: nosniff`，并显式开启 `loadsImagesAutomatically` 与关闭 `blockNetworkImage`。
- **两级插图加载与零网络兜底回退**：新增 `window.applyNovelImage`，在 `onload` 且 `naturalWidth > 0 && naturalHeight > 0` 前始终保留占位提示；若代理请求失败、返回零尺寸或 2500ms 超时，自动通过 `__PixAndroidWebBridge.readLocalImageDataUrl` 从沙盒直接读取并显示（16 MiB 上限 + 魔数 MIME 校验），仅两级均失败时才显示「点击重试」卡片。
- **竖排尺寸与布局塌陷自愈**：修复竖排 `.image-block` 继承 `vertical-rl` 导致 flex 图片宽高塌陷的问题，并增加 `requestAnimationFrame` `0x0` 布局自愈与 `NOVEL_IMAGE_DIAG` 诊断事件，便于在诊断导出中定位设备侧行为。
- **预览频道说明**：本版沿用预览频道签名与包名 `com.pixscripting.preview`，构建号为 `9`。使用 Obtainium 时请开启预发布检查。

桌面自动化回归（`npm --prefix apps/android run typecheck`、Android 142 项测试、`bundle:check`、`syntax-check`）已通过；真机（Android 17）针对小说 `29298362` 的横排/竖排插图显示待安装本版实测。
