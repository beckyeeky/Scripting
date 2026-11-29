const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")
const ts = require("typescript")

function loadSearchAdvancedSheet(settings = { showR18: true, showR18G: false, showAI: true }, options = {}) {
  const file = path.join(__dirname, "..", "Pix-Scripting/src/ui/searchAdvancedSheet.tsx")
  const source = fs.readFileSync(file, "utf8")
  const js = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText

  const state = []
  let cursor = 0
  const hooks = {
    useState(initial) {
      const index = cursor++
      if (!(index in state)) {
        state[index] = typeof initial === "function" ? initial() : initial
      }
      return [state[index], (next) => {
        state[index] = typeof next === "function" ? next(state[index]) : next
      }]
    },
    useMemo(factory) {
      cursor++
      return factory()
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in state)) state[index] = { current: initial }
      return state[index]
    },
    useEffect() {
      cursor++
    },
  }
  const componentNames = [
    "Button", "DatePicker", "Divider", "HStack", "Image", "Label", "List",
    "NavigationStack", "Picker", "ScrollView", "Section", "Spacer", "Text",
    "TextField", "Toggle", "VStack",
  ]
  const scripting = Object.fromEntries(componentNames.map((name) => [name, name]))
  Object.assign(scripting, hooks)
  const React = {
    Fragment: Symbol("Fragment"),
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children } }
    },
  }
  const module = { exports: {} }
  vm.runInNewContext(js, {
    module,
    exports: module.exports,
    React,
    Date,
    setTimeout: options.setTimeout ?? setTimeout,
    clearTimeout: options.clearTimeout ?? clearTimeout,
    require(id) {
      const mocks = {
        scripting,
        "../api/pixiv": {
          compileSearchQuery: (value) => value,
          searchAutocomplete: options.searchAutocomplete ?? (() => Promise.resolve([])),
          stripBookmarkFilterFromWord: (value) => value,
        },
        "../api/session": { session: { user: null, call: fn => fn("fixture") } },
        "../store/settings": { loadSettings: () => settings },
        "./components/pageChrome": { sheetTopBar: () => ({}) },
        "./components/SheetScaffold": { SheetScaffold: "SheetScaffold" },
        "../platform/haptics": { triggerHaptic() {} },
        "../types": { NOVEL_MIN_TEXT_LENGTH_THRESHOLD: 8000 },
      }
      if (!(id in mocks)) throw new Error(`missing test double: ${id}`)
      return mocks[id]
    },
  }, { filename: file })

  return {
    SearchAdvancedSheet: module.exports.SearchAdvancedSheet,
    normalizeSearchDateRange: module.exports.normalizeSearchDateRange,
    extractActiveWordToken: module.exports.extractActiveWordToken,
    getDefaultAdvancedSearchParams: module.exports.getDefaultAdvancedSearchParams,
    render(props) {
      cursor = 0
      return module.exports.SearchAdvancedSheet(props)
    },
  }
}

function findAll(node, type, result = []) {
  if (!node || typeof node !== "object") return result
  if (node.type === type) result.push(node)
  for (const child of node.props?.children || []) {
    if (Array.isArray(child)) {
      for (const nested of child) findAll(nested, type, result)
    } else {
      findAll(child, type, result)
    }
  }
  return result
}

test("小说标签高级搜索启用时间范围时 DatePicker 参数始终有效", () => {
  const harness = loadSearchAdvancedSheet()
  const currentParams = {
    word: "测试标签",
    category: "novel",
    scope: "novel",
    target: "exact_match_for_tags",
    sort: "date_desc",
    mediaFilter: "all",
    bookmarkThreshold: 0,
    useDateRange: false,
    startDate: "",
    endDate: "",
    startTimestamp: 0,
    endTimestamp: 0,
  }
  const props = {
    currentParams,
    settings: { hideNovels: false },
    onApply() {},
    onCancel() {},
    lockScope: "novel",
  }

  const initial = harness.render(props)
  const toggle = findAll(initial, "Toggle").find((node) => node.props.title === "指定时间范围")
  assert.ok(toggle)
  toggle.props.onChanged(true)

  const enabled = harness.render(props)
  const pickers = findAll(enabled, "DatePicker")
  assert.equal(pickers.length, 2)
  for (const picker of pickers) {
    assert.ok(Number.isFinite(picker.props.value))
    assert.ok(picker.props.startDate <= picker.props.value,
      `${picker.props.title}: value must not precede startDate`)
    assert.ok(picker.props.value <= picker.props.endDate,
      `${picker.props.title}: value must not exceed endDate`)
  }
})

test("标签搜索默认值同时保留有效日期和全局内容筛选", () => {
  const file = path.join(__dirname, "..", "Pix-Scripting/src/ui/TagFeedPage.tsx")
  const source = fs.readFileSync(file, "utf8")
  const helpers = source.slice(source.indexOf("function formatPixivDate("), source.indexOf("export function TagFeedView("))
  const js = ts.transpileModule(`${helpers}\nmodule.exports = { defaultTagAdvancedParams }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  for (const settings of [
    { showR18: true, showR18G: true, showAI: true },
    { showR18: false, showR18G: true, showAI: false },
  ]) {
    const module = { exports: {} }
    const { getDefaultAdvancedSearchParams } = loadSearchAdvancedSheet(settings)
    vm.runInNewContext(js, { module, Date, getDefaultAdvancedSearchParams })
    for (const scope of ["illust", "novel"]) {
      const params = module.exports.defaultTagAdvancedParams("测试标签", scope)
      assert.equal(params.scope, scope)
      assert.equal(params.target, "exact_match_for_tags")
      assert.equal(params.minTextLength, 0)
      assert.equal(params.word, "测试标签")
      assert.equal(params.useDateRange, false)
      assert.ok(Number.isFinite(params.startTimestamp) && params.startTimestamp > 0)
      assert.equal(params.endTimestamp, params.startTimestamp)
      assert.match(params.startDate, /^\d{4}-\d{2}-\d{2}$/)
      assert.equal(params.endDate, params.startDate)
      assert.equal(params.includeR18, settings.showR18)
      assert.equal(params.includeR18G, settings.showR18 && settings.showR18G)
      assert.equal(params.includeAI, settings.showAI)
    }
  }
})

test("搜索面板默认筛选读取全局设置，并接受显式设置", () => {
  const globalSettings = { showR18: false, showR18G: true, showAI: false }
  const { getDefaultAdvancedSearchParams } = loadSearchAdvancedSheet(globalSettings)
  const globalParams = getDefaultAdvancedSearchParams("novel", "测试标签")
  assert.equal(globalParams.includeR18, false)
  assert.equal(globalParams.includeR18G, false)
  assert.equal(globalParams.includeAI, false)
  assert.ok(globalParams.startTimestamp > 0)
  const explicit = getDefaultAdvancedSearchParams("illust", "测试标签", "all", {
    showR18: true, showR18G: true, showAI: true,
  })
  assert.equal(explicit.includeR18, true)
  assert.equal(explicit.includeR18G, true)
  assert.equal(explicit.includeAI, true)
})

test("时间范围归一化兼容缺失、越界和逆序时间戳", () => {
  const { normalizeSearchDateRange } = loadSearchAdvancedSheet()
  const normalize = (...args) => ({ ...normalizeSearchDateRange(...args) })
  const maxTimestamp = new Date("2026-10-03T12:00:00+08:00").getTime()
  assert.deepEqual(
    normalize(0, 0, maxTimestamp),
    { startTimestamp: maxTimestamp, endTimestamp: maxTimestamp }
  )

  const earlier = new Date("2020-01-01T00:00:00+08:00").getTime()
  const later = new Date("2025-01-01T00:00:00+08:00").getTime()
  assert.deepEqual(
    normalize(later, earlier, maxTimestamp),
    { startTimestamp: earlier, endTimestamp: later }
  )

  assert.deepEqual(
    normalize(maxTimestamp + 86400000, maxTimestamp + 86400000, maxTimestamp),
    { startTimestamp: maxTimestamp, endTimestamp: maxTimestamp }
  )
})


test("高级搜索标签补全保留查询前缀与日期范围归一化", () => {
  const { extractActiveWordToken, normalizeSearchDateRange } = loadSearchAdvancedSheet()
  for (const [text, prefix, token] of [["初音 or 桜", "初音 or ", "桜"], ["(猫 +犬", "(猫 +", "犬"], ["", "", ""]]) {
    const result = extractActiveWordToken(text)
    assert.equal(result.prefix, prefix)
    assert.equal(result.token, token)
  }
  const min = new Date("2007-09-09").getTime()
  const max = new Date("2026-11-01").getTime()
  const normalized = normalizeSearchDateRange(0, max + 1000, max)
  assert.equal(normalized.startTimestamp, max)
  assert.equal(normalized.endTimestamp, max)
  assert.ok(normalized.startTimestamp >= min)
})


test("高级搜索自动补全替换末尾词并保留之前的表达式", async () => {
  let timer
  const queries = []
  const harness = loadSearchAdvancedSheet(undefined, {
    setTimeout: fn => { timer = fn; return 1 }, clearTimeout() {},
    searchAutocomplete: async token => { queries.push(token); return [{ name: "桜花", translated_name: "樱花" }] },
  })
  const props = { currentParams: harness.getDefaultAdvancedSearchParams("novel", "初音 or 桜"),
    settings: { hideNovels: false, showR18: true, showR18G: false, showAI: true }, onApply() {}, onCancel() {} }
  let tree = harness.render(props)
  const input = findAll(tree, "TextField").find(node => node.props.title === "关键词")
  input.props.onChanged("初音 or 桜")
  assert.ok(timer)
  timer()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(queries, ["桜"])
  tree = harness.render(props)
  const suggestion = findAll(tree, "Button").find(node => JSON.stringify(node.props.children).includes("桜花"))
  assert.ok(suggestion, "应显示自动补全结果")
  suggestion.props.action()
  tree = harness.render(props)
  assert.equal(findAll(tree, "TextField").find(node => node.props.title === "关键词").props.value, "初音 or 桜花 ")
})

test("小说高级搜索提供 8000 字以上过滤开关，非小说范围隐藏", () => {
  const harness = loadSearchAdvancedSheet()
  let applied = null
  const novelProps = {
    currentParams: harness.getDefaultAdvancedSearchParams("novel", "测试小说"),
    settings: { hideNovels: false, showR18: true, showR18G: false, showAI: true },
    onApply(next) { applied = next },
    onCancel() {},
  }
  assert.equal(novelProps.currentParams.minTextLength, 0)

  let tree = harness.render(novelProps)
  let lengthToggle = findAll(tree, "Toggle").find(node => node.props.title === "仅看 8,000 字以上")
  assert.ok(lengthToggle, "小说范围应显示 8,000 字以上开关")
  assert.equal(lengthToggle.props.value, false)

  lengthToggle.props.onChanged(true)
  tree = harness.render(novelProps)
  lengthToggle = findAll(tree, "Toggle").find(node => node.props.title === "仅看 8,000 字以上")
  assert.equal(lengthToggle.props.value, true)

  const listNode = findAll(tree, "List")[0]
  const searchBtn = listNode.props.toolbar.topBarTrailing.find(node => node.props.title === "搜索")
  searchBtn.props.action()
  assert.equal(applied.minTextLength, 8000)

  const illustHarness = loadSearchAdvancedSheet()
  const illustTree = illustHarness.render({
    currentParams: illustHarness.getDefaultAdvancedSearchParams("illust", "插画"),
    settings: { hideNovels: false, showR18: true, showR18G: false, showAI: true },
    onApply() {},
    onCancel() {},
  })
  const hiddenToggle = findAll(illustTree, "Toggle").find(node => node.props.title === "仅看 8,000 字以上")
  assert.equal(hiddenToggle, undefined, "插画范围不应显示小说字数开关")
})
