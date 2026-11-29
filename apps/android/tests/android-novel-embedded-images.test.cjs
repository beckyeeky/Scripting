const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")
const ts = require("../node_modules/typescript")

const ANDROID_ROOT = path.resolve(__dirname, "..")

function loadTsModule(absPath) {
  const cache = new Map()
  function load(filePath) {
    if (cache.has(filePath)) return cache.get(filePath).exports
    const source = fs.readFileSync(filePath, "utf8")
    const js = ts.transpileModule(source, {
      fileName: filePath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText

    const mod = { exports: {} }
    cache.set(filePath, mod)
    const ctx = {
      module: mod,
      exports: mod.exports,
      require(id) {
        if (id.startsWith(".")) {
          const base = path.resolve(path.dirname(filePath), id)
          for (const cand of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
            if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return load(cand)
          }
        }
        throw new Error(`Unexpected require "${id}" from ${filePath}`)
      },
      console,
      Math,
      Date,
      Error,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Map,
      Set,
      RegExp,
      JSON,
      Promise,
      encodeURIComponent,
      parseInt,
    }
    vm.runInNewContext(js, ctx, { filename: filePath })
    return mod.exports
  }
  return load(absPath)
}

const embeddedMod = loadTsModule(path.resolve(ANDROID_ROOT, "src/app/features/novel/novelEmbeddedImages.ts"))
const htmlBuilderMod = loadTsModule(path.resolve(ANDROID_ROOT, "src/app/features/novel/novelHtmlBuilder.ts"))

function plain(val) {
  return JSON.parse(JSON.stringify(val))
}

test("buildWebViewLocalImageUrl 正确编码本地路径并支持重试缓存穿透参数", () => {
  const rawPath = "/data/user/0/com.pixscripting.preview/files/documents/ImageCache/a b#1.jpg"
  const first = embeddedMod.buildWebViewLocalImageUrl(rawPath)
  assert.equal(
    first,
    "https://appassets.pixscripting.local/__pix_local_img__?p=%2Fdata%2Fuser%2F0%2Fcom.pixscripting.preview%2Ffiles%2Fdocuments%2FImageCache%2Fa%20b%231.jpg",
  )

  const retried = embeddedMod.buildWebViewLocalImageUrl(rawPath, 2)
  assert.ok(retried.endsWith("&v=2"))

  assert.equal(embeddedMod.buildWebViewLocalImageUrl("data:image/png;base64,AAA"), "data:image/png;base64,AAA")
  assert.equal(embeddedMod.buildWebViewLocalImageUrl(first, 3), first)
})

test("extractTextEmbeddedImages 忽略空对象与数组并合并 detail 与 viewer 字典", () => {
  assert.equal(embeddedMod.extractTextEmbeddedImages({ textEmbeddedImages: {} }, { text_embedded_images: [] }), undefined)

  const merged = plain(
    embeddedMod.extractTextEmbeddedImages(
      {
        textEmbeddedImages: {
          "200": { novelImageId: "200", urls: { "480mw": "https://i.pximg.net/480/200.jpg" } },
        },
      },
      {
        text_embedded_images: {
          "100": { novelImageId: "100", urls: { "1200x1200": "https://i.pximg.net/1200/100.jpg" } },
        },
        textEmbeddedImages: {
          "200": { novelImageId: "200", urls: { "1200x1200": "https://i.pximg.net/1200/200-old.jpg" } },
        },
      },
    ),
  )

  assert.equal(merged["100"].urls["1200x1200"], "https://i.pximg.net/1200/100.jpg")
  // viewer 覆盖 detail 中的同名条目
  assert.equal(merged["200"].urls["480mw"], "https://i.pximg.net/480/200.jpg")
})

test("findEmbeddedImageInfo 与 collectUploadedImageCandidateUrls 兼容字符串/数字 ID 与多级回退", () => {
  const map = {
    itemA: {
      novel_image_id: 9001,
      urls: {
        "1200x1200": "https://i.pximg.net/1200/9001.jpg",
        original: "https://i.pximg.net/orig/9001.jpg",
        "240mw": "https://i.pximg.net/240/9001.jpg",
        "128x128": "https://i.pximg.net/128/9001.jpg",
      },
    },
    "9002": "https://i.pximg.net/direct/9002.png",
  }

  assert.ok(embeddedMod.findEmbeddedImageInfo("9001", map))
  assert.deepEqual(
    plain(embeddedMod.collectUploadedImageCandidateUrls({ imageId: "9001" }, map)),
    [
      "https://i.pximg.net/1200/9001.jpg",
      "https://i.pximg.net/orig/9001.jpg",
      "https://i.pximg.net/240/9001.jpg",
      "https://i.pximg.net/128/9001.jpg",
    ],
  )
  assert.deepEqual(
    plain(embeddedMod.collectUploadedImageCandidateUrls({ imageId: "9002" }, map)),
    ["https://i.pximg.net/direct/9002.png"],
  )
})

test("resolveAndDownloadNovelImage 支持懒加载 viewer 数据、URL 降级回退、-1000 优先级与缓存清理重试", async () => {
  let viewerCalls = 0
  const calls = []
  const evicted = []

  // 1. uploadedimage 初始缺失字典 -> 懒加载补全 -> 1200x1200 失败后自动降级到 480mw
  const upResult = await embeddedMod.resolveAndDownloadNovelImage({
    chunk: { type: "uploadedimage", id: "up-77-0", imageId: "77" },
    embeddedImages: undefined,
    ensureEmbeddedImages: async () => {
      viewerCalls += 1
      return {
        "77": {
          novelImageId: "77",
          urls: {
            "1200x1200": "https://i.pximg.net/1200/77.jpg",
            "480mw": "https://i.pximg.net/480/77.jpg",
          },
        },
      }
    },
    imageUrlOf: () => null,
    loadImage: async (url, priority) => {
      calls.push({ url, priority })
      if (url.includes("/1200/")) return null
      return "/cache/77_480.jpg"
    },
    evictCachedUrl: (url) => evicted.push(url),
    forceRefresh: true,
  })

  assert.equal(viewerCalls, 1)
  assert.equal(upResult.ok, true)
  assert.equal(upResult.filePath, "/cache/77_480.jpg")
  assert.equal(calls[0].priority, -1000)
  assert.equal(calls[1].priority, -1000)
  assert.deepEqual(evicted, ["https://i.pximg.net/1200/77.jpg", "https://i.pximg.net/480/77.jpg"])

  // 2. pixivimage: large 失败回退 medium，全部失败时返回明确错误码与文案
  const pxCalls = []
  const pxResult = await embeddedMod.resolveAndDownloadNovelImage({
    chunk: { type: "pixivimage", id: "px-888-2-1", illustId: 888, page: 2 },
    imageUrlOf: (illust, pageIdx, quality) => {
      if (quality === "large") return `https://i.pximg.net/large/${illust.id}_p${pageIdx}.jpg`
      if (quality === "medium") return `https://i.pximg.net/medium/${illust.id}_p${pageIdx}.jpg`
      return null
    },
    fetchIllustDetail: async (id) => ({ id, title: "插画名", user: { name: "画师" } }),
    loadImage: async (url, priority) => {
      pxCalls.push({ url, priority })
      return url.includes("/medium/") ? "/cache/888_p1.jpg" : null
    },
  })

  assert.equal(pxResult.ok, true)
  assert.equal(pxResult.title, "插画名")
  assert.equal(pxResult.author, "画师")
  assert.equal(pxCalls[0].url, "https://i.pximg.net/large/888_p1.jpg")
  assert.equal(pxCalls[1].url, "https://i.pximg.net/medium/888_p1.jpg")

  const failResult = await embeddedMod.resolveAndDownloadNovelImage({
    chunk: { type: "uploadedimage", id: "up-99-0", imageId: "99" },
    embeddedImages: undefined,
    ensureEmbeddedImages: async () => undefined,
    imageUrlOf: () => null,
    loadImage: async () => null,
  })
  assert.equal(failResult.ok, false)
  assert.equal(failResult.code, "NOVEL_IMAGE_URL_MISSING")
})

test("buildNovelImagePatchScript 只内联一次 URL，并包含 onerror 与重试脚本", () => {
  const url = "https://appassets.pixscripting.local/__pix_local_img__?p=%2Fcache%2Fpic.jpg"
  const patch = htmlBuilderMod.buildNovelImagePatchScript("px-123-0-1", url, "chunk-0", {
    title: "测试插画",
    author: "测试画师",
    illustId: 123,
  })

  // 确保不会像旧版那样把路径/URL 重复内联 3 次
  const occurrences = patch.split(url).length - 1
  assert.equal(occurrences, 1)
  assert.ok(patch.includes("window.handleNovelImageError"))
  assert.ok(patch.includes("测试插画 · 测试画师"))

  const loadingPatch = htmlBuilderMod.buildNovelImageLoadingPatchScript("up-1-0", "正在重新加载插图…")
  assert.ok(loadingPatch.includes("正在重新加载插图…"))

  const errPatch = htmlBuilderMod.buildNovelImageErrorPatchScript("up-1-0", "网络异常，点击重试")
  assert.ok(errPatch.includes("renderNovelImageErrorBox"))
  assert.ok(errPatch.includes("网络异常，点击重试"))
})

test("buildNovelReaderHtml 内嵌脚本支持图片错误上报、点击重试且不触发 HUD/跳转", () => {
  const chunks = htmlBuilderMod.parseNovelToChunks("[uploadedimage: 55]\n[pixivimage: 66]", {
    "55": { novel_image_id: 55, urls: { "480mw": "https://i.pximg.net/480/55.jpg" } },
  })
  assert.ok(chunks[0].info, "应兼容 number 类型的 novel_image_id")

  const html = htmlBuilderMod.buildNovelReaderHtml({
    novelId: 700,
    title: "测试",
    chunks,
    settings: {
      fontId: "songti",
      customFontPostscriptName: null,
      fontWeight: "regular",
      fontSize: 18,
      lineSpacingLevel: "normal",
      layoutDirection: "vertical",
      pageDisplayMode: "continuous",
      translationTargetLanguage: "zh-CN",
    },
    readerTheme: "light",
    systemIsDark: false,
    ownerGeneration: 3,
    initialImages: {
      "up-55-0": "https://appassets.pixscripting.local/__pix_local_img__?p=%2Fcache%2F55.jpg",
    },
  })

  assert.ok(html.includes('src="https://appassets.pixscripting.local/__pix_local_img__?p=%2Fcache%2F55.jpg"'))
  assert.ok(html.includes("writing-mode: horizontal-tb"))
  assert.ok(html.includes("window.handleNovelImageError"))
  assert.ok(html.includes("window.handleRetryNovelImage"))

  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/)
  assert.ok(scriptMatch)

  const posted = []
  const fig = {
    id: "up-55-0",
    children: [],
    querySelector(sel) {
      if (sel === ".novel-img-error") return this.children.find((c) => c.className === "novel-img-error") || null
      return null
    },
    insertBefore(node) {
      this.children.unshift(node)
      node.parentNode = this
    },
  }
  const clickListeners = []
  const env = {
    window: {
      innerWidth: 400,
      innerHeight: 800,
      addEventListener() {},
      webkit: {
        messageHandlers: {
          readerReady: { postMessage: (p) => posted.push({ name: "readerReady", p }) },
          novelImageError: { postMessage: (p) => posted.push({ name: "novelImageError", p }) },
          retryNovelImage: { postMessage: (p) => posted.push({ name: "retryNovelImage", p }) },
          toggleControls: { postMessage: (p) => posted.push({ name: "toggleControls", p }) },
        },
      },
    },
    document: {
      readyState: "complete",
      documentElement: {},
      body: {},
      getElementById: (id) => (id === "up-55-0" ? fig : null),
      querySelectorAll: () => [],
      createElement: (tag) => ({
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        children: [],
        classList: {
          contains(cls) {
            return String(this._owner?.className || "").split(" ").includes(cls)
          },
        },
        querySelector(sel) {
          const targetCls = sel.startsWith(".") ? sel.slice(1) : sel
          return this.children.find((c) => c.className === targetCls) || null
        },
        appendChild(c) {
          if (c.classList) c.classList._owner = c
          this.children.push(c)
          c.parentNode = this
        },
      }),
      addEventListener(type, fn) {
        if (type === "click") clickListeners.push(fn)
      },
    },
    setTimeout,
    clearTimeout,
    Math,
    Infinity,
    Number,
    String,
    parseInt,
    requestAnimationFrame: (fn) => fn(),
  }
  env.window.window = env.window
  env.window.document = env.document
  vm.runInNewContext(scriptMatch[1], env)

  env.window.handleNovelImageError("up-55-0", "https://appassets.pixscripting.local/__pix_local_img__?p=%2Fcache%2F55.jpg")
  assert.ok(posted.some((m) => m.name === "novelImageError" && m.p.chunkId === "up-55-0"))
  assert.ok(fig.querySelector(".novel-img-error"))

  // 触发重试按钮点击，并确认点击重试容器不会弹出 HUD
  const renderedErrBox = fig.querySelector(".novel-img-error")
  if (renderedErrBox.classList) renderedErrBox.classList._owner = renderedErrBox
  const retryBtn = renderedErrBox.children[1]
  let stopped = false
  retryBtn.onclick({ stopPropagation: () => { stopped = true } })
  assert.equal(stopped, true)
  assert.ok(posted.some((m) => m.name === "retryNovelImage" && m.p.chunkId === "up-55-0"))

  clickListeners[0]({ target: renderedErrBox })
  assert.ok(!posted.some((m) => m.name === "toggleControls"))
})

test("Kotlin 与 RN 桥接契约：本地图片拦截、魔数校验、代际 URL 与无大 Base64 注入", () => {
  const webMgr = fs.readFileSync(
    path.resolve(ANDROID_ROOT, "android/app/src/main/java/com/pixscripting/PixWebViewManager.kt"),
    "utf8",
  )
  assert.ok(webMgr.includes("shouldInterceptRequest"))
  assert.ok(webMgr.includes("PIX_WEBVIEW_LOCAL_IMAGE_PATH"))
  assert.ok(webMgr.includes("canonicalFile"))
  assert.ok(webMgr.includes("detectImageMimeType"))
  assert.ok(webMgr.includes('val docUrl = "${PIX_WEBVIEW_BASE_URL}doc/$generation"'))

  const readerSrc = fs.readFileSync(
    path.resolve(ANDROID_ROOT, "src/app/features/novel/NovelReaderScreen.tsx"),
    "utf8",
  )
  assert.ok(!readerSrc.includes("readOfflineImageDataUrl"))
  assert.ok(!readerSrc.includes("toBase64String()"))
  assert.ok(readerSrc.includes("offlineImagePathMap"))
  assert.ok(readerSrc.includes("buildWebViewLocalImageUrl"))
  assert.ok(readerSrc.includes("resolveAndDownloadNovelImage"))
  assert.ok(readerSrc.includes("retryNovelImage"))
  assert.ok(readerSrc.includes("novelImageError"))

  const detailSrc = fs.readFileSync(
    path.resolve(ANDROID_ROOT, "src/app/features/novel/NovelDetailScreen.tsx"),
    "utf8",
  )
  assert.ok(detailSrc.includes("extractTextEmbeddedImages(viewer, detail)"))
})
