# 架构与关键数据流

本文描述当前源码实现，非目标架构；进度和验收状态见 [handoff.md](../handoff.md)，协作规则见 [AGENTS.md](../AGENTS.md)。

## 运行边界

- 主程序运行于 Scripting App，使用 TypeScript/TSX 与 `scripting` 原生 UI/API。`scripting` 由宿主提供，不是根目录 npm 运行依赖。
- 根目录 Node 工具链只负责回归测试；唯一开发依赖为 TypeScript `5.9.3`。没有独立后端、Web 服务或项目级 TypeScript 编译配置。
- 阅读器把正文渲染为内嵌 WebView 内容；它是原生脚本的一部分，不是移植来的 Web/PWA 应用。
- 发布脚本将 `Pix-Scripting/` 原样压缩为 `.scripting` ZIP 包，不执行 TS 编译。修改入口和原生 API 时需单独考虑宿主行为。

## 模块职责

下列代码路径均相对 `Pix-Scripting/`。

| 模块/路径 | 职责与边界 |
| --- | --- |
| `script.json`、`src/config.ts` | 元数据、更新地址、版本回退与请求配置 |
| `index.tsx`、`src/bootstrap.ts` | 启动存储/服务、路由种子、前后台与最小化恢复、关闭时资源清理 |
| `home_screen_default_ui.tsx` | Scripting 首页入口，复用根 UI/初始化，有自身 Tab 与恢复事件处理 |
| `widget.tsx`、`app_intents.tsx`、`live_activity.tsx` | 桌面画框小组件、收藏/切图及下载控制意图、下载实时活动 UI |
| `src/ui/` | 根视图、导航与 iPad 双栏、列表、详情、阅读、设置、操作反馈；公共外观在 `components/`，环境光在 `ambient/` |
| `src/api/auth.ts`、`session.ts`、`client.ts`、`pixiv.ts` | PKCE/Keychain 凭证、会话代次与刷新、请求节流/来源控制、Pixiv 业务接口 |
| `src/api/aiService.ts`、`aiAdapters/` | AI 提示词、翻译校验与上下文生成；协议分发、流式解析及模型思考参数适配 |
| `src/store/` | 设置、历史、收藏/屏蔽、缓存、阅读进度、账号状态、翻译会话与安全文件写入；小说离线书库 `novelOfflineLibrary.ts`、离线插图 `novelOfflineImages.ts`、系列离线 `novelSeriesOffline.ts`、锚点 `novelAnchor.ts`、目录/检索 `novelOutline.ts`/`novelSearch.ts`、译文台账 `novelTranslationLedger.ts` |
| `src/ui/novelReaderRuntime.ts`、`novelOfflineCapture.ts`、`NovelOutlineSearchSheet.tsx` | 阅读器注入运行时（锚点协议/命中高亮）、正文插图离线任务适配、目录与检索面板 |
| `src/downloader/` | 任务管理、暂停/恢复/取消、进度、文件目录、单篇/系列与 EPUB/CBZ/TXT 等导出 |
| `src/image/`、`src/ugoira/`、`src/platform/` | 图片加载/颜色、动图转换、触觉与 Pro 能力适配 |

现有依赖不是完全单向：`downloader/seriesDownloader.ts` 与 `ui/useNovelTranslation.ts` 都引用 `ui/NovelReader.tsx` 的 `parseNovelToChunks`。`store/novelExport.ts` 负责译文源文本重建与完整性判断，文件输出由 downloader 完成。后续调整解析位置时必须同时检查阅读、翻译和导出调用方。

## 关键数据流

### 启动、浏览与账号

`index.tsx → bootstrapStorage/startBackgroundServices → ui/appRoot.tsx → 登录或主导航`。

页面通过 `session.call → api/pixiv → api/client` 访问 Pixiv；凭证由 `auth.ts` 存放 Keychain，Session 用会话代次隔离 token 刷新。账号变化清理账号状态缓存；主入口在有效 UID 变化或模型配置变化时丢弃小说翻译内存会话。URL/Widget 路由经 `routeNavigation` 分发；后台服务包括历史同步和 Widget 数据池预热。

### 小说翻译与原位显示

Android 详情页通过阅读路由传递一次性的全文或梗概操作，阅读工具栏也能直接启动同一翻译会话。梗概操作只生成译名、简介与剧情摘要，全文操作可复用这些缓存后继续生成术语表和正文译文。应用返回前台时，会话恢复原操作范围。

`NovelDetail/NovelImmersiveReader/seriesView → useNovelTranslation → NovelReader.parseNovelToChunks → store/novelTranslation → api/aiService → 自定义 AI 协议适配器或 Scripting 原生助手`。

- 保留正文块 ID、章节与结构标记；会话先生成译名/简介/摘要，再整理术语，最后最多两个正文请求并发。
- 摘要/术语失败显示状态并允许继续正文；正文失败块仅三分重试一次（超时也重试；鉴权、限流、取消与过短块不拆），子段不递归拆分。
- 订阅快照更新详情页 `NovelTranslationStatus`（展开详情同时显示独立摘要/术语错误 `summaryError`/`glossaryError`）和阅读器；译文写回原正文块，可切换原文（含 `translation` 置空恢复），原始文本与阅读进度不被译文覆盖。竖排引擎 `NovelVerticalReaderView` 在 `loadHTML` 完成后重放缓存/离线插图并按 `novelId` 隔离图片缓存。沉浸阅读器使用自绘顶部栏提供翻译菜单、目录检索与版式控制，隐藏时同时关闭底栏与顶栏命中测试，离线提示横幅亦禁用命中并避让顶栏，不悬浮翻译状态卡片；`store/novelSearch.ts` 的 `resolveSearchableChunks` / `resolveOutlineTitle` 在译文模式下把本篇目录与检索语料同步切换为已完成且未失效的译文。
- 自定义模型可持久化；缓存按 UID、小说/系列、目标语言组织，并校验模型配置、正文、标题、简介与块内容指纹，内存复用还检查块布局。模型密钥不写入译文缓存。
- 原生助手无稳定模型标识，因此只复用当前会话。缓存写入失败保留内存结果并显示提示。
- 主入口在 App 后台或脚本最小化时暂停翻译；回到可见前台恢复先前运行的会话。取消通过 AbortController 和任务代次阻止迟到结果覆盖。

### 单篇与系列导出

单篇通过 `store/novelExport.ts` 判断译文完整性、重建源文本或生成纯文本；再交给 `downloader/epubExporter.ts`、`novelTextExporter.ts` 等输出。EPUB 行内排版通过 `formatNovelInlineXHtml` 与阅读器共享 `ui/novelInlineMarkup.ts` 解析器（保留 `[b:]`、`[i:]`、`[[emphasismark:]]`、注音与标准 `href` 链接）。

系列三个 UI 入口共用 `ui/novelSeriesDownload.ts → downloader/seriesDownloader.ts → DownloadTaskManager → epubExporter.ts → ShareSheet`。分页收集系列章节并按顺序获取正文；译文模式复用翻译会话/缓存，不自动启动翻译。缺少译名、必需简介或完整正文、正文请求失败、UID 中途变化时拒绝导出，并给出章节错误。原文模式保留既有容错行为：单章获取失败可记录后继续，不保证与译文模式同样严格。

### 持久化与跨进程

- `store/dataDirectory.ts` 集中定义数据路径：本地 Documents 保存缓存、系列映射、译文与按账号隔离的历史/进度。
- 历史、搜索记录与进度由 `historySync.ts` 同步到账号专属 iCloud 目录；浏览/搜索历史使用删除标记与分类清空水位线合并，单条删除标记按 30 天清理，重新搜索较新时可恢复。设置、屏蔽、阅读器配置、Pixivision 收藏使用各自云目录，iCloud 不可用时回退本地。
- `store/crossDeviceSync.ts` 聚合跨设备同步能力：统一调度历史/进度/搜索历史同步与设置、阅读器设置、屏蔽列表、Pixivision 收藏的 iCloud 热重载（在主入口恢复、Tab 切回及设置页「立即同步」触发），并提供无 iCloud 环境下的 JSON 同步数据包导出与增量合并导入（导出时剔除设备本地目录安全书签与路径，不含登录令牌与 AI 密钥）。
- Widget 数据池优先使用 App Group 共享目录，意图与主程序共享数据；下载意图通过 `downloader/TaskSignal.ts` 传递控制信号。
- 不应假设所有 store 都按账号隔离或都同步 iCloud；改动需核对具体模块路径与写入逻辑。

### 小说离线书库（v1.7.13.5）

- 路径：`store/dataDirectory.ts` 的 `pixivDataPath("NovelOffline", "users", <uid>)`，按账号隔离；正文 `episodes/<novelId>.json`（atomic 写入 + `.bak` 恢复）、索引 `index.json`（损坏时按磁盘重建）、系列清单 `series/<seriesId>.json`、插图字节 `images/<novelId>/<stableHash(chunkId)>.<ext>`。
- 落盘：`saveOfflineEpisode` 写正文与图片完整性状态；`saveOfflineImageFromFile` 把阅读器缓存里的字节**复制**进书库；`persistOfflineImages`（`novelOfflineImages.ts`）按注入的 `loadBytes` 批量复制并如实汇总 ok/missing/failed/skipped。
- 读取：`readOfflineEpisode`/`offlineReadResult` 只读磁盘；`offlineImagePathMap` 只返回 `status=ok` 且文件确实存在的块；阅读器（`NovelReader.tsx`、`NovelImmersiveReader.tsx`）取图时离线优先，并在网络取到字节时用 `completePendingOfflineImage` 补全待补块。
- 回退：详情接口失败时 `synthesizeOfflineNovelDetail` 用离线记录合成最小元数据并在 UI 标注「离线阅读」；沉浸阅读器内部换篇在网络上失败且该话已离线时改读离线正文并标注来源。
- 容量：`enforceOfflineLibraryCapacity` 按 `lastAccessAt` 淘汰正文与插图字节，只操作书库根目录（`isSafeLibraryPath` 守卫）；阅读进度与批注在 `History/` 下，物理隔离，不会随缓存清理删除。

### 译文台账与发送范围（v1.7.13.5）

`store/novelTranslationLedger.ts` 用「原文块指纹 + 整篇指纹 + 不含密钥的模型/提示词配置指纹」判定段落状态（`done`/`failed`/`unfinished`/`stale`）。`novelExport.ts` 的 `novelTranslationExportIssue` 在存在 `stale` 段落时拒绝导出，`buildTranslatedNovelSource`/`buildBilingualNovelSource` 也要求块状态为 `done`，因此失效译文不会被复用。术语表可编辑并锁定（`glossaryLocked`），系列术语只补缺；`translationSendScopeNotice` 生成「发送范围」文案（供应商类别、标题/简介、章节标题数、正文段落数、术语条数、目标语言，不含端点与密钥），由 `ui/NovelTranslationStatus.tsx` 展开详情时显示。

## 验证边界

`tests/*.test.cjs` 使用 Node 内置测试器、TypeScript 转译、VM 与宿主/网络替身，覆盖小说链路、日期筛选和列数回归。它们验证选定逻辑与入口调用，不验证真实网络、原生布局、WebView 渲染、系统权限或跨进程宿主集成。构建/ZIP 校验只证明包结构与脚本检查通过；最低宿主版本和完整类型检查方案待确定。

## 修复分支附加说明（`fix/futurereader-novel-integrity-20261013`）

- 沉浸阅读器 `src/ui/NovelImmersiveReader.tsx` 在内部换章时以自身持有的 `activeNovelId`/`currentPage` 为归属：进度写入当前作品、书签读写当前作品、跳页只在仍停留在进入时的作品才回调父级。正文 HTML/JS 带 `owner` 代际标识，`scriptMessageHandler` 一律先校验代际，切篇后旧文档的迟到消息整体丢弃。
- 小说导出链路 `seriesDownloader` → `epubExporter` 传递 `expectedChapters`/`missingChapters`，`epubExporter` 只登记真正落盘的插图，并回传 `NovelExportReport`；`downloadHelper`/`client` 提供失败分类与受控重试。
- 发布包校验：`scripts/verify-release-package.sh` 逐字节比对 `Release/Pix-Scripting.scripting` 与工作树 `Pix-Scripting/`，并校验包内版本与 `remoteResource.url`；`scripts/build-release.sh` 在打包后自动调用它。两者均支持显式发布目标分支（`--target-branch <分支>` 或 `RELEASE_TARGET_BRANCH`，见 v1.7.13.5 说明），在开发分支构建、合并到目标分支发布时使用。
- `scripts/syntax-check.cjs` 对 `Pix-Scripting/` 全部 `.ts/.tsx` 做转译级语法诊断（不含类型检查），用于在没有 tsconfig 的仓库里快速发现语法错误。

## 功能分支附加说明（`feature/pixivreader-port`，v1.7.13.5）

- 离线书库按账号隔离并只读磁盘读取，不承诺 iOS 后台常驻；页面被系统回收后可重新进入继续。
- 目录/检索跳转记录「返回原位置」锚点（正文版本 + 段内偏移 + 文本锚点），正文或排版变化后按片段安全回退；纵向 WebView 引擎同时高亮命中片段。
- 系列离线保存（`ui/seriesView.tsx` + `store/novelSeriesOffline.ts`）逐话抓取正文与插图，缺话进入 `missingEpisodeIds`，系列清单不会被标记为完整；可随时停止，已保存的话保留。

## 上游主题与隐私展示层

- `home_screen_default_ui.tsx` 与 `ui/appRoot.tsx` 同时传入主题偏好与子树 `environments.colorScheme`；环境光 Hook 统一使用 `useEffectiveIsDark()`。
- `ui/components/PrivacyShield.tsx` 订阅 `AppEvents.scenePhase` 和设置变化，在隐私开关启用且场景 inactive/background 时绘制材质遮罩，卸载时移除订阅；根页面、大图查看器与沉浸阅读器分别挂载。
- `ui/components/SheetScaffold.tsx` 为上游迁移的 Sheet 统一管理导航容器、自适应展开档位和隐私遮罩。本分支新增的小说专用面板尚未统一迁移，不能视为所有独立弹窗均已具备遮罩。
- `store/userFollow.ts` 的本地缓存优先于作品详情快照，权威关注详情通过广播更新多处入口。

## Android 移植架构（`apps/android/`，分支 `feat/android-app`）

- **运行边界**：`apps/android/` 为 React Native `0.76.7` + Hermes + `@shopify/flash-list` + Kotlin（compileSdk 35 / targetSdk 34 / minSdk 24）独立工程；通过 `metro.config.js` 的 `watchFolders` 与 `extraNodeModules` 将 `"scripting"` 映射至无头运行时 `apps/android/src/scripting/index.ts`，直接复用 `Pix-Scripting/src/{api,store,image,downloader,ugoira,platform,types.ts,config.ts}` 以及纯函数模块 `ui/{novelInlineMarkup,novelReaderRuntime,novelOfflineCapture,feedColumns}.ts`。
- Android 启动时只准备历史目录，调用 `startBackgroundServices({ preloadHistory: false })`，按需读取各类历史。共享层按历史条目引用缓存精简快照，修改收藏等字段时要替换条目对象。
- **Android 原生 UI 层（`apps/android/src/app/`）**：
  - `theme/`（`insets.ts`、`colors.ts`、`ThemeProvider.tsx`）：订阅 `PixSystemBridge.getWindowInsetsSync()` 与 `PixInsetsChanged`（含 `imeBottom`），提供 `effectiveBottomInset(insets) = bottom + imeBottom`、深浅色与自定义玻璃强调色及状态栏图标极性同步。
  - `navigation/`（`types.ts`、`routeParser.ts`、`NavContext.tsx`、`AppShell.tsx`）：5 Tab 独立导航栈与懒挂载保活、Pixiv/Pixivision 深链解析、与 `store/routeNavigation.ts` 桥接，以及单根 `BackHandler`（弹层优先 → 仅弹当前 Tab 栈 → 切回启动 Tab → 退出）。
  - `overlay/`（`OverlayHost.tsx`、`BookmarkDetailSheet.tsx`、`CommentsSheet.tsx`、`BlockWorkSheet.tsx`）：单一根级弹层宿主（零 RN `<Modal>` / `<SafeAreaView>`），统一承载 Sheet、ActionSheet、Dialog（桥接 `ScriptingDialog`）与 Toast。
  - `components/`：`PixImage`（按 URL 和重试状态复用磁盘查询，主图命中时跳过预览查询 + URL 键控防 FlashList 回收闪烁 + 损坏缓存重试剔除）、`IllustMasonryFeed`、`NovelFeedList`、`usePixivFeed`、`UserPreviewRow`、`ScreenHeader`、`ChipBar`、`FormControls`、`StateViews`。
  - `screens/` 与 `features/{feeds,media,novel,account}/`：覆盖登录/网络设置、探索/排行/关注/搜索、插画详情/双指缩放图库/Ugoira 播放导出/Manga OCR/画师/特辑/系列/标签、小说详情/横竖排文库本 `PixNativeWebView` 阅读器/翻译与离线书库、我的/多账号/收藏/历史统计/下载管理/设置/AI 与 Grok OAuth/屏蔽/SauceNAO。
  - `NovelReaderScreen` 依据当前 Tab 与栈顶状态调度插图。最多三路并发，每次取图按阅读锚点优先加载附近插图。切走后停止分配新任务，返回时跳过已加载图片。
  - `features/novel/novelSeriesTranslation.ts` 从完整系列目录按话调度共享翻译会话，把任务进度按账号和系列写到设备本地。每次继续翻译沿用任务语言，模型配置变化时重新确认。段落缓存由共享翻译会话管理，EPUB 导出读取同一缓存。页面失焦、应用进入后台或账号切换时暂停任务。
- **无头 `"scripting"` 运行时（`apps/android/src/scripting/`）**：
  - `polyfills.ts` / `dataAndCrypto.ts`：完整 WHATWG `URL`/`URLSearchParams`、流式多字节 UTF-8 `TextDecoder`、`TextEncoder`、`AbortController`、`Data`（表驱动 Base64）、RFC 7578 `FormData`、CSPRNG 与 RFC 1321 MD5 / FIPS 180-4 SHA-256。
  - `fetchAndHttp.ts`：对接原生 `PixHttpModule`，支持 Pixiv 自定义请求头、`gzip`/`deflate` 解压、重定向规范处理（POST→GET、跨源鉴权剥离）、先订阅后发起的无竞态 SSE 流式读取与非 2xx JSON 透传。
  - `hostGlobals.ts`：提供业务模块依赖的同步 `FileManager`（目录级热缓存失效）、`Keychain`、`Storage`（JSON 封包往返）、`UIImage`（含原生 JPEG/PNG 重编码）、`Device`、`AppEvents`、`Dialog`、`DocumentPicker`、`ShareSheet`、`Pasteboard`、`Safari`、`Photos`、`HapticFeedback`、`Archive`、`Shell` 等宿主能力。
- **Kotlin 原生桥接（`apps/android/android/app/src/main/java/com/pixscripting/`）**：
  - `MainActivity`（Edge-to-Edge Insets 与状态栏样式持久化）、`PixCredentialStore`（Android Keystore `AES/GCM/NoPadding` 256 位加密存储与密钥失效自愈）、`PixFileSystemModule`（原子写入、ZIP 解压与 EPUB 合规打包）、`PixHttpModule`（并发 HTTP、重定向与大文件流控）、`PixWebViewManager`（禁用 `FORCE_DARK`、嵌套滚动协调、`onRenderProcessGone` 恢复、命令式 `evaluateJS` 与 `window.webkit.messageHandlers` 代理）、`PixImageMediaModule`（图片重编码/色盘、`MediaStore`、OCR 气泡渲染、`MediaCodec` H.264 MP4 与 GIF89a 编码）、`PixSystemBridgeModule`（PKCE OAuth 回调拦截含自定义反代、异步 Cookie 清理、后台线程 SAF 文件读取与 `file://` 分享规范化）。
- **iOS 配置导入（`apps/android/src/import/`）**：支持登录前入口、系统分享与「设置 → 跨设备同步」导入 `Pix-Scripting-Sync-*.json`、原始 `settings.json` / `NovelReader/settings.json` / `novel_reader_settings.json` / `blocklist.json`、`CustomAIProfile`、整包 `.zip` 备份（含 `NovelTranslations` / `NovelOffline`）及 Pixiv Refresh Token，导入后即时刷新内存缓存。
