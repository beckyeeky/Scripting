import { AbortController } from "scripting"
import {
  isAIAvailable,
  translateNovelPassage,
  generateNovelTranslationContext,
  getNovelTranslationThinkingNotice,
  splitNovelPassageIntoThree,
  validateNovelTranslation,
} from "../api/aiService"
import { loadCustomAIProfile, isCustomAIConfigured, getEffectiveGeneralEndpoint } from "./customAI"
import { resolveGeneralAIConfigRoute } from "../api/aiAdapters"
import { pixivDataDirectory, resolveEffectiveUID } from "./dataDirectory"
import { recoverFile, writeTextSafely } from "./safeFile"
import type { NovelTranslationTargetLanguage } from "./novelReaderSettings"
import {
  ledgerBlockStatus,
  ledgerSourceFingerprint,
  mergeLockedGlossary,
  parseGlossaryEntries,
  retryableBlockIds,
  serializeGlossaryEntries,
  translationAlignmentWarnings,
  translationSendScopeNotice,
  type TranslationProviderKind,
} from "./novelTranslationLedger"

export type TranslationDisplayMode = "original" | "translated"
export type TranslationBlockStatus = "pending" | "running" | "done" | "error"
export type TranslationContextStatus = "pending" | "running" | "ready" | "skipped" | "error"

export interface TranslationBlock {
  id: string
  original: string
  kind: "text" | "chapter"
  translation?: string
  status: TranslationBlockStatus
  error?: string
  stale?: boolean
  /** 本轮调用阶段；不包含正文、密钥或供应商原始报错。 */
  attempt?: { stage: "original" | "split" | "merge"; splitPart: number; splitCompleted: number }
}

export interface NovelTranslationSnapshot {
  novelId: number
  targetLanguage: NovelTranslationTargetLanguage
  mode: TranslationDisplayMode
  running: boolean
  blocks: Record<string, TranslationBlock>
  done: number
  total: number
  failed: number
  phase: "idle" | "summary" | "glossary" | "translating"
  summaryStatus: TranslationContextStatus
  glossaryStatus: TranslationContextStatus
  summaryError?: string
  glossaryError?: string
  translatedTitle?: string
  translatedCaption?: string
  summary?: string
  glossary?: string
  glossaryCount: number
  seriesGlossaryCount: number
  /** 源正文已改动而失效的段落数（旧译文不得静默复用） */
  stale: number
  /** 术语表是否已锁定（锁定后不重新生成，且始终进入 prompt） */
  glossaryLocked: boolean
  thinkingNotice: string
  message?: string
}

export interface NovelTranslationInput {
  novelId: number
  title: string
  caption: string
  text: string
  targetLanguage: NovelTranslationTargetLanguage
  seriesId?: number | null
  blocks: Array<{ id: string; text: string; kind?: "text" | "chapter" }>
}

interface StoredTranslation {
  version: 2
  model: string
  source: string
  titleFingerprint?: string
  captionFingerprint?: string
  seriesId?: number | null
  mode: TranslationDisplayMode
  blocks: Record<string, { source: string; translation?: string; error?: string; model?: string }>
  translatedTitle?: string
  translatedCaption?: string
  summary?: string
  glossary?: string
  glossarySkipped?: boolean
  /** 用户手动编辑并锁定的术语表：不再自动重新生成，且必须进入 prompt */
  glossaryLocked?: boolean
}

function fingerprint(value: string): string {
  const data = Data.fromRawString(value)
  if (!data) throw new Error("无法计算小说正文指纹")
  return Crypto.sha256(data).toHexString()
}

export function novelTranslationModelIdentity(targetLanguage: NovelTranslationTargetLanguage): string {
  if (!isCustomAIConfigured()) return targetLanguage === "zh-CN"
    ? "scripting-assistant"
    : `scripting-assistant:${targetLanguage}`
  const config = resolveGeneralAIConfigRoute(loadCustomAIProfile().general)
  // 密钥不参与指纹，也不写入缓存；翻译提示词或思考策略变更时自动失效。
  return fingerprint(JSON.stringify({ cacheVersion: 2, promptVersion: 3, thinkingPolicy: "off-v1",
    protocol: config.protocol, endpoint: getEffectiveGeneralEndpoint(config),
    model: config.model, temperature: config.temperature ?? null,
    ...(targetLanguage === "zh-CN" ? {} : { targetLanguage }) }))
}

function cacheLanguageSuffix(targetLanguage: NovelTranslationTargetLanguage): string {
  return targetLanguage === "zh-CN" ? "" : `-${targetLanguage}`
}

function novelPath(uid: string, novelId: number, targetLanguage: NovelTranslationTargetLanguage): string {
  return `${pixivDataDirectory()}/NovelTranslations/users/${uid}/${novelId}${cacheLanguageSuffix(targetLanguage)}.json`
}

function seriesPath(uid: string, seriesId: number, targetLanguage: NovelTranslationTargetLanguage): string {
  return `${pixivDataDirectory()}/NovelTranslations/users/${uid}/series-${seriesId}${cacheLanguageSuffix(targetLanguage)}.json`
}

function readStored(path: string): StoredTranslation | null {
  try {
    recoverFile(path)
    if (!FileManager.existsSync(path)) return null
    const parsed = JSON.parse(FileManager.readAsStringSync(path, "utf-8")) as StoredTranslation
    return parsed?.version === 2 && parsed.blocks && typeof parsed.blocks === "object" ? parsed : null
  } catch {
    return null
  }
}

/** 拆小也无意义的错误：凭据不对、被限流。403 可能来自内容审查，故不列入。 */
const NON_SPLIT_ERROR_PATTERN = /401|unauthorized|invalid.?api.?key|api.?key|鉴权|429|rate.?limit|限流/i

function cleanError(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error)
  // 供应商报错偶尔包含请求头，持久化前只保留简短、安全的类别。
  if (/拒绝翻译|模型拒绝|拒绝了当前请求|内容安全|content.?filter|content.?policy|safety|refusal/i.test(value)) {
    return "模型拒绝或安全策略拦截，未生成可用译文"
  }
  if (/401|unauthorized|api.?key|鉴权/i.test(value)) return "模型鉴权失败，请检查智能助手设置"
  if (/403/.test(value)) return "服务拒绝请求（403），可能是权限或内容策略限制"
  if (/429|rate.limit|限流/i.test(value)) return "模型限流，请稍后重试"
  if (/timeout|超时|abort/i.test(value)) return "请求超时，请重试"
  if (/译文质量检查失败|链接占位符/.test(value)) return value.slice(0, 160)
  return "翻译失败，请检查网络与模型设置后重试"
}

function glossaryEntries(value: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const line of value.split("\n")) {
    const parts = line.split(/[｜|]/).map((part) => part.trim())
    const source = parts[1]?.trim()
    if (source && parts[2] && source.length <= 100 && parts[2].length <= 100) {
      result.set(source.toLowerCase(), `${parts[0] || "名称"}｜${source}｜${parts[2]}${parts[3] ? `｜${parts[3]}` : ""}`)
    }
  }
  return result
}

function mergeGlossary(series: string, novel: string): string {
  const entries = glossaryEntries(series)
  for (const [source, line] of glossaryEntries(novel)) if (!entries.has(source)) entries.set(source, line)
  return Array.from(entries.values()).slice(0, 120).join("\n")
}

const seriesGlossaries = new Map<string, string>()
export const CACHE_WRITE_WARNING = "本地译文缓存写入失败；当前会话可继续，退出后可能需要重新翻译"

export class NovelTranslationSession {
  private input: NovelTranslationInput
  private uid: string
  private model: string
  private stored: StoredTranslation
  private snapshot: NovelTranslationSnapshot
  private listeners = new Set<(snapshot: NovelTranslationSnapshot) => void>()
  private controllers = new Set<AbortController>()
  private lastScope: "full" | "overview" = "full"
  private runId = 0
  private persistent: boolean

  constructor(input: NovelTranslationInput) {
    const targetLanguage = input.targetLanguage ?? "zh-CN"
    this.input = { ...input, targetLanguage }
    this.uid = resolveEffectiveUID()
    this.model = novelTranslationModelIdentity(targetLanguage)
    this.persistent = isCustomAIConfigured()
    const saved = this.persistent ? readStored(novelPath(this.uid, input.novelId, targetLanguage)) : null
    const source = fingerprint(input.text)
    const titleFingerprint = fingerprint(input.title)
    const captionFingerprint = fingerprint(input.caption ?? "")
    const sameTitle = saved?.titleFingerprint === titleFingerprint
    // 旧缓存没有简介指纹：首次升级时保留昂贵的正文译文，并补生成标题/简介；之后简介变化会正常失效。
    const sameCaption = !saved?.captionFingerprint || saved.captionFingerprint === captionFingerprint
    const sameSeries = (saved?.seriesId ?? null) === (input.seriesId ?? null)
    const sameContext = saved?.source === source && sameTitle && sameCaption
    this.stored = saved?.model === this.model ? { ...saved, source, titleFingerprint, captionFingerprint,
      seriesId: input.seriesId ?? null,
      blocks: sameTitle && sameCaption ? saved.blocks : {},
      translatedTitle: sameContext ? saved.translatedTitle : undefined,
      translatedCaption: sameContext ? saved.translatedCaption : undefined,
      summary: sameContext ? saved.summary : undefined,
      glossary: saved.source === source && sameTitle && sameSeries ? saved.glossary : undefined,
      glossarySkipped: saved.source === source && sameTitle && sameSeries ? saved.glossarySkipped : undefined } : {
      version: 2, model: this.model, source, titleFingerprint, captionFingerprint, seriesId: input.seriesId ?? null,
      mode: saved?.mode ?? "original", blocks: {},
    }
    this.snapshot = this.hydrate()
  }

  private hydrate(): NovelTranslationSnapshot {
    const blocks: Record<string, TranslationBlock> = {}
    let stale = 0
    for (const item of this.input.blocks) {
      const source = fingerprint(item.text)
      const saved = this.stored.blocks[item.id]
      // 账本判定：区分 未完成 / 完成 / 失败 / 失效（源正文或模型配置变化）
      const status = ledgerBlockStatus(saved, source, this.model)
      if (status === "stale") stale += 1
      blocks[item.id] = {
        id: item.id,
        original: item.text,
        kind: item.kind ?? "text",
        translation: status === "done" ? saved?.translation : undefined,
        status: status === "done" ? "done" : status === "failed" ? "error" : "pending",
        error: status === "failed" ? saved?.error : undefined,
        stale: status === "stale" ? true : undefined,
      }
    }
    this.stored.blocks = Object.fromEntries(Object.values(blocks).map((block) => [block.id, {
      source: fingerprint(block.original), translation: block.translation, error: block.error,
      model: this.model,
    }]))
    const inherited = this.currentSeriesGlossary()
    const glossary = this.resolveMergedGlossary(inherited)
    const needsGlossary = this.input.text.length >= 500 || Boolean(this.input.seriesId)
    return this.count({ novelId: this.input.novelId, targetLanguage: this.input.targetLanguage,
      mode: this.stored.mode, running: false, blocks,
      done: 0, total: 0, failed: 0, stale, phase: "idle",
      summaryStatus: this.stored.summary && this.stored.translatedTitle &&
        (!this.input.caption || this.stored.translatedCaption) ? "ready" : "pending",
      glossaryStatus: glossary ? "ready" : needsGlossary && !this.stored.glossarySkipped ? "pending" : "skipped",
      translatedTitle: this.stored.translatedTitle, translatedCaption: this.stored.translatedCaption,
      summary: this.stored.summary, glossary, glossaryCount: glossaryEntries(glossary).size,
      seriesGlossaryCount: glossaryEntries(inherited).size,
      glossaryLocked: Boolean(this.stored.glossaryLocked),
      thinkingNotice: getNovelTranslationThinkingNotice() })
  }

  private count(snapshot: NovelTranslationSnapshot): NovelTranslationSnapshot {
    const blocks = Object.values(snapshot.blocks)
    return { ...snapshot, total: blocks.length, done: blocks.filter((b) => b.status === "done").length,
      failed: blocks.filter((b) => b.status === "error").length,
      stale: blocks.filter((b) => Boolean(b.stale) && b.status !== "done").length }
  }

  private publish(): void {
    this.snapshot = this.count({ ...this.snapshot, blocks: { ...this.snapshot.blocks } })
    for (const listener of this.listeners) listener(this.snapshot)
  }

  private persist(): void {
    this.stored.mode = this.snapshot.mode
    if (!this.persistent) return
    try {
      writeTextSafely(novelPath(this.uid, this.input.novelId, this.input.targetLanguage), JSON.stringify(this.stored))
    } catch {
      this.snapshot = { ...this.snapshot, message: CACHE_WRITE_WARNING }
    }
  }

  getSnapshot(): NovelTranslationSnapshot { return this.snapshot }

  subscribe(listener: (snapshot: NovelTranslationSnapshot) => void): () => void {
    this.listeners.add(listener)
    listener(this.snapshot)
    return () => this.listeners.delete(listener)
  }

  /**
   * 保存用户编辑的术语表，并可锁定。
   * 锁定后不再自动重新生成，且该术语表始终进入翻译 prompt（系列术语只补缺，不覆盖锁定项）。
   */
  setGlossary(raw: string, locked: boolean): void {
    const normalized = mergeLockedGlossary(raw, "")
    this.stored.glossary = normalized || undefined
    this.stored.glossaryLocked = locked && Boolean(normalized)
    this.stored.glossarySkipped = !normalized
    const inherited = this.currentSeriesGlossary()
    const glossary = this.stored.glossary
      ? mergeLockedGlossary(this.stored.glossary, inherited)
      : inherited
    this.snapshot = {
      ...this.snapshot,
      glossary,
      glossaryCount: glossaryEntries(glossary).size,
      seriesGlossaryCount: glossaryEntries(inherited).size,
      glossaryLocked: Boolean(this.stored.glossaryLocked),
      glossaryStatus: glossary ? "ready" : "skipped",
      glossaryError: undefined,
    }
    this.persist()
    this.publish()
  }

  /** 按锁定策略合并本篇术语与系列继承术语 */
  private resolveMergedGlossary(inherited: string): string {
    if (this.stored.glossaryLocked && this.stored.glossary) {
      return mergeLockedGlossary(this.stored.glossary, inherited)
    }
    return mergeGlossary(inherited, this.stored.glossary ?? "")
  }

  /** 当前可用的系列术语（内存缓存优先，其次磁盘） */
  private currentSeriesGlossary(): string {
    if (!this.input.seriesId) return ""
    const seriesKey = `${this.uid}:${this.model}:${this.input.seriesId}`
    const cached = seriesGlossaries.get(seriesKey)
    if (cached !== undefined) return cached
    if (!this.persistent) return ""
    const seriesFile = readStored(seriesPath(this.uid, this.input.seriesId, this.input.targetLanguage))
    return seriesFile?.model === this.model ? seriesFile.glossary ?? "" : ""
  }

  /**
   * 当前翻译供应商（用于「发送范围」提示；只返回类别，不含端点与密钥）。
   */
  currentProviderKind(): TranslationProviderKind {
    if (!isCustomAIConfigured()) return "assistant"
    const config = resolveGeneralAIConfigRoute(loadCustomAIProfile().general)
    switch (config.protocol) {
      case "anthropic":
        return "anthropic"
      case "gemini":
        return "gemini"
      case "openai-chat":
      case "openai-responses":
        return "openai"
      default:
        return "unknown"
    }
  }

  /** 重试全部未完成、失败与失效段落（失效段落必须重译，不能复用旧译文） */
  async retryPending(): Promise<void> {
    await this.start(this.pendingBlockIds())
  }

  /** 需要重新翻译的段落（未完成 / 失败 / 源改动后失效） */
  pendingBlockIds(): string[] {
    return Object.values(this.snapshot.blocks)
      .filter((block) => block.status !== "done")
      .map((block) => block.id)
  }

  /** 发送范围与供应商提示（不含端点与凭据，供 UI 展示） */
  sendScopeNotice(provider: "assistant" | "openai" | "anthropic" | "gemini" | "unknown"): string {
    return translationSendScopeNotice({
      provider,
      title: this.input.title,
      caption: this.input.caption ?? "",
      blocks: this.input.blocks.map((item) => ({ id: item.id, original: item.text, kind: item.kind })),
      targetLanguage: this.input.targetLanguage,
      glossaryCount: this.snapshot.glossaryCount,
    })
  }

  /** 对齐校验回退提示：按块对照，不宣称逐句对齐 */
  alignmentWarnings(): string[] {
    return translationAlignmentWarnings(
      this.input.blocks.map((item) => ({ id: item.id, original: item.text, kind: item.kind })),
      this.snapshot.blocks
    )
  }

  setMode(mode: TranslationDisplayMode): void {
    this.snapshot = { ...this.snapshot, mode }
    this.persist()
    this.publish()
  }

  pause(): void {
    const wasRunning = this.snapshot.running
    this.runId += 1
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
    for (const block of Object.values(this.snapshot.blocks)) if (block.status === "running") block.status = "pending"
    this.snapshot = { ...this.snapshot, running: false, phase: "idle", message: undefined,
      summaryStatus: this.snapshot.summaryStatus === "running" ? "pending" : this.snapshot.summaryStatus,
      glossaryStatus: this.snapshot.glossaryStatus === "running" ? "pending" : this.snapshot.glossaryStatus }
    if (wasRunning) this.persist()
    this.publish()
  }

  clear(): void {
    this.pause()
    this.stored = { version: 2, model: this.model, source: fingerprint(this.input.text),
      titleFingerprint: fingerprint(this.input.title),
      captionFingerprint: fingerprint(this.input.caption ?? ""),
      seriesId: this.input.seriesId ?? null, mode: "original", blocks: {} }
    this.snapshot = this.hydrate()
    this.publish()
  }

  async start(onlyIds?: string[], forceSplit = false): Promise<void> {
    return this.runTranslation("full", onlyIds, forceSplit)
  }

  resumeAfterMinimize(): Promise<void> {
    return this.lastScope === "overview" ? this.startOverview() : this.start()
  }

  async startOverview(): Promise<void> {
    if (this.snapshot.summaryStatus === "ready") return
    return this.runTranslation("overview", [], false)
  }

  private async runTranslation(scope: "full" | "overview", onlyIds?: string[], forceSplit = false): Promise<void> {
    if (this.snapshot.running) return
    if (!isAIAvailable()) {
      this.snapshot = { ...this.snapshot, message: "请先在设置中配置智能助手" }
      this.publish()
      return
    }
    const targets = Object.values(this.snapshot.blocks).filter((b) =>
      onlyIds ? onlyIds.includes(b.id) : b.status !== "done"
    )
    const needsContext = this.snapshot.summaryStatus !== "ready" ||
      this.snapshot.glossaryStatus === "pending" || this.snapshot.glossaryStatus === "error"
    if (targets.length === 0 && !needsContext) return
    this.lastScope = scope
    const run = ++this.runId
    this.snapshot = { ...this.snapshot, running: true, message: undefined }
    this.publish()
    try {
      const contextController = new AbortController()
      this.controllers.add(contextController)
      let context: { summary?: string; glossary?: string }
      try {
        context = await this.getContext(contextController.signal, scope)
      } finally {
        this.controllers.delete(contextController)
      }
      if (run !== this.runId || contextController.signal.aborted) return
      if (targets.length > 0) {
        this.snapshot = { ...this.snapshot, phase: "translating" }
        this.publish()
      }
      let cursor = 0
      const worker = async () => {
        while (run === this.runId && cursor < targets.length) {
          const block = targets[cursor++]
          const controller = new AbortController()
          this.controllers.add(controller)
          block.status = "running"
          block.error = undefined
          block.attempt = { stage: "original", splitPart: 0, splitCompleted: 0 }
          let splitAttempted = false
          this.publish()
          try {
            const options = { title: this.input.title, summary: context.summary, glossary: context.glossary,
              signal: controller.signal, targetLanguage: this.input.targetLanguage, kind: block.kind }
            let translation: string
            try {
              translation = await translateNovelPassage(block.original, options)
            } catch (initialError) {
              if (run !== this.runId || controller.signal.aborted) return
              const errorText = initialError instanceof Error ? initialError.message : String(initialError)
              // 用户暂停/取消已由外层 signal 提前返回；请求自身的超时也会以 AbortError 结束，
              // 因此这里不再排除 abort，只跳过鉴权、限流与过短块。
              const retryable = block.kind === "text" && block.original.length >= 60 &&
                (forceSplit || !NON_SPLIT_ERROR_PATTERN.test(errorText))
              const split = retryable ? splitNovelPassageIntoThree(block.original) : null
              if (!split) throw initialError
              splitAttempted = true
              const translatedParts: string[] = []
              for (const part of split.parts) {
                if (run !== this.runId || controller.signal.aborted) return
                block.attempt = { stage: "split", splitPart: translatedParts.length + 1,
                  splitCompleted: translatedParts.length }
                this.publish()
                // 子段直达单块翻译接口，不再进入本层失败拆分，保证原块最多三分一次。
                translatedParts.push(await translateNovelPassage(part, options))
                if (run !== this.runId || controller.signal.aborted) return
                block.attempt = { stage: "split", splitPart: translatedParts.length,
                  splitCompleted: translatedParts.length }
              }
              block.attempt = { stage: "merge", splitPart: 3, splitCompleted: 3 }
              this.publish()
              translation = translatedParts[0] + split.separators[0] +
                translatedParts[1] + split.separators[1] + translatedParts[2]
              validateNovelTranslation(block.original, translation,
                this.input.targetLanguage, block.kind)
            }
            if (run !== this.runId || controller.signal.aborted) return
            if (!translation.trim()) throw new Error("empty translation")
            block.translation = translation.trim()
            block.status = "done"
            block.stale = false
            this.stored.blocks[block.id] = {
              source: fingerprint(block.original),
              translation: block.translation,
              model: this.model,
            }
          } catch (error) {
            if (run !== this.runId || controller.signal.aborted) return
            block.status = "error"
            const reason = cleanError(error)
            // 区分「原块失败」「拆分后仍失败」「未达拆分条件」，便于判断拆分是否真的触发。
            const skipped = block.kind !== "text" ? ""
              : block.original.length < 60 ? "（未拆分：原文过短）"
              : !forceSplit && NON_SPLIT_ERROR_PATTERN.test(error instanceof Error ? error.message : String(error)) ? "（未拆分：鉴权或限流）"
              : ""
            const splitDetail = block.attempt?.stage === "merge" ? "三段完成，合并校验失败"
              : `第 ${block.attempt?.splitPart ?? 1}/3 段失败，完成 ${block.attempt?.splitCompleted ?? 0}/3`
            block.error = splitAttempted ? `${reason}（已拆分重试：${splitDetail}）` : `${reason}${skipped}`
            this.stored.blocks[block.id] = {
              source: fingerprint(block.original),
              error: block.error,
              model: this.model,
            }
          } finally {
            this.controllers.delete(controller)
            if (run === this.runId) {
              this.persist()
              this.publish()
            }
          }
        }
      }
      await Promise.all([worker(), worker()])
    } catch (error) {
      if (run === this.runId) this.snapshot = { ...this.snapshot, message: cleanError(error) }
    } finally {
      if (run === this.runId) {
        this.snapshot = { ...this.snapshot, running: false, phase: "idle" }
        this.persist()
        this.publish()
      }
    }
  }

  async retry(blockId: string): Promise<void> { await this.start([blockId], true) }

  private async getContext(signal: { aborted: boolean; addEventListener?: any; removeEventListener?: any }, scope: "full" | "overview"): Promise<{ summary?: string; glossary?: string }> {
    const needsGlossary = this.input.text.length >= 500 || Boolean(this.input.seriesId)
    const seriesKey = this.input.seriesId ? `${this.uid}:${this.model}:${this.input.seriesId}` : ""
    const seriesFile = this.input.seriesId && this.persistent
      ? readStored(seriesPath(this.uid, this.input.seriesId, this.input.targetLanguage)) : null
    const inherited = seriesKey
      ? seriesGlossaries.get(seriesKey) ?? (seriesFile?.model === this.model ? seriesFile.glossary ?? "" : "")
      : ""
    if (!this.stored.summary || !this.stored.translatedTitle ||
      (this.input.caption && !this.stored.translatedCaption)) {
      this.snapshot = { ...this.snapshot, phase: "summary", summaryStatus: "running", summaryError: undefined }
      this.publish()
      try {
        const context = await generateNovelTranslationContext(this.input.title, this.input.caption, this.input.text, {
          summary: true, glossary: false, targetLanguage: this.input.targetLanguage,
        }, signal)
        if (signal.aborted) return {}
        if (!context.summary || !context.translatedTitle ||
          (this.input.caption && !context.translatedCaption)) throw new Error("标题、简介或摘要为空")
        this.stored.translatedTitle = context.translatedTitle
        this.stored.translatedCaption = context.translatedCaption
        this.stored.summary = context.summary
        this.snapshot = { ...this.snapshot, translatedTitle: context.translatedTitle,
          translatedCaption: context.translatedCaption, summary: context.summary, summaryStatus: "ready",
          summaryError: undefined }
        this.persist(); this.publish()
      } catch (error) {
        if (signal.aborted) return {}
        this.snapshot = { ...this.snapshot, summaryStatus: "error", summaryError: cleanError(error) }
        this.publish()
      }
    }
    if (scope === "overview") return { summary: this.stored.summary }
    if (needsGlossary && !this.stored.glossaryLocked &&
      !this.stored.glossary && !this.stored.glossarySkipped && !signal.aborted) {
      this.snapshot = { ...this.snapshot, phase: "glossary", glossaryStatus: "running", glossaryError: undefined }
      this.publish()
      try {
        const context = await generateNovelTranslationContext(this.input.title, this.input.caption, this.input.text, {
          summary: false, glossary: true, knownGlossary: inherited,
          targetLanguage: this.input.targetLanguage,
        }, signal)
        if (signal.aborted) return {}
        const normalized = mergeGlossary("", context.glossary ?? "")
        if (!normalized && !/^(?:无|没有|none|no terms?)[。.!\s]*$/i.test(context.glossary?.trim() ?? "")) {
          throw new Error("术语表格式无效")
        }
        this.stored.glossary = normalized || undefined
        this.stored.glossarySkipped = !normalized
        this.snapshot = { ...this.snapshot, glossaryStatus: normalized || inherited ? "ready" : "skipped",
          glossaryError: undefined }
        this.persist(); this.publish()
      } catch (error) {
        if (signal.aborted) return {}
        this.snapshot = { ...this.snapshot, glossaryStatus: "error", glossaryError: cleanError(error) }
        this.publish()
      }
    }
    let latestInherited = inherited
    let glossary = this.resolveMergedGlossary(inherited)
    if (this.input.seriesId) {
      const path = seriesPath(this.uid, this.input.seriesId, this.input.targetLanguage)
      // 其他章节可能在摘要/术语生成期间写入了新词，提交前重新读取并合并。
      const latestSeriesFile = this.persistent ? readStored(path) : null
      latestInherited = seriesGlossaries.get(seriesKey)
        ?? (latestSeriesFile?.model === this.model ? latestSeriesFile.glossary ?? "" : "")
      glossary = this.resolveMergedGlossary(latestInherited)
      if (glossary) {
        seriesGlossaries.set(seriesKey, glossary)
        if (this.persistent) {
          try {
            writeTextSafely(path, JSON.stringify({ version: 2, model: this.model,
              source: "series", seriesId: this.input.seriesId, mode: "original", blocks: {}, glossary }))
          } catch {
            this.snapshot = { ...this.snapshot, message: CACHE_WRITE_WARNING }
          }
        }
      }
    }
    if (signal.aborted) return {}
    this.snapshot = { ...this.snapshot, translatedTitle: this.stored.translatedTitle,
      translatedCaption: this.stored.translatedCaption, summary: this.stored.summary, glossary,
      glossaryCount: glossaryEntries(glossary).size,
      seriesGlossaryCount: glossaryEntries(latestInherited).size,
      glossaryStatus: glossary ? "ready" : this.snapshot.glossaryStatus }
    this.publish()
    return { summary: this.stored.summary, glossary }
  }
}

const sessions = new Map<string, NovelTranslationSession>()
const resumeAfterMinimize = new Set<NovelTranslationSession>()

export function getNovelTranslationSession(input: NovelTranslationInput): NovelTranslationSession {
  const owner = `${resolveEffectiveUID()}:${input.novelId}:`
  const key = `${owner}${novelTranslationModelIdentity(input.targetLanguage ?? "zh-CN")}:${input.seriesId ?? 0}:${fingerprint(input.title)}:${fingerprint(input.caption ?? "")}:${fingerprint(input.text)}:${fingerprint(JSON.stringify(input.blocks))}`
  let session = sessions.get(key)
  if (!session) {
    // 同一本小说的新原文或新模型不得与旧请求同时写入同一个缓存文件。
    for (const [oldKey, oldSession] of sessions) {
      if (oldKey.startsWith(owner)) {
        oldSession.pause()
        sessions.delete(oldKey)
        resumeAfterMinimize.delete(oldSession)
      }
    }
    session = new NovelTranslationSession(input)
    sessions.set(key, session)
  }
  return session
}

export function pauseAllNovelTranslations(): void {
  for (const session of sessions.values()) {
    if (session.getSnapshot().running) {
      resumeAfterMinimize.add(session)
      session.pause()
    }
  }
}

export function resumeMinimizedNovelTranslations(): void {
  for (const session of resumeAfterMinimize) void session.resumeAfterMinimize()
  resumeAfterMinimize.clear()
}

/** 登录账号或文本模型变化后，停止旧请求并丢弃其内存视图；磁盘缓存仍按账号和模型隔离。 */
export function discardNovelTranslationSessions(): void {
  for (const session of sessions.values()) session.pause()
  sessions.clear()
  resumeAfterMinimize.clear()
  seriesGlossaries.clear()
}

export function novelTranslationCacheUsage(): { count: number; bytes: number } {
  const dir = `${pixivDataDirectory()}/NovelTranslations/users/${resolveEffectiveUID()}`
  if (!FileManager.existsSync(dir)) return { count: 0, bytes: 0 }
  let count = 0
  let bytes = 0
  for (const name of FileManager.readDirectorySync(dir, false)) {
    if (!/^(?:\d+|series-\d+)(?:-[A-Za-z-]+)?\.json(?:\.bak)?$/.test(name)) continue
    const path = `${dir}/${name}`
    if (FileManager.isDirectorySync(path)) continue
    count += 1
    bytes += FileManager.statSync(path).size || 0
  }
  return { count, bytes }
}

export function clearNovelTranslationCache(): void {
  const uid = resolveEffectiveUID()
  for (const key of seriesGlossaries.keys()) if (key.startsWith(`${uid}:`)) seriesGlossaries.delete(key)
  for (const [key, session] of sessions) {
    if (key.startsWith(`${uid}:`)) {
      session.clear()
      sessions.delete(key)
      resumeAfterMinimize.delete(session)
    }
  }
  const dir = `${pixivDataDirectory()}/NovelTranslations/users/${uid}`
  if (!FileManager.existsSync(dir)) return
  for (const name of FileManager.readDirectorySync(dir, false)) {
    if (!/^(?:\d+|series-\d+)(?:-[A-Za-z-]+)?\.json(?:\.bak)?$/.test(name)) continue
    const path = `${dir}/${name}`
    if (!FileManager.isDirectorySync(path)) FileManager.removeSync(path)
  }
}
