# Pix-Scripting Android 1.8.14.4-alpha.8

修复 Android 端小说内嵌插图（`[uploadedimage:]` 与 `[pixivimage:]`）加载失败及永久卡在占位符的问题。

- **本地沙盒流式图片代理与代际隔离**：`PixWebViewManager` 通过 `shouldInterceptRequest` 拦截本地沙盒图片并校验文件魔数 MIME 后直接流式返回，移除原先经 JS Bridge 传入 WebView 的数 MB Base64 往返；文档按代际隔离 URL，防止旧页完成回调提前冲刷补丁。
- **元信息补全、多级降级与并发下载**：合并 `detail` 与 `viewer` 的内嵌插图字典，离线打开或字典缺失时单飞懒加载 `novelViewerData` 补全；支持多级分辨率 URL 降级回退、兼容 `novel_image_id` 数字/字符串 ID，并以 `-1000` 高优先级 3 并发下载。
- **错误上报与重试交互**：新增错误诊断记录、`onerror` 自动清缓存重试以及网页内点击重试按钮（支持竖排样式，且不触发 HUD 或误跳插画页）。
- **预览频道说明**：本版沿用预览频道签名与包名 `com.pixscripting.preview`，构建号为 `8`。使用 Obtainium 时请开启预发布检查。

桌面自动化回归（`npm --prefix apps/android run typecheck`、Android 141 项测试、`bundle:check`）已通过；真机上带 `[uploadedimage:]` / `[pixivimage:]` 小说、离线插图显示、竖排插图与点击重试交互待设备验收。
