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
    "https://appassets.androidplatform.net/__pix_local_img__?p=%2Fdata%2Fuser%2F0%2Fcom.pixscripting.preview%2Ffiles%2Fdocuments%2FImageCache%2Fa%20b%231.jpg",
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
  const url = "https://appassets.androidplatform.net/__pix_local_img__?p=%2Fcache%2Fpic.jpg"
  const patch = htmlBuilderMod.buildNovelImagePatchScript("px-123-0-1", url, "chunk-0", {
    title: "测试插画",
    author: "测试画师",
    illustId: 123,
    localPath: "/cache/pic.jpg",
  })

  // 确保不会像旧版那样把路径/URL 重复内联 3 次
  const occurrences = patch.split(url).length - 1
  assert.equal(occurrences, 1)
  assert.ok(patch.includes("window.applyNovelImage"))
  assert.ok(patch.includes("window.handleNovelImageError"))
  assert.ok(patch.includes("测试插画 · 测试画师"))

  const loadingPatch = htmlBuilderMod.buildNovelImageLoadingPatchScript("up-1-0", "正在重新加载插图…")
  assert.ok(loadingPatch.includes("正在重新加载插图…"))
  assert.ok(loadingPatch.includes("__novelImgTokens"))

  const errPatch = htmlBuilderMod.buildNovelImageErrorPatchScript("up-1-0", "网络异常，点击重试")
  assert.ok(errPatch.includes("renderNovelImageErrorBox"))
  assert.ok(errPatch.includes("网络异常，点击重试"))
})

function makeDomNode(tagName, opts = {}) {
  const node = {
    tagName: tagName.toUpperCase(),
    id: opts.id || "",
    className: opts.className || "",
    textContent: opts.textContent || "",
    alt: "",
    complete: false,
    naturalWidth: 0,
    naturalHeight: 0,
    style: {},
    attrs: { ...(opts.attrs || {}) },
    children: [],
    parentNode: null,
    get firstChild() {
      return this.children[0] || null
    },
    get src() {
      return this._src || ""
    },
    set src(val) {
      this._src = val
      this.attrs.src = val
      opts.onImgSrcSet?.(this, val)
    },
    getAttribute(name) {
      if (name === "src" && this._src !== undefined) return this._src
      if (name === "class") return this.className
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
    },
    setAttribute(name, val) {
      this.attrs[name] = String(val)
    },
    classList: {
      contains(cls) {
        return String(node.className || "").split(/\s+/).includes(cls)
      },
    },
    querySelector(sel) {
      if (!sel) return null
      if (sel.startsWith(".")) {
        const cls = sel.slice(1)
        return node.children.find((c) => String(c.className || "").split(/\s+/).includes(cls)) || null
      }
      if (sel.startsWith("img.")) {
        const cls = sel.slice(4)
        return (
          node.children.find(
            (c) => c.tagName === "IMG" && String(c.className || "").split(/\s+/).includes(cls),
          ) || null
        )
      }
      return null
    },
    appendChild(child) {
      if (child.parentNode && child.parentNode !== node && child.parentNode.removeChild) {
        child.parentNode.removeChild(child)
      }
      node.children.push(child)
      child.parentNode = node
      return child
    },
    insertBefore(newChild, refChild) {
      if (newChild.parentNode && newChild.parentNode !== node && newChild.parentNode.removeChild) {
        newChild.parentNode.removeChild(newChild)
      }
      if (!refChild) {
        node.children.push(newChild)
      } else {
        const idx = node.children.indexOf(refChild)
        if (idx >= 0) node.children.splice(idx, 0, newChild)
        else node.children.push(newChild)
      }
      newChild.parentNode = node
      return newChild
    },
    replaceChild(newChild, oldChild) {
      const idx = node.children.indexOf(oldChild)
      if (idx < 0) throw new Error("oldChild not found")
      if (newChild.parentNode && newChild.parentNode !== node && newChild.parentNode.removeChild) {
        newChild.parentNode.removeChild(newChild)
      }
      oldChild.parentNode = null
      node.children[idx] = newChild
      newChild.parentNode = node
      return oldChild
    },
    removeChild(child) {
      const idx = node.children.indexOf(child)
      if (idx >= 0) {
        node.children.splice(idx, 1)
        child.parentNode = null
      }
      return child
    },
    getBoundingClientRect() {
      return node._rect || { width: 320, height: 240, top: 0, right: 320, left: 0, bottom: 240 }
    },
  }
  return node
}

function createReaderImageVm(html, options = {}) {
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/)
  assert.ok(scriptMatch, "expected inline <script> in reader HTML")

  const posted = []
  const clickListeners = []
  const createdImages = []
  const timers = []
  let nextTimerId = 1
  const rafQueue = []

  const figs = new Map()
  for (const spec of options.figures || []) {
    const fig = makeDomNode("figure", { id: spec.id, className: "image-block", attrs: spec.attrs })
    const ph = makeDomNode("div", { className: "novel-img-placeholder", textContent: spec.placeholder || "插图加载中…" })
    fig.appendChild(ph)
    if (spec.caption) {
      const cap = makeDomNode("figcaption", { className: "novel-img-caption", textContent: spec.caption })
      fig.appendChild(cap)
    }
    figs.set(spec.id, fig)
  }

  function createImgInstance() {
    const imgNode = makeDomNode("img", {
      onImgSrcSet: (self, src) => {
        createdImages.push({ node: self, src })
      },
    })
    return imgNode
  }

  const handlers = {}
  for (const name of [
    "readerReady",
    "novelImageError",
    "novelImageDiag",
    "retryNovelImage",
    "toggleControls",
    "onProgressChange",
  ]) {
    handlers[name] = {
      postMessage: (p) => posted.push({ name, p: plain(p) }),
    }
  }

  const windowObj = {
    innerWidth: options.innerWidth ?? 400,
    innerHeight: options.innerHeight ?? 800,
    addEventListener() {},
    webkit: { messageHandlers: handlers },
    __PixAndroidWebBridge: options.bridge || {
      readLocalImageDataUrl: () => "",
    },
  }
  windowObj.window = windowObj

  const documentObj = {
    readyState: "complete",
    documentElement: makeDomNode("html"),
    body: makeDomNode("body"),
    getElementById: (id) => figs.get(id) || null,
    querySelectorAll: () => [],
    createElement: (tag) => (tag.toLowerCase() === "img" ? createImgInstance() : makeDomNode(tag)),
    addEventListener(type, fn) {
      if (type === "click") clickListeners.push(fn)
    },
  }
  windowObj.document = documentObj

  const env = {
    window: windowObj,
    document: documentObj,
    Image: function Image() {
      return createImgInstance()
    },
    setTimeout: (fn, ms) => {
      const entry = { id: nextTimerId++, fn, ms: ms || 0, cleared: false }
      timers.push(entry)
      return entry.id
    },
    clearTimeout: (id) => {
      const t = timers.find((item) => item.id === id)
      if (t) t.cleared = true
    },
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn)
      return rafQueue.length
    },
    decodeURIComponent,
    Math,
    Infinity,
    Number,
    String,
    Object,
    Array,
    RegExp,
    parseInt,
  }
  vm.runInNewContext(scriptMatch[1], env)

  return {
    env,
    figs,
    posted,
    clickListeners,
    createdImages,
    flushTimers(minMs = 0) {
      for (const t of timers.slice()) {
        if (!t.cleared && t.ms >= minMs) {
          t.cleared = true
          t.fn()
        }
      }
    },
    flushRaf() {
      while (rafQueue.length > 0) {
        const fn = rafQueue.shift()
        fn()
      }
    },
  }
}

test("buildNovelReaderHtml 内嵌脚本支持图片错误上报、点击重试且不触发 HUD/跳转", () => {
  const chunks = htmlBuilderMod.parseNovelToChunks("[uploadedimage: 55]\n[pixivimage: 66]", {
    "55": { novel_image_id: 55, urls: { "480mw": "https://i.pximg.net/480/55.jpg" } },
  })
  assert.ok(chunks[0].info, "应兼容 number 类型的 novel_image_id")

  const initialUrl = "https://appassets.androidplatform.net/__pix_local_img__?p=%2Fcache%2F55.jpg"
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
      "up-55-0": { src: initialUrl, localPath: "/cache/55.jpg" },
    },
  })

  // 初始 HTML 保持占位符，不直接内联 <img onerror=...>，改为 <script> 中由 applyNovelImage 水合
  assert.ok(!html.includes('<img class="novel-img" src="'))
  assert.ok(html.includes(initialUrl))
  assert.ok(html.includes("window.applyNovelImage"))
  assert.ok(html.includes("writing-mode: horizontal-tb"))
  assert.ok(html.includes("window.handleNovelImageError"))
  assert.ok(html.includes("window.handleRetryNovelImage"))

  const sim = createReaderImageVm(html, {
    figures: [{ id: "up-55-0" }],
  })
  const fig = sim.figs.get("up-55-0")
  // initialImages 触发加载期间，占位符仍保留直到 onload 成功
  assert.ok(fig.querySelector(".novel-img-placeholder"))
  assert.equal(sim.createdImages[0].src, initialUrl)

  sim.env.window.handleNovelImageError("up-55-0", initialUrl, "manual-check")
  assert.ok(sim.posted.some((m) => m.name === "novelImageError" && m.p.chunkId === "up-55-0" && m.p.stage === "manual-check"))
  assert.ok(fig.querySelector(".novel-img-error"))

  // 触发重试按钮点击，并确认点击重试容器不会弹出 HUD
  const renderedErrBox = fig.querySelector(".novel-img-error")
  const retryBtn = renderedErrBox.children[1]
  let stopped = false
  retryBtn.onclick({ stopPropagation: () => { stopped = true } })
  assert.equal(stopped, true)
  assert.ok(sim.posted.some((m) => m.name === "retryNovelImage" && m.p.chunkId === "up-55-0"))

  sim.clickListeners[0]({ target: renderedErrBox })
  assert.ok(!sim.posted.some((m) => m.name === "toggleControls"))
})

test("applyNovelImage：一级成功替换占位符；一级失败/超时自动降级 dataURL；双级失败保留重试卡片；0x0 布局自愈", () => {
  const chunks = htmlBuilderMod.parseNovelToChunks("[uploadedimage: 10]\n[pixivimage: 20]", {
    "10": { novelImageId: "10", urls: { "480mw": "https://i.pximg.net/480/10.jpg" } },
  })
  const html = htmlBuilderMod.buildNovelReaderHtml({
    novelId: 701,
    title: "测试双级回退",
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
    ownerGeneration: 4,
  })

  // 1. 一级加载成功：加载中保留占位符，onload(naturalWidth>0) 后才替换为 img，无诊断或报错
  {
    const sim = createReaderImageVm(html, {
      figures: [{ id: "px-20-0-1", caption: "点击查看插画 #20" }],
    })
    const fig = sim.figs.get("px-20-0-1")
    const url = "https://appassets.androidplatform.net/__pix_local_img__?p=%2Fcache%2F20.jpg"
    sim.env.window.applyNovelImage("px-20-0-1", url, "/cache/20.jpg", "chunk-0", "画作 · 作者")
    assert.ok(fig.querySelector(".novel-img-placeholder"), "加载完成前应保持占位符")
    assert.equal(fig.querySelector("img.novel-img"), null)

    const img1 = sim.createdImages[0].node
    img1.naturalWidth = 600
    img1.naturalHeight = 800
    img1.complete = true
    img1.onload()
    sim.flushRaf()

    assert.equal(fig.querySelector(".novel-img-placeholder"), null)
    assert.equal(fig.querySelector("img.novel-img"), img1)
    assert.equal(fig.querySelector(".novel-img-caption").textContent, "画作 · 作者")
    assert.equal(sim.posted.filter((m) => m.name === "novelImageDiag" || m.name === "novelImageError").length, 0)
  }

  // 2. 一级 onerror 自动触发二级 __PixAndroidWebBridge.readLocalImageDataUrl 降级并上报 NOVEL_IMAGE_DIAG
  {
    const bridgeCalls = []
    const dataUri = "data:image/jpeg;base64,/9j/4AAQ"
    const sim = createReaderImageVm(html, {
      figures: [{ id: "up-10-0" }],
      bridge: {
        readLocalImageDataUrl: (p) => {
          bridgeCalls.push(p)
          return dataUri
        },
      },
    })
    const fig = sim.figs.get("up-10-0")
    const url = "https://appassets.androidplatform.net/__pix_local_img__?p=%2Fcache%2F10.jpg"
    sim.env.window.applyNovelImage("up-10-0", url, "/cache/10.jpg", null, "")

    sim.createdImages[0].node.onerror()
    assert.deepEqual(bridgeCalls, ["/cache/10.jpg"])
    assert.equal(sim.createdImages.length, 2)
    assert.equal(sim.createdImages[1].src, dataUri)
    assert.ok(fig.querySelector(".novel-img-placeholder"), "二级加载完成前仍应保持占位符")

    const img2 = sim.createdImages[1].node
    img2.naturalWidth = 400
    img2.naturalHeight = 600
    img2.complete = true
    img2.onload()
    sim.flushRaf()

    assert.equal(fig.querySelector(".novel-img-placeholder"), null)
    assert.equal(fig.querySelector("img.novel-img"), img2)
    assert.ok(sim.posted.some((m) => m.name === "novelImageDiag" && m.p.stage === "fallback-dataurl" && m.p.reason === "primary-error"))
    assert.equal(sim.posted.filter((m) => m.name === "novelImageError").length, 0)
  }

  // 3. 一级请求挂起 2500ms 超时后自动触发二级降级（无需传 localPath 也可从 URL 参数 p 解析）
  {
    const bridgeCalls = []
    const dataUri = "data:image/png;base64,iVBOR"
    const sim = createReaderImageVm(html, {
      figures: [{ id: "up-10-0" }],
      bridge: {
        readLocalImageDataUrl: (p) => {
          bridgeCalls.push(p)
          return dataUri
        },
      },
    })
    const url = "https://appassets.androidplatform.net/__pix_local_img__?p=%2Fdata%2Fuser%2F0%2F10.png"
    sim.env.window.applyNovelImage("up-10-0", url, "", null, "")
    assert.ok(sim.figs.get("up-10-0").querySelector(".novel-img-placeholder"))

    sim.flushTimers(2500)
    assert.deepEqual(bridgeCalls, ["/data/user/0/10.png"])
    assert.equal(sim.createdImages.length, 2)
    const img2 = sim.createdImages[1].node
    img2.naturalWidth = 300
    img2.naturalHeight = 300
    img2.onload()
    sim.flushRaf()
    assert.equal(sim.figs.get("up-10-0").querySelector("img.novel-img"), img2)
    assert.ok(sim.posted.some((m) => m.name === "novelImageDiag" && m.p.stage === "fallback-dataurl" && m.p.reason === "primary-timeout"))
  }

  // 4. 一级与二级均失败时渲染 .novel-img-error 重试卡片并上报 stage，不出现空白消失
  {
    const sim = createReaderImageVm(html, {
      figures: [{ id: "up-10-0" }],
      bridge: { readLocalImageDataUrl: () => "" },
    })
    const fig = sim.figs.get("up-10-0")
    sim.env.window.applyNovelImage("up-10-0", "https://appassets.androidplatform.net/__pix_local_img__?p=%2Fcache%2F10.jpg", "/cache/10.jpg", null, "")
    sim.createdImages[0].node.onerror()

    assert.equal(fig.querySelector(".novel-img-placeholder"), null)
    const errBox = fig.querySelector(".novel-img-error")
    assert.ok(errBox)
    assert.equal(errBox.children[1].textContent, "点击重试")
    assert.ok(sim.posted.some((m) => m.name === "novelImageError" && m.p.stage === "primary-error:empty-dataurl"))
  }

  // 5. 挂载后若 getBoundingClientRect 返回 0x0，rAF 自愈写入可见宽度并上报 zero-layout-rect
  {
    const sim = createReaderImageVm(html, {
      figures: [{ id: "up-10-0" }],
      innerWidth: 400,
      innerHeight: 800,
    })
    sim.env.window.applyNovelImage("up-10-0", "https://appassets.androidplatform.net/__pix_local_img__?p=%2Fcache%2F10.jpg", "/cache/10.jpg", null, "")
    const img1 = sim.createdImages[0].node
    img1.naturalWidth = 800
    img1.naturalHeight = 1200
    img1._rect = { width: 0, height: 0, top: 0, right: 0, left: 0, bottom: 0 }
    img1.onload()
    sim.flushRaf()

    assert.equal(img1.style.maxHeight, "none")
    assert.equal(img1.style.width, "360px")
    assert.equal(img1.style.height, "auto")
    assert.ok(
      sim.posted.some(
        (m) =>
          m.name === "novelImageDiag" &&
          m.p.stage === "zero-layout-rect" &&
          m.p.naturalWidth === 800 &&
          m.p.naturalHeight === 1200 &&
          m.p.rectWidth === 0 &&
          m.p.rectHeight === 0,
      ),
    )
  }
})

test("Kotlin 与 RN 桥接契约：appassets.androidplatform.net 拦截、DataURL 兜底、响应头与竖排布局隔离", () => {
  const webMgr = fs.readFileSync(
    path.resolve(ANDROID_ROOT, "android/app/src/main/java/com/pixscripting/PixWebViewManager.kt"),
    "utf8",
  )
  assert.ok(webMgr.includes("shouldInterceptRequest"))
  assert.ok(webMgr.includes("PIX_WEBVIEW_LOCAL_IMAGE_PATH"))
  assert.ok(webMgr.includes("appassets.androidplatform.net"))
  assert.ok(!webMgr.includes("appassets.pixscripting.local"))
  assert.ok(webMgr.includes("canonicalFile"))
  assert.ok(webMgr.includes("detectImageMimeType"))
  assert.ok(webMgr.includes("readLocalImageDataUrl"))
  assert.ok(webMgr.includes("Content-Length"))
  assert.ok(webMgr.includes("Cross-Origin-Resource-Policy"))
  assert.ok(webMgr.includes("X-Content-Type-Options"))
  assert.ok(webMgr.includes('val docUrl = "${PIX_WEBVIEW_BASE_URL}doc/$generation"'))
  assert.ok(webMgr.includes('loadDataWithBaseURL(docUrl, injectedHtml, "text/html", "UTF-8", docUrl)'))
  assert.ok(webMgr.includes("loadsImagesAutomatically = true"))
  assert.ok(webMgr.includes("blockNetworkImage = false"))

  const htmlBuilderSrc = fs.readFileSync(
    path.resolve(ANDROID_ROOT, "src/app/features/novel/novelHtmlBuilder.ts"),
    "utf8",
  )
  assert.match(htmlBuilderSrc, /\.image-block\s*\{[^}]*writing-mode:\s*horizontal-tb/s)

  const readerSrc = fs.readFileSync(
    path.resolve(ANDROID_ROOT, "src/app/features/novel/NovelReaderScreen.tsx"),
    "utf8",
  )
  assert.ok(!readerSrc.includes("readOfflineImageDataUrl"))
  assert.ok(!readerSrc.includes("toBase64String()"))
  assert.ok(readerSrc.includes("offlineImagePathMap"))
  assert.ok(readerSrc.includes("buildWebViewLocalImageUrl"))
  assert.ok(readerSrc.includes("resolveAndDownloadNovelImage"))
  assert.ok(readerSrc.includes("localPath"))
  assert.ok(readerSrc.includes("novelImageDiag"))
  assert.ok(readerSrc.includes("retryNovelImage"))
  assert.ok(readerSrc.includes("novelImageError"))

  const detailSrc = fs.readFileSync(
    path.resolve(ANDROID_ROOT, "src/app/features/novel/NovelDetailScreen.tsx"),
    "utf8",
  )
  assert.ok(detailSrc.includes("extractTextEmbeddedImages(viewer, detail)"))
})
