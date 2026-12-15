const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const vm = require("node:vm")
const ts = require("typescript")

function loadModule(file, mocks = {}, globals = {}) {
  const absolute = path.join(__dirname, "..", file)
  const source = fs.readFileSync(absolute, "utf8")
  const js = ts.transpileModule(source, {
    fileName: absolute,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText
  const module = { exports: {} }
  vm.runInNewContext(js, {
    module,
    exports: module.exports,
    console: { log() {}, warn() {}, error() {} },
    JSON, Date, Math, Number, String, Boolean, Array, Object, Set, Map, RegExp, Error, Promise,
    setTimeout, clearTimeout,
    require(id) {
      if (!(id in mocks)) throw new Error(`缺少测试替身：${id}`)
      return mocks[id]
    },
    ...globals,
  }, { filename: absolute })
  return module.exports
}

function makeMemoryFileManager(rootDir) {
  const files = new Map()
  return {
    files,
    documentsDirectory: `${rootDir}/docs`,
    iCloudDocumentsDirectory: `${rootDir}/icloud`,
    appGroupDocumentsDirectory: `${rootDir}/group`,
    isiCloudEnabled: true,
    existsSync: (p) => files.has(p),
    createDirectorySync() {},
    readDirectorySync: () => [],
    readAsStringSync: (p) => files.get(p) ?? "",
    writeAsStringSync: (p, v) => { files.set(p, String(v)) },
    statSync: (p) => ({ size: (files.get(p) ?? "").length }),
    removeSync: (p) => { files.delete(p) },
    renameSync: (a, b) => {
      if (files.has(a)) {
        files.set(b, files.get(a))
        files.delete(a)
      }
    },
    isDirectorySync: () => false,
    copyFileSync: (a, b) => {
      if (files.has(a)) files.set(b, files.get(a))
    },
    readAsDataSync: () => null,
    isFileStoredIniCloud: () => false,
    isiCloudFileDownloaded: () => true,
    downloadFileFromiCloud: async () => true,
  }
}

test("novelReaderSettings 支持绿泡读书主题、旧版迁移、保留双端阅读/翻译字段与云端同步归一", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pix-reader-settings-port-"))
  const fm = makeMemoryFileManager(root)
  const safeFile = loadModule("Pix-Scripting/src/store/safeFile.ts", {}, { FileManager: fm })
  const dataDirectory = loadModule("Pix-Scripting/src/store/dataDirectory.ts", {
    "../api/session": { session: { userID: 2026 } },
    "./safeFile": safeFile,
  }, { FileManager: fm })
  const wereadAsset = loadModule("Pix-Scripting/src/assets/wereadPaperYellow.ts")

  const settingsMod = loadModule("Pix-Scripting/src/store/novelReaderSettings.ts", {
    "./dataDirectory": dataDirectory,
    "./safeFile": safeFile,
    "../assets/wereadPaperYellow": wereadAsset,
  }, { FileManager: fm })

  const wereadSpec = settingsMod.NOVEL_PAPER_THEMES.find((t) => t.id === "weread_paper")
  assert.ok(wereadSpec, "应包含 1.8.49 绿泡读书纸纹主题")
  assert.equal(wereadSpec.bg, "#F9E8CC")
  assert.equal(wereadSpec.text, "#3D3427")
  assert.match(wereadSpec.builtinBgDataUrl, /^data:image\//)

  // 旧存档写入磁盘：包含旧 fontId / lineSpacingLevel / paragraphIndent 及 PixivReader 扩展字段
  const settingsPath = `${dataDirectory.pixivNovelReaderDirectory()}/settings.json`
  fm.writeAsStringSync(settingsPath, JSON.stringify({
    fontId: "songti",
    lineSpacingLevel: "loose",
    paragraphIndent: "indent_all",
    pageDisplayMode: "paged",
    translationTargetLanguage: "en",
    paperTheme: "weread_paper",
  }))

  const loaded = settingsMod.loadNovelReaderSettings()
  assert.equal(loaded.fontId, "system")
  assert.equal(loaded.lineHeightRatio, 1.85)
  assert.equal(loaded.paragraphIndent, "two")
  assert.equal(loaded.pageDisplayMode, "paged")
  assert.equal(loaded.translationTargetLanguage, "en")
  assert.equal(settingsMod.isPaperThemeDisablingAmbient(loaded), true)
  assert.equal(settingsMod.resolvePaperBackdropHex(loaded), "#F9E8CC")
  assert.equal(settingsMod.resolvePaperThemeColorScheme(loaded), "light")

  // replaceNovelReaderSettings 立即归一化并通知订阅者
  let notified = 0
  const unsub = settingsMod.onNovelReaderSettingsChanged(() => { notified += 1 })
  const replaced = settingsMod.replaceNovelReaderSettings({
    paragraphIndent: "original",
    lineSpacingLevel: "compact",
    translationTargetLanguage: "ja",
  })
  assert.equal(replaced.paragraphIndent, "none")
  assert.equal(replaced.lineHeightRatio, 1.5)
  assert.equal(replaced.translationTargetLanguage, "ja")
  assert.equal(notified, 1)

  // 云端文件更新后，syncNovelReaderSettingsFromCloud 应归一并热重载
  fm.writeAsStringSync(settingsPath, JSON.stringify({
    fontId: "kaiti",
    paragraphIndent: "indent_skip_dialogue",
    lineHeightRatio: 2.1,
    pageDisplayMode: "continuous",
    translationTargetLanguage: "ko",
  }))
  const changed = await settingsMod.syncNovelReaderSettingsFromCloud()
  assert.equal(changed, true)
  const synced = settingsMod.loadNovelReaderSettings()
  assert.equal(synced.fontId, "system")
  assert.equal(synced.paragraphIndent, "two")
  assert.equal(synced.lineHeightRatio, 2.1)
  assert.equal(synced.pageDisplayMode, "continuous")
  assert.equal(synced.translationTargetLanguage, "ko")
  assert.equal(notified, 2)
  unsub()
})

test("NovelImmersiveReader 与 NovelReader 生成纸纹主题、排版变量、归一化段落及有效脚本", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pix-reader-html-port-"))
  const fm = makeMemoryFileManager(root)
  const safeFile = loadModule("Pix-Scripting/src/store/safeFile.ts", {}, { FileManager: fm })
  const dataDirectory = loadModule("Pix-Scripting/src/store/dataDirectory.ts", {
    "../api/session": { session: { userID: 2026 } },
    "./safeFile": safeFile,
  }, { FileManager: fm })
  const wereadAsset = loadModule("Pix-Scripting/src/assets/wereadPaperYellow.ts")
  const settingsMod = loadModule("Pix-Scripting/src/store/novelReaderSettings.ts", {
    "./dataDirectory": dataDirectory,
    "./safeFile": safeFile,
    "../assets/wereadPaperYellow": wereadAsset,
  }, { FileManager: fm })
  const shadowMod = loadModule("Pix-Scripting/src/ui/components/shadow.ts")
  const readerShared = loadModule("Pix-Scripting/src/ui/novelReaderShared.ts", {
    "../store/novelReaderSettings": settingsMod,
    "./components/shadow": shadowMod,
  })
  const inlineMarkup = loadModule("Pix-Scripting/src/ui/novelInlineMarkup.ts")
  const anchorMod = loadModule("Pix-Scripting/src/store/novelAnchor.ts")
  const runtimeMod = loadModule("Pix-Scripting/src/ui/novelReaderRuntime.ts", {
    "../store/novelAnchor": anchorMod,
  })
  const offlineLib = loadModule("Pix-Scripting/src/store/novelOfflineLibrary.ts", {
    "./dataDirectory": dataDirectory,
    "./safeFile": safeFile,
    "./novelAnchor": anchorMod,
  }, { FileManager: fm })

  const scriptingStub = new Proxy({
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
    useState: (v) => [typeof v === "function" ? v() : v, () => {}],
    Device: { isiPad: false, screen: { height: 844 } },
    WebViewController: class {},
  }, { get: (t, k) => (k in t ? t[k] : () => null) })

  const novelReaderMod = loadModule("Pix-Scripting/src/ui/NovelReader.tsx", {
    scripting: scriptingStub,
    "./components/glass": { appGlass: (s) => s, appInteractiveGlass: (s) => s },
    "../store/routeNavigation": { requestPixivRoute() {} },
    "./components": { CachedImage: "CachedImage", presentExternalURL() {}, routeForDescriptionLink: () => null },
    "./Hooks": { useLayoutMetrics: () => ({ width: 390, height: 844, isiPad: false, isLandscape: false }), useEffectiveIsDark: () => false },
    "../api/session": { session: { call: async () => null } },
    "../api/pixiv": { illustrationDetail: async () => null },
    "../image/imageLoader": { imageUrlOf: () => null, pageThumbUrlOf: () => null, cachedFilePath: () => null, loadImage: async () => null },
    "../downloader/photoAlbum": { saveImageToPixivAlbum: async () => true, withAlbumKeepAlive: async (fn) => fn() },
    "../store/settings": { loadSettings: () => ({}) },
    "../store/novelReaderSettings": settingsMod,
    "../store/novelProgress": { getNovelProgress: () => undefined, recordNovelProgress() {} },
    "../store/novelOfflineLibrary": offlineLib,
    "./novelReaderRuntime": runtimeMod,
    "./ambient": { generateAmbientBackgroundCss: () => "transparent" },
    "./novelInlineMarkup": inlineMarkup,
    "./novelReaderShared": readerShared,
    "./components/shadow": shadowMod,
  }, { FileManager: fm })

  const immersiveMod = loadModule("Pix-Scripting/src/ui/NovelImmersiveReader.tsx", {
    scripting: scriptingStub,
    "./components/shadow": shadowMod,
    "./components/DynamicIslandBrandCapsule": { DynamicIslandBrandCapsule: "DynamicIslandBrandCapsule" },
    "./components/glass": { appGlass: (s) => s, appInteractiveGlass: (s) => s, appCustomTint: () => undefined },
    "./Hooks": { useLayoutMetrics: () => ({ width: 390, isLandscape: false }), useEffectiveIsDark: () => false },
    "./components": { presentExternalURL() {}, routeForDescriptionLink: () => null },
    "../store/routeNavigation": { requestPixivRoute() {} },
    "../store/novelReaderSettings": settingsMod,
    "../store/settings": {},
    "../image/colorExtractor": {},
    "../store/bookmarkSync": { getCachedNovelMarker: () => null, recordNovelMarker() {} },
    "./NovelTypographySheet": { NovelTypographySheet: () => null },
    "./NovelOutlineSearchSheet": { NovelOutlineSearchSheet: () => null },
    "./components/PrivacyShield": { PrivacyShield: () => null },
    "./NovelReader": novelReaderMod,
    "./novelReaderShared": readerShared,
    "../store/novelProgress": { getNovelProgress: () => null, recordNovelProgress() {} },
    "../store/novelAnchor": anchorMod,
    "../store/novelOfflineLibrary": offlineLib,
    "./novelReaderRuntime": runtimeMod,
    "../image/imageLoader": {},
    "./ambient": {},
    "../api/session": { session: { call: async () => null } },
    "../api/pixiv": {},
    "../store/novelCache": { getCachedNovel: () => null, cacheNovel() {} },
    "../store/history": { recordNovelHistory() {} },
    "./SeriesEpisodePager": { useSeriesEpisodeNav: () => ({}) },
    "../platform/haptics": { triggerHaptic() {} },
    "./useNovelTranslation": { useNovelTranslation: () => ({ session: null, snapshot: null }) },
    "./NovelTranslationStatus": { NovelTranslationStatus: () => null },
    "../api/aiService": { cleanHtmlCaption: (v) => v ?? "" },
  }, { FileManager: fm })

  const baseSettings = {
    ...settingsMod.DEFAULT_NOVEL_READER_SETTINGS,
    paperTheme: "weread_paper",
    paragraphIndent: "two",
    emptyLineMode: "collapse",
    chapterStyle: "centered",
    contentWidth: "comfortable",
  }
  const chunks = novelReaderMod.parseNovelToChunks("测试省略号...与破折号--以及12岁~")

  // 1. 横排沉浸 HTML（含 allowContentWidth=true -> 70%）
  const hHtml = immersiveMod.buildImmersiveHtml({
    chunks,
    settings: { ...baseSettings, layoutDirection: "horizontal" },
    title: "测试标题",
    ambientActive: true,
    ambientBgCss: "linear-gradient(#fff, #eee)",
    ownerGeneration: 7,
    allowContentWidth: true,
  })
  assert.match(hHtml, /#F9E8CC/)
  assert.match(hHtml, /#3D3427/)
  assert.match(hHtml, /id="paper-bg-layer"/)
  assert.match(hHtml, new RegExp(wereadAsset.WEREAD_PAPER_YELLOW_DATA_URL.slice(0, 32).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  assert.match(hHtml, /data-indent="two"/)
  assert.match(hHtml, /data-empty-lines="collapse"/)
  assert.match(hHtml, /data-chapter-style="centered"/)
  assert.match(hHtml, /data-paper-active="1"/)
  assert.match(hHtml, /--novel-content-max-width:\s*70%/)
  assert.match(hHtml, /……与破折号——以及12岁～/)
  assert.match(hHtml, /class="novel-chunk text-chunk-block"/)
  assert.match(hHtml, /var novelOwnerId = 7;/)
  for (const m of hHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1])

  // 2. 竖排沉浸 HTML + 普通竖排 buildVerticalHtml（含 tcy 纵中横）
  const vHtml = immersiveMod.buildImmersiveHtml({
    chunks,
    settings: { ...baseSettings, layoutDirection: "vertical" },
    title: "测试标题",
    ownerGeneration: 8,
    allowContentWidth: false,
  })
  assert.match(vHtml, /--novel-content-max-width:\s*none/)
  assert.match(vHtml, /<span class="tcy">12<\/span>/)
  assert.match(vHtml, /var novelOwnerId = 8;/)
  for (const m of vHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1])

  const detailVHtml = novelReaderMod.buildVerticalHtml(
    chunks,
    { ...baseSettings, layoutDirection: "vertical" },
    null,
    1,
    {},
    true,
    "linear-gradient(#000, #111)"
  )
  assert.match(detailVHtml, /#F9E8CC/)
  assert.match(detailVHtml, /<span class="tcy">12<\/span>/)
  assert.match(detailVHtml, /class="text-chunk-block"/)
  for (const m of detailVHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1])
})

test("DownloadTaskManager 延迟初始化直到 initialize()，且 bootstrapStorage 触发初始化", async () => {
  let fsReads = 0
  let fsCreates = 0
  const fm = {
    existsSync: () => { fsReads += 1; return false },
    createDirectorySync: () => { fsCreates += 1 },
    readDirectorySync: () => [],
    readAsStringSync: () => "",
    writeAsStringSync() {},
  }
  const dtm = loadModule("Pix-Scripting/src/downloader/downloadTaskManager.ts", {
    "./directoryResolver": { getCategoryDirectory: () => "/tmp/tasks" },
    "./backgroundTaskManager": { beginBackgroundTask: async () => 0 },
    "./downloadFileManager": { notifyDownloadFilesChanged() {} },
    "./downloadHelper": { yieldToMainThread: async () => {} },
    "./TaskSignal": {
      clearActiveTaskActivityMeta() {},
      clearTaskSignal() {},
      consumeTaskSignal: () => null,
      peekTaskSignal: () => null,
    },
  }, { FileManager: fm })

  assert.equal(fsReads, 0, "导入 DownloadTaskManager 不得在权限确认前触碰 FileManager")
  assert.equal(fsCreates, 0)

  let initCalled = 0
  const bootstrap = loadModule("Pix-Scripting/src/bootstrap.ts", {
    "./store/history": { flushHistory() {}, prepareHistoryStorage: async () => {}, warmupHistoryStore() {} },
    "./store/settings": { prepareSettingsStorage: async () => {} },
    "./store/blocklist": { prepareBlocklistStorage: async () => {} },
    "./store/novelReaderSettings": { prepareNovelReaderStorage: async () => {} },
    "./store/pixivisionBookmarks": { preparePixivisionBookmarksStorage: async () => {} },
    "./store/novelProgress": { flushNovelProgress() {}, prepareNovelProgressStorage: async () => {} },
    "./store/searchHistory": { flushSearchHistory() {}, prepareSearchHistoryStorage: async () => {} },
    "./store/seriesCache": { flushSeriesCache() {}, prepareSeriesCacheStorage: async () => {} },
    "./store/historySync": { startHistorySyncScheduler: () => () => {}, triggerResumeSync() {} },
    "./store/widgetStore": { populateWidgetPool: async () => {}, seedIllustFromWidgetPool() {}, seedPixivisionFromWidgetPool() {} },
    "./store/routeNavigation": { normalizeRoute: (r) => r },
    "./api/aiService": { abortAllAITasks() {} },
    "./store/novelTranslation": { pauseAllNovelTranslations() {} },
    "./downloader/downloadTaskManager": {
      DownloadTaskManager: {
        initialize() {
          initCalled += 1
          dtm.DownloadTaskManager.initialize()
        },
      },
    },
  })

  await bootstrap.bootstrapStorage()
  assert.equal(initCalled, 1)
  assert.ok(fsReads > 0 || fsCreates > 0, "bootstrapStorage 应触发 DownloadTaskManager 初始化目录")
})

test("index.tsx 首次启动拒绝权限说明时跳过启动与资源清理", async () => {
  let bootCalls = 0
  let cleanupCalls = 0
  let exitCalls = 0
  loadModule("Pix-Scripting/index.tsx", {
    scripting: {
      AppEvents: { scenePhase: { addListener() {}, removeListener() {} } },
      Navigation: { present: async () => false },
      Script: {
        queryParameters: null,
        widgetParameter: null,
        onResume() {},
        onMinimize() {},
        enableMinimize() {},
        isMinimized: () => false,
        exit() { exitCalls += 1 },
      },
    },
    "./src/ui/appRoot": { RootView() {} },
    "./src/ui/components/PermissionGuideSheet": { PermissionGuidePresenter() {} },
    "./src/platform/permissions": {
      hasCompletedPermissionGuide: () => false,
      markPermissionGuideCompleted() {},
      requestAllScriptPermissions: async () => ["fileSystem"],
    },
    "./src/bootstrap": {
      bootstrapStorage: async () => { bootCalls += 1 },
      cleanupAppResources() { cleanupCalls += 1 },
      flushAllCaches() {},
      seedIfRoute() {},
      startBackgroundServices() {},
    },
    "./src/store/crossDeviceSync": { triggerFullResumeSync() {} },
    "./src/store/routeNavigation": { requestPixivRoute() {} },
    "./src/downloader/downloadTaskManager": { DownloadTaskManager: { checkPendingSignals() {} } },
    "./src/store/novelTranslation": {
      discardNovelTranslationSessions() {},
      pauseAllNovelTranslations() {},
      resumeMinimizedNovelTranslations() {},
    },
    "./src/api/session": { session: { onAuthChanged: () => () => {} } },
    "./src/store/dataDirectory": { resolveEffectiveUID: () => "100" },
    "./src/store/customAI": { onCustomAIConfigChanged: () => () => {} },
  }, { React: { createElement: () => ({}) } })

  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(bootCalls, 0, "未同意权限引导时不得启动存储初始化")
  assert.equal(cleanupCalls, 0, "未启动主界面时不得触发 cleanupAppResources")
  assert.equal(exitCalls, 1, "退出路径仍应调用 Script.exit()")
})
