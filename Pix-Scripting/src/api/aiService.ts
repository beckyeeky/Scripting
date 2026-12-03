/**
 * AI 服务核心层：负责文本清洗、语义分块、流式翻译、OCR识别与总结续写
 * 支持优先调度自定义 AI 协议 (OpenAI Responses / Chat, Gemini, Claude, DALL-E, FLUX 等)，
 * 并向下兼容回退原生 Assistant.requestStreaming
 */
import { AbortController } from "scripting"
import { loadImage, imageUrlOf } from "../image/imageLoader"
import type { PixivIllustration } from "../types"
import { isScriptingPro } from "../platform/pro"
import {
  loadCustomAIProfile,
  isCustomAIConfigured,
  getEffectiveImageGenKey,
  getEffectiveImageGenEndpoint,
} from "../store/customAI"
import {
  streamCustomChat,
  requestCustomImageGen,
  createLinkedAbortController,
  resolveGeneralAIConfigRoute,
  type AdapterMessage,
  type AdapterMessageContentPart,
  type SignalLike,
} from "./aiAdapters"
import { translationThinkingControl } from "./aiAdapters/translationThinking"
import {
  NOVEL_TRANSLATION_TARGETS,
  type NovelTranslationTargetLanguage,
} from "../store/novelReaderSettings"

const globalAITaskControllers = new Set<AbortController>()

/**
 * 瞬间中止所有全局正在进行的 AI 任务与网络长连接
 */
export function abortAllAITasks(): void {
  for (const controller of globalAITaskControllers) {
    try {
      controller.abort()
    } catch {}
  }
  globalAITaskControllers.clear()
}

/**
 * 检查 AI 服务是否可用：
 * 1. 优先检查自定义 AI 是否有效配置（无需 PRO 会员）
 * 2. 否则检查用户是否具备 Scripting PRO 且原生 Assistant 可用
 */
export function isAIAvailable(): boolean {
  if (isCustomAIConfigured()) {
    return true
  }
  if (isScriptingPro()) {
    try {
      return typeof Assistant !== "undefined" && Boolean(Assistant.isAvailable)
    } catch {
      return false
    }
  }
  return false
}

/**
 * 获取友好的 AI 不可用引导提示
 */
export function getAIUnavailableErrorMessage(): string {
  if (isScriptingPro()) {
    return "Scripting 原生 AI 助手未配置或暂不可用，请在 Scripting App 设置中配置模型，或在 Pix-Scripting「设置 ➔ 智能助手」中开启自定义模型。"
  }
  return "当前未检测到 Scripting PRO 会员。您可以前往「设置 ➔ 智能助手」开启自定义 AI 模型并填入您的 API 密钥（支持 DeepSeek、OpenAI、Gemini、Claude 等），即可免费解锁完整 AI 功能。"
}

/**
 * 清洗简介中的 HTML 标签与实体符号
 */
export function cleanHtmlCaption(caption: string | null | undefined): string {
  if (!caption) return ""
  return caption
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<a\s+(?:[^>]*?\s+)?href=(["'])(.*?)\1[^>]*?>(.*?)<\/a>/gi, "$3")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

/**
 * 清洗 Pixiv 小说文本：
 * 1. 去除插图引用标记（例如 [[jumpimage:1]]、[pixivimage:xxx] 等）
 * 2. 将注音 [[rb: 汉字 > 假名]] 转换为标准汉字或注音
 * 3. 规范化连续换行
 */
export function cleanNovelTextForAI(rawText: string | null | undefined): string {
  if (!rawText) return ""
  let cleaned = rawText
    .replace(/\[\[jumpimage:\s*\d+\s*\]\]/gi, "")
    .replace(/\[pixivimage:\s*\d+(?:-\d+)?\s*\]/gi, "")
    .replace(/\[uploadedimage:\s*\d+\s*\]/gi, "")
    .replace(
      /\[\[rb:\s*([^\r\n>\]]+?)\s*(?:>|&gt;)\s*([^\r\n\]]+?)\s*\]\]/gi,
      (_, kanji: string) => kanji.trim()
    )
    .replace(
      /\[\[emphasismark:\s*([^\r\n>\]]+?)\s*(?:>|&gt;)\s*[^\]\r\n]*?\s*\]\]/gi,
      (_, text: string) => text.trim()
    )
  for (let pass = 0; pass < 3; pass++) {
    const next = cleaned.replace(
      /(?:\[{1,2}|［{1,2})[bBiI]\s*[:：]\s*((?:\[\[rb:[^\r\n]+?\]\]|[^\]］\r\n])+?)(?:\]{1,2}|］{1,2})/g,
      "$1"
    )
    if (next === cleaned) break
    cleaned = next
  }
  return cleaned
    .replace(/\r\n/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim()
}

/**
 * 语义平滑分块算法：
 * 将长文本按段落自然切分为 1500~2200 字左右的安全块，避免模型输出截断与漏译
 */
export function splitNovelChunks(text: string, targetSize = 1800): string[] {
  if (!text) return []
  if (text.length <= targetSize * 1.3) {
    return [text]
  }

  const chunks: string[] = []
  const paragraphs = text.split(/\n+/)
  let currentChunk = ""

  for (const para of paragraphs) {
    const trimmed = para.trim()
    if (!trimmed) continue

    if (currentChunk.length + trimmed.length + 1 <= targetSize) {
      currentChunk += (currentChunk ? "\n\n" : "") + trimmed
    } else {
      if (currentChunk) {
        chunks.push(currentChunk)
        currentChunk = ""
      }

      if (trimmed.length > targetSize) {
        const sentences = trimmed.split(/(?<=[。！？\n])/)
        let temp = ""
        for (const sent of sentences) {
          if (sent.length > targetSize) {
            if (temp) {
              chunks.push(temp)
              temp = ""
            }
            for (let offset = 0; offset < sent.length; offset += targetSize) {
              const piece = sent.slice(offset, offset + targetSize)
              if (piece.length === targetSize) chunks.push(piece)
              else temp = piece
            }
          } else if (temp.length + sent.length <= targetSize) {
            temp += sent
          } else {
            if (temp) chunks.push(temp)
            temp = sent
          }
        }
        if (temp) {
          currentChunk = temp
        }
      } else {
        currentChunk = trimmed
      }
    }
  }

  if (currentChunk) {
    chunks.push(currentChunk)
  }

  return chunks.length > 0 ? chunks : [text]
}

export interface StreamTranslateOptions {
  onChunk: (chunkText: string) => void
  onProgress?: (info: { chunkIndex: number; totalChunks: number; percent: number }) => void
  signal?: { aborted?: boolean }
}

/**
 * 剥离文本中的思维链标签（支持 <think>, <thought>, <thinking>）
 */
export function stripThinkingTags(text: string): string {
  if (!text) return ""
  return text
    .replace(/<(?:think|thought|thinking)>[\s\S]*?<\/(?:think|thought|thinking)>/gi, "")
    .replace(/^<(?:think|thought|thinking)>[\s\S]*$/gi, "")
    .trim()
}

/**
 * 流式文本提取器：实时过滤嵌入在正文流中的 <think>...</think> 思考内容
 */
export class StreamingContentFilter {
  private rawBuffer = ""

  push(chunk: string): { cleanText: string } {
    this.rawBuffer += chunk

    const thinkStartMatch = this.rawBuffer.match(/<(?:think|thought|thinking)>/i)
    if (thinkStartMatch && thinkStartMatch.index !== undefined) {
      const matchTag = thinkStartMatch[0].replace(/[<>]/g, "").toLowerCase()
      const endTag = `</${matchTag}>`
      const endTagIndex = this.rawBuffer.toLowerCase().indexOf(endTag)

      if (endTagIndex !== -1) {
        const afterEnd = this.rawBuffer.slice(endTagIndex + endTag.length)
        const beforeStart = this.rawBuffer.slice(0, thinkStartMatch.index)
        const clean = (beforeStart + afterEnd).trimStart()
        return {
          cleanText: clean,
        }
      } else {
        const beforeStart = this.rawBuffer.slice(0, thinkStartMatch.index)
        return {
          cleanText: beforeStart.trimStart(),
        }
      }
    }

    return {
      cleanText: this.rawBuffer,
    }
  }

  getFinalCleanText(): string {
    return stripThinkingTags(this.rawBuffer)
  }
}

/**
 * 内部统一流式调度执行器（优先自定义 AI，回退原生 Assistant）
 */
async function executeUniversalAI(params: {
  systemPrompt?: string
  messages: AdapterMessage[]
  temperature?: number
  disableThinking?: boolean
  options: {
    onChunk: (chunkText: string) => void
    onReasoning?: (reasoningText: string) => void
    onImage?: (image: { base64: string; mediaType: string }) => void
    signal?: SignalLike
  }
}): Promise<string> {
  const { systemPrompt, messages, temperature, disableThinking, options } = params

  if (options.signal?.aborted) {
    return ""
  }

  const { controller, cleanup } = createLinkedAbortController(options.signal)
  globalAITaskControllers.add(controller)

  try {
    const contentFilter = new StreamingContentFilter()

    if (isCustomAIConfigured()) {
      const profile = loadCustomAIProfile()
      let reasoningOutput = ""

      const res = await streamCustomChat(profile.general, {
        systemPrompt,
        messages,
        temperature,
        disableThinking,
        signal: controller.signal,
        onChunk: (delta) => {
          if (controller.signal.aborted) return
          const { cleanText } = contentFilter.push(delta)
          if (cleanText) {
            options.onChunk(cleanText)
          }
        },
        onReasoning: (reasoning) => {
          if (controller.signal.aborted) return
          reasoningOutput += reasoning
          options.onReasoning?.(reasoning)
        },
        onImage: (img) => {
          options.onImage?.(img)
        },
        requestImageOutput: Boolean(options.onImage),
      })

      const finalClean = contentFilter.getFinalCleanText() || stripThinkingTags(res.text)
      if (!finalClean && res.images.length === 0) {
        throw new Error("AI 模型未返回可用正文或图片")
      }
      return finalClean
    }

    if (isScriptingPro() && typeof Assistant !== "undefined" && Boolean(Assistant.isAvailable)) {
      let receivedNativeImage = false
      let reasoningOutput = ""

      const assistantMessages = messages.map((m) => {
        if (typeof m.content === "string") {
          return { role: m.role, content: m.content }
        }
        const parts = m.content.map((part) => {
          if (part.type === "text") {
            return { type: "text", content: part.text || "" }
          }
          const mime = part.mimeType || "image/jpeg"
          const dataUri = part.imageBase64?.startsWith("data:")
            ? part.imageBase64
            : `data:${mime};base64,${part.imageBase64 || ""}`
          return { type: "image", content: dataUri }
        })
        return { role: m.role, content: parts }
      })

      const stream = await Assistant.requestStreaming({
        systemPrompt,
        messages: assistantMessages as any,
      })

      for await (const chunk of stream) {
        if (controller.signal.aborted) break

        if (chunk.type === "text" && chunk.content) {
          const { cleanText } = contentFilter.push(chunk.content)
          if (cleanText) {
            options.onChunk(cleanText)
          }
        } else if (chunk.type === "reasoning" && chunk.content) {
          reasoningOutput += chunk.content
          options.onReasoning?.(chunk.content)
        } else if (chunk.type === "image" && chunk.content) {
          receivedNativeImage = true
          options.onImage?.({
            base64: chunk.content.data,
            mediaType: chunk.content.mediaType || "image/png",
          })
        }
      }

      const finalClean = contentFilter.getFinalCleanText()
      if (!finalClean && !receivedNativeImage) {
        throw new Error("Scripting 原生 AI 未返回可用正文或图片")
      }
      return finalClean
    }

    throw new Error(getAIUnavailableErrorMessage())
  } finally {
    globalAITaskControllers.delete(controller)
    cleanup()
  }
}

export function getNovelTranslationThinkingNotice(): string {
  if (!isCustomAIConfigured()) return "原生助手不提供关闭思考参数；无法确认模型，译文仅本次会话缓存"
  const config = resolveGeneralAIConfigRoute(loadCustomAIProfile().general)
  return translationThinkingControl(config).label
}

/**
 * 流式翻译短文本（如简介、标题）
 */
export async function streamTranslateText(
  text: string,
  options: StreamTranslateOptions
): Promise<string> {
  if (!text || !text.trim()) return ""
  if (options.signal?.aborted) return ""
  if (!isAIAvailable()) {
    throw new Error(getAIUnavailableErrorMessage())
  }

  const systemPrompt =
    "你是一位资深且精准的ACG多语言翻译专家。请自动识别用户提供的Pixiv作品简介或文本的源语言（如日文、英文、韩文等），并将其翻译为自然、地道、信达雅的简体中文。\n" +
    "要求：\n" +
    "1. 保持原文的语气、排版、换行与二次元ACG语境。\n" +
    "2. 人名、社团名、展会名等专有名词保留规范称呼。\n" +
    "3. 直接输出翻译后的中文，不要输出任何多余的解释、前缀或开场白。"

  return executeUniversalAI({
    systemPrompt,
    messages: [
      {
        role: "user",
        content: `请翻译以下内容：\n\n${text}`,
      },
    ],
    options: {
      onChunk: options.onChunk,
      signal: options.signal,
    },
  })
}

/**
 * 流式分块翻译长篇小说（自动处理分块和上下文连贯性）
 */
export async function streamTranslateNovel(
  rawText: string,
  options: StreamTranslateOptions
): Promise<string> {
  const cleaned = cleanNovelTextForAI(rawText)
  if (!cleaned) return ""
  if (options.signal?.aborted) return ""
  if (!isAIAvailable()) {
    throw new Error(getAIUnavailableErrorMessage())
  }

  const chunks = splitNovelChunks(cleaned, 1800)
  const totalChunks = chunks.length
  let accumulatedResult = ""
  let previousContextTail = ""

  const baseSystemPrompt =
    "你是一位卓越的二次元轻小说与同人文翻译家。请自动识别以下小说正文的源语言（如日文、英文、韩文等），并将其翻译为流畅优美、人物语气鲜明、符合轻小说阅读习惯的简体中文。\n" +
    "要求：\n" +
    "1. 保留原本的段落换行与对话语气。\n" +
    "2. 保持前后角色称谓、专有名词与人称代词的一致性。\n" +
    "3. 严禁遗漏任何正文细节，直接输出正文译文，严禁包含任何前缀、附注或多余寒暄。"

  for (let i = 0; i < totalChunks; i++) {
    if (options.signal?.aborted) break

    if (options.onProgress) {
      options.onProgress({
        chunkIndex: i + 1,
        totalChunks,
        percent: Math.round(((i + 1) / totalChunks) * 100),
      })
    }

    const currentChunk = chunks[i]
    let userPrompt = ""
    if (previousContextTail) {
      userPrompt += `【前文背景参考（仅用于理解上下文与人称，不要翻译本段）：】\n${previousContextTail}\n\n`
    }
    userPrompt += `【请完整翻译以下正文第 ${i + 1}/${totalChunks} 部分：】\n${currentChunk}`

    let chunkOutput = ""
    const chunkResult = await executeUniversalAI({
      systemPrompt: baseSystemPrompt,
      messages: [
        {
          role: "user",
          content: userPrompt,
        },
      ],
      options: {
        onChunk: (text) => {
          chunkOutput = text
          const currentCombined = accumulatedResult
            ? accumulatedResult + "\n\n" + chunkOutput
            : chunkOutput
          options.onChunk(currentCombined)
        },
        signal: options.signal,
      },
    })

    if (options.signal?.aborted) break

    accumulatedResult = accumulatedResult
      ? accumulatedResult + "\n\n" + (chunkOutput || chunkResult)
      : (chunkOutput || chunkResult)

    previousContextTail = currentChunk.slice(-150)
  }

  return accumulatedResult
}

function novelTranslationTargetName(target: NovelTranslationTargetLanguage): string {
  return NOVEL_TRANSLATION_TARGETS.find((item) => item.id === target)?.promptName
    ?? NOVEL_TRANSLATION_TARGETS[0].promptName
}

function translationQualityError(reason: string): never {
  throw new Error(`译文质量检查失败：${reason}`)
}

/** 对明显漏译、异常长度、模型寒暄和重复输出做保守检查。 */
export function validateNovelTranslation(
  original: string,
  translated: string,
  targetLanguage: NovelTranslationTargetLanguage = "zh-CN",
  kind: "text" | "chapter" = "text"
): void {
  const output = translated.trim()
  if (!output) translationQualityError("模型返回空译文")
  // 只匹配开头明确针对翻译任务的拒绝，不因小说人物说「无法/抱歉」就拦截。
  const replyHead = output.slice(0, 400)
  if (/^(?:(?:很|非常)?抱歉[，,。!！\s]*|对不起[，,。!！\s]*)?(?:我(?:目前|暂时)?(?:无法|不能|不便)|无法|不能)(?:为(?:你|您))?(?:提供|协助|帮助|继续|进行|直接)?(?:对)?(?:这段|该段|上述|所提供的|提供的)?(?:内容|文本|文字|小说)?(?:的)?(?:完整|逐字|直接|全文)?翻译/u.test(replyHead) ||
    /^(?:(?:i(?:['’]m| am) )?sorry[,!.\s]*)?i (?:cannot|can't|am unable to|won't) (?:translate\b|provide (?:a |the )?(?:full |complete )?translation\b|(?:help|assist)(?: you)? (?:with )?(?:translating|translation|this translation)\b)/i.test(replyHead)) {
    translationQualityError("模型返回拒绝翻译说明，而非译文")
  }
  if (/^(?:以下是|这是|翻译结果|译文|translation)\s*[:：]/i.test(output)) {
    translationQualityError("模型输出了额外说明")
  }
  const sourceLength = Array.from(original.replace(/[\s\p{P}\p{S}]/gu, "")).length
  const outputLength = Array.from(output.replace(/[\s\p{P}\p{S}]/gu, "")).length
  if (kind === "text" && sourceLength >= 80) {
    const ratio = outputLength / Math.max(sourceLength, 1)
    if (ratio < 0.15) translationQualityError("译文过短，可能存在漏译")
    if (ratio > 5.5) translationQualityError("译文过长，可能混入解释或重复内容")
  }
  const foreignScript = targetLanguage === "en"
    ? /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u
    : targetLanguage === "ja"
    ? /[\uac00-\ud7af]|[A-Za-z]{4,}/u
    : targetLanguage === "ko"
    ? /[\u3040-\u30ff]|[A-Za-z]{4,}/u
    : /[\u3040-\u30ff\uac00-\ud7af]|[A-Za-z]{4,}/u
  if (sourceLength >= 40 && foreignScript.test(original) && original.trim() === output) {
    translationQualityError("译文与外语原文完全相同")
  }
  const countMatches = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0
  if (kind === "text") {
    if (targetLanguage === "zh-CN" || targetLanguage === "zh-TW") {
      const sourceKana = countMatches(original, /[\u3040-\u309f\u30a0-\u30ff]/g)
      const outputKana = countMatches(output, /[\u3040-\u309f\u30a0-\u30ff]/g)
      if (sourceKana >= 40 && outputKana >= 30 && outputKana / sourceKana >= 0.65) {
        translationQualityError("译文包含大量未翻译的原文内容")
      }
    } else if (targetLanguage === "en") {
      const sourceNonLatin = countMatches(original, /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g)
      const outputNonLatin = countMatches(output, /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g)
      if (sourceNonLatin >= 40 && outputNonLatin >= 30 && outputNonLatin / sourceNonLatin >= 0.65) {
        translationQualityError("译文包含大量未翻译的原文内容")
      }
    }
  }
  // 小说本来就可能连续重复台词。按源文重复组的次数预算逐组匹配，
  // 只拦新增/放大的重复；短句不能先过滤，否则夹在长句之间的短句会被误删。
  const repeatRuns = (text: string, minLength: number): number[] => {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    const runs: number[] = []
    let previous = ""
    let count = 0
    const flush = () => { if (count >= 3 && previous.length >= minLength) runs.push(count) }
    for (const line of lines) {
      if (line === previous) count++
      else { flush(); previous = line; count = 1 }
    }
    flush()
    return runs.sort((a, b) => a - b)
  }
  const sourceRuns = repeatRuns(original, 0)
  for (const count of repeatRuns(output, 12)) {
    const match = sourceRuns.findIndex((allowed) => allowed >= count)
    if (match < 0) translationQualityError("检测到原文不存在或次数增加的连续重复内容")
    sourceRuns.splice(match, 1)
  }
}

type SplitNovelPassageRetry = {
  parts: [string, string, string]
  separators: [string, string]
}

function tokenizeNovelPassageForSplit(text: string): string[] {
  const tokens: string[] = []
  const protectedPattern = /\[\[(?:jumpuri|rb|emphasismark):[^\]]+\]\]|\[(?:uploadedimage|pixivimage|jump|newpage|chapter)\s*[:：]?[^\]]*\]/gi
  let cursor = 0
  for (const match of text.matchAll(protectedPattern)) {
    const index = match.index ?? cursor
    tokens.push(...Array.from(text.slice(cursor, index)), match[0])
    cursor = index + match[0].length
  }
  tokens.push(...Array.from(text.slice(cursor)))
  return tokens
}

function splitBoundaryPriority(previousToken: string): number {
  if (/\n$/u.test(previousToken)) return 3
  if (/[。！？!?；;]$/u.test(previousToken)) return 2
  if (/[,，、:：\s]$/u.test(previousToken)) return 1
  return 0
}

function findNovelSplitBoundary(tokens: string[], target: number, minimum: number, maximum: number): number {
  const center = Math.max(minimum, Math.min(maximum, Math.round(target)))
  const radius = Math.max(1, Math.ceil(tokens.length / 6))
  for (let priority = 3; priority >= 1; priority--) {
    for (let distance = 0; distance <= radius; distance++) {
      const candidates = distance === 0 ? [center] : [center - distance, center + distance]
      for (const candidate of candidates) {
        if (candidate < minimum || candidate > maximum) continue
        if (splitBoundaryPriority(tokens[candidate - 1]) === priority) return candidate
      }
    }
  }
  return center
}

/** 原块失败时仅使用一次；保护 Pixiv 标记并保留三段接缝空白。 */
export function splitNovelPassageIntoThree(text: string): SplitNovelPassageRetry | null {
  const tokens = tokenizeNovelPassageForSplit(text)
  if (tokens.length < 3) return null
  const first = findNovelSplitBoundary(tokens, tokens.length / 3, 1, tokens.length - 2)
  const second = findNovelSplitBoundary(tokens, tokens.length * 2 / 3, first + 1, tokens.length - 1)
  const raw = [tokens.slice(0, first).join(""), tokens.slice(first, second).join(""), tokens.slice(second).join("")]
  const separators: [string, string] = ["", ""]
  const parts = raw.map((part, index) => {
    let content = part
    if (index > 0) {
      const leading = content.match(/^\s+/u)?.[0] ?? ""
      separators[index - 1] += leading
      content = content.slice(leading.length)
    }
    if (index < raw.length - 1) {
      const trailing = content.match(/\s+$/u)?.[0] ?? ""
      separators[index] = trailing + separators[index]
      content = content.slice(0, content.length - trailing.length)
    }
    return content
  })
  if (parts.some((part) => !part)) return null
  return { parts: parts as [string, string, string], separators }
}

/** 小说阅读器使用的单块翻译；阅读器的分块和位置由上层保持不变。 */
export async function translateNovelPassage(
  original: string,
  options: {
    title: string
    summary?: string
    glossary?: string
    signal?: SignalLike
    targetLanguage?: NovelTranslationTargetLanguage
    kind?: "text" | "chapter"
  }
): Promise<string> {
  if (original.length > 2200) {
    let splitAt = original.lastIndexOf("\n", 1800)
    if (splitAt < 600) {
      splitAt = Math.max(...["。", "！", "？", "!", "?"].map((mark) => original.lastIndexOf(mark, 1800)))
      splitAt = splitAt >= 600 ? splitAt + 1 : 1800
    }
    // 不在 Pixiv 的注音/着重号/链接标记中间截断。
    for (const match of original.matchAll(/\[\[(?:jumpuri|rb|emphasismark):[^\]]+\]\]/gi)) {
      const start = match.index ?? 0
      if (start < splitAt && start + match[0].length > splitAt) {
        splitAt = start >= 600 ? start : start + match[0].length
        break
      }
    }
    if (splitAt > 0 && splitAt < original.length) {
      // 译文会 trim，故把接缝处的空白留在拆分层；连续空行不能只保留一行。
      while (splitAt > 600 && /[\s\u3000]/.test(original[splitAt - 1])) splitAt--
      const separator = original.slice(splitAt).match(/^[\s\u3000]*/)?.[0] ?? ""
      const first = await translateNovelPassage(original.slice(0, splitAt), options)
      const rest = await translateNovelPassage(original.slice(splitAt + separator.length), options)
      return first + separator + rest
    }
  }
  const protectedLinks: string[] = []
  const targetLanguage = options.targetLanguage ?? "zh-CN"
  const targetName = novelTranslationTargetName(targetLanguage)
  const source = original
    .replace(/\[\[jumpuri:[^\]]+\]\]/gi, (link) => {
      const index = protectedLinks.push(link) - 1
      return `__PIXIV_LINK_${index}__`
    })
    .replace(/\[\[rb:\s*([^\r\n>\]]+?)\s*(?:>|&gt;)\s*([^\]\r\n]+?)\s*\]\]/gi, (_, text: string, ruby: string) => `${text.trim()}（${ruby.trim()}）`)
    .replace(/\[\[emphasismark:\s*([^\r\n>\]]+?)\s*(?:>|&gt;)\s*[^\]\r\n]*?\s*\]\]/gi, (_, text: string) => text.trim())

  const prompt = [
    `作品：《${options.title}》`,
    options.summary ? `故事背景（仅供参考）：\n${options.summary}` : "",
    options.glossary ? `固定译法（优先遵守）：\n${options.glossary}` : "",
    `请将以下${options.kind === "chapter" ? "章节标题" : "小说正文"}完整翻译成${targetName}，只输出译文。保留原段落换行与 __PIXIV_LINK_N__ 占位符：\n${source}`,
  ].filter(Boolean).join("\n\n")
  const translated = (await executeUniversalAI({
    systemPrompt: `你是 Pixiv 小说翻译者。准确翻译为${targetName}，保持人物、对话、叙事和章节标题风格，不添加解释、额外标题或译者注，不使用 Markdown 加粗或斜体标记（如 ** 或 *）。绝不能删除或修改 __PIXIV_LINK_N__ 占位符。`,
    messages: [{ role: "user", content: prompt }],
    temperature: 0.2,
    disableThinking: true,
    options: { onChunk: () => {}, signal: options.signal },
  })).trim()
  let restored = translated
  let previousMarkerEnd = 0
  for (let i = 0; i < protectedLinks.length; i++) {
    const marker = `__PIXIV_LINK_${i}__`
    const position = translated.indexOf(marker, previousMarkerEnd)
    if (position < 0 || translated.indexOf(marker, position + marker.length) >= 0) {
      throw new Error("链接占位符丢失、重复或顺序错误")
    }
    previousMarkerEnd = position + marker.length
    restored = restored.replace(marker, protectedLinks[i])
  }
  if (/__PIXIV_LINK_\d+__/.test(restored)) {
    throw new Error("链接占位符包含原文不存在的编号")
  }
  validateNovelTranslation(original, restored, targetLanguage, options.kind ?? "text")
  return restored
}

function sampleNovelContext(text: string): string {
  if (text.length <= 9000) return text
  const windowSize = 3000
  const middleStart = Math.floor((text.length - windowSize) / 2)
  return `【开头节选】\n${text.slice(0, windowSize)}\n\n【中段节选】\n${text.slice(middleStart, middleStart + windowSize)}\n\n【结尾节选】\n${text.slice(-windowSize)}`
}

export interface NovelTranslationContext {
  translatedTitle?: string
  translatedCaption?: string
  summary?: string
  glossary?: string
}

function parseTaggedNovelContext(value: string, hasCaption: boolean): NovelTranslationContext {
  const read = (tag: string) => value.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"))?.[1]?.trim()
  const translatedTitle = read("TITLE")
  const translatedCaption = read("CAPTION")
  const summary = read("SUMMARY")
  if (!translatedTitle || !summary || (hasCaption && !translatedCaption)) {
    throw new Error("标题、简介或摘要格式无效")
  }
  return { translatedTitle, translatedCaption: translatedCaption || undefined, summary }
}

/** 标题、简介、摘要和术语生成失败时由翻译会话降级为无上下文翻译。 */
export async function generateNovelTranslationContext(
  title: string,
  caption: string,
  text: string,
  needs: { summary: boolean; glossary: boolean; knownGlossary?: string; targetLanguage?: NovelTranslationTargetLanguage },
  signal?: SignalLike
): Promise<NovelTranslationContext> {
  const sample = sampleNovelContext(text)
  const result: NovelTranslationContext = {}
  const targetName = novelTranslationTargetName(needs.targetLanguage ?? "zh-CN")
  if (needs.summary) {
    const metadata = await executeUniversalAI({
      systemPrompt: `将 Pixiv 小说标题和简介翻译为${targetName}，并用同一种目标语言提炼供后续逐段翻译使用的故事背景摘要。只输出 <TITLE>译文</TITLE><CAPTION>译文</CAPTION><SUMMARY>摘要</SUMMARY>；标签各出现一次，不输出 Markdown 或解释。简介为空时 CAPTION 留空；摘要最多 300 字，强调人物、关系、背景与叙事视角，不复述枝节。`,
      messages: [{ role: "user", content: `原文标题：\n${title}\n\n原文简介：\n${caption || "（空）"}\n\n小说正文节选：\n${sample}` }],
      temperature: 0.2,
      disableThinking: true,
      options: { onChunk: () => {}, signal },
    })
    Object.assign(result, parseTaggedNovelContext(metadata, Boolean(caption.trim())))
  }
  if (needs.glossary) {
    if (signal?.aborted) return result
    result.glossary = (await executeUniversalAI({
      systemPrompt: `提取小说中反复出现且影响翻译一致性的人名与专有名词。每行严格使用：类别｜原文｜${targetName}译法｜备注。最多 30 行，不输出解释；确无术语时只输出「无」。`,
      messages: [{ role: "user", content: `《${title}》\n${needs.knownGlossary ? `系列已确定译法（不要重新命名）：\n${needs.knownGlossary}\n` : ""}${sample}` }],
      temperature: 0.2,
      disableThinking: true,
      options: { onChunk: () => {}, signal },
    })).trim()
  }
  return result
}

/**
 * 将 Pixiv 小说正文按 [newpage] 分割为各页文本数组
 */
export function splitNovelPages(rawText: string): string[] {
  if (!rawText) return []
  const pages = rawText.split(/\[newpage\]/i)
  return pages.length > 0 ? pages : [rawText]
}

/**
 * 获取 Pixiv 小说指定页码（1-based）的正文文本
 */
export function getNovelPageText(rawText: string, page: number): string {
  const pages = splitNovelPages(rawText)
  const index = Math.max(0, Math.min(page - 1, pages.length - 1))
  return pages[index] || ""
}

/** 逐段处理长文，合并成整篇小说的结构化总结。 */
export async function streamSummarizeNovel(
  rawText: string,
  options: StreamTranslateOptions
): Promise<string> {
  const cleaned = cleanNovelTextForAI(rawText.replace(/\[newpage\]/gi, "\n\n"))
  if (!cleaned || options.signal?.aborted) return ""
  if (!isAIAvailable()) throw new Error(getAIUnavailableErrorMessage())

  const summarizePart = async (content: string, source: string): Promise<string> => {
    const result = (await executeUniversalAI({
      systemPrompt: `按原有顺序压缩${source}，用约 400 字中文保留事件、角色关系、伏笔及结局。只依据材料，不补写情节，直接输出摘要。`,
      messages: [{ role: "user", content }],
      options: { onChunk: () => {}, signal: options.signal },
    })).trim()
    if (!result && !options.signal?.aborted) {
      throw new Error("有一段未生成摘要，请重试全文总结。")
    }
    // 限制中间摘要的长度，保证下一轮汇总请求有界。
    return result.slice(0, 1200)
  }

  let source = cleaned
  let sourceLabel = "小说全文"
  if (cleaned.length > 15000) {
    const parts = splitNovelChunks(cleaned, 12000)
    let notes: string[] = []
    for (const part of parts) {
      if (options.signal?.aborted) return ""
      notes.push(await summarizePart(part, "小说正文片段"))
      if (options.signal?.aborted) return ""
      options.onProgress?.({
        chunkIndex: notes.length,
        totalChunks: parts.length,
        percent: Math.round(100 * notes.length / parts.length),
      })
    }

    const batchSize = 8
    while (notes.length > batchSize) {
      const compressed: string[] = []
      for (let start = 0; start < notes.length; start += batchSize) {
        if (options.signal?.aborted) return ""
        compressed.push(await summarizePart(notes.slice(start, start + batchSize).join("\n\n"), "小说分段摘要"))
      }
      notes = compressed
    }
    source = notes.join("\n\n")
    sourceLabel = "按原文顺序整理的全文分段摘要"
  }
  if (options.signal?.aborted) return ""

  const systemPrompt =
    "你是一位资深轻小说总编。请阅读提供的Pixiv小说内容，为读者生成一份清晰、专业、结构化的中文导读与速读总结。\n" +
    "输出格式请严格遵循以下 Markdown 结构：\n\n" +
    "### 📌 核心剧情大纲\n(用200-300字简练概括主线起因、发展与核心冲突/结局)\n\n" +
    "### 👥 登场角色与关系\n- **角色名**：身份背景及与主角的关系\n\n" +
    "### 🏷️ 风格标签与看点\n- (提炼出3-5个核心看点，如：纯爱发糖 / 胃痛胃药 / IF线展开 / 战斗爽快)\n\n" +
    "### ⚠️ 阅读提示与预警\n- (如有虐心、致郁、雷点或特殊癖好请明确标注，若无则注明「全年龄温馨向/无明显雷点」)\n\n" +
    "注意：直接输出Markdown内容，语言生动精练，不要添加额外的问候语。"

  const summary = await executeUniversalAI({
    systemPrompt,
    messages: [{ role: "user", content: `请根据以下${sourceLabel}生成整篇小说的导读总结：\n\n${source}` }],
    options: { onChunk: options.onChunk, signal: options.signal },
  })
  if (!summary.trim() && !options.signal?.aborted) throw new Error("未生成全文总结，请重试。")
  return summary
}

/**
 * 续写小说
 */
export async function streamContinueNovel(
  rawText: string,
  userInstruction: string,
  options: StreamTranslateOptions
): Promise<string> {
  const cleaned = cleanNovelTextForAI(rawText)
  if (!cleaned) return ""
  if (options.signal?.aborted) return ""
  if (!isAIAvailable()) {
    throw new Error(getAIUnavailableErrorMessage())
  }

  const contextTail = cleaned.slice(-3000)

  const systemPrompt =
    "你是一位富有想象力的同人轻小说作家。请基于用户提供的前文剧情、人物性格和世界观设定，续写一段生动精彩的后续内容或番外篇章。\n" +
    "要求：\n" +
    "1. 严格契合前文人物的人设口吻、情感羁绊与世界观。\n" +
    "2. 语言生动、描写细腻，符合日系轻小说的叙事节奏。\n" +
    "3. 如果用户提供了特定的续写指导，需严格遵循其指令展开。\n" +
    "4. 直接输出续写的中文小说正文。"

  let userPrompt = `【前文结尾内容如下：】\n${contextTail}\n\n`
  if (userInstruction && userInstruction.trim()) {
    userPrompt += `【用户特定续写要求：】\n${userInstruction.trim()}\n\n`
  }
  userPrompt += "请基于以上内容开始续写后续篇章："

  return executeUniversalAI({
    systemPrompt,
    messages: [
      {
        role: "user",
        content: userPrompt,
      },
    ],
    options: {
      onChunk: options.onChunk,
      signal: options.signal,
    },
  })
}

export interface OCRBubble {
  box_2d: [number, number, number, number] // [ymin, xmin, ymax, xmax] 范围 0~1000
  shape?: "ellipse" | "round_rect" | "rectangle" | "transparent"
  original?: string
  translation: string
}

function isOCRBubbleArray(value: unknown[]): boolean {
  return value.some((item: any) => item && typeof item === "object" && Array.isArray(item.box_2d))
}

function parseJSONArrayFromText(text: string): unknown[] | null {
  const cleanText = stripThinkingTags(text).trim()
  const fenced = cleanText.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)
  const candidates = fenced?.[1] ? [fenced[1].trim(), cleanText] : [cleanText]

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (Array.isArray(parsed) && isOCRBubbleArray(parsed)) return parsed
    } catch {}

    let searchFrom = 0
    while (searchFrom < candidate.length) {
      const start = candidate.indexOf("[", searchFrom)
      if (start < 0) break
      let depth = 0
      let inString = false
      let escaped = false
      for (let i = start; i < candidate.length; i++) {
        const char = candidate[i]
        if (inString) {
          if (escaped) escaped = false
          else if (char === "\\") escaped = true
          else if (char === '"') inString = false
          continue
        }
        if (char === '"') inString = true
        else if (char === "[") depth++
        else if (char === "]") {
          depth--
          if (depth === 0) {
            try {
              const parsed = JSON.parse(candidate.slice(start, i + 1))
              if (Array.isArray(parsed) && isOCRBubbleArray(parsed)) return parsed
            } catch {}
            break
          }
        }
      }
      searchFrom = start + 1
    }
  }
  return null
}

export function extractOCRBubbles(text: string): OCRBubble[] {
  if (!text) return []
  const parsed = parseJSONArrayFromText(text)
  if (!parsed) return []

  return parsed.filter((b: any): b is OCRBubble => {
    if (
      !Array.isArray(b?.box_2d) ||
      b.box_2d.length !== 4 ||
      !b.box_2d.every((value: any) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1000) ||
      typeof b?.translation !== "string" ||
      !b.translation.trim()
    ) {
      return false
    }
    const [ymin, xmin, ymax, xmax] = b.box_2d
    return ymin < ymax && xmin < xmax
  })
}

export function cleanOCRDisplayMarkdown(text: string): string {
  if (!text) return ""
  const cleanText = stripThinkingTags(text)
  return cleanText.replace(/```(?:json)?\s*[\s\S]*?\s*```/gi, (block) => {
    return parseJSONArrayFromText(block) ? "" : block
  }).trim()
}

export interface StreamVisionTranslateOptions extends StreamTranslateOptions {
  onImageReady?: (filePath: string) => void
  onBubblesParsed?: (bubbles: OCRBubble[]) => void
}

/**
 * 多模态大模型视觉深度解析与气泡翻译（精准识别竖排日文、对话气泡与拟声词）
 */
export async function streamVisionTranslateImage(
  illust: PixivIllustration,
  pageIndex: number,
  options: StreamVisionTranslateOptions
): Promise<string> {
  const url = imageUrlOf(illust, pageIndex, "large")
  if (!url) {
    throw new Error("无法获取图片地址")
  }

  if (options.signal?.aborted) {
    throw new Error("AI 任务已取消")
  }

  const filePath = await loadImage(url)
  if (options.signal?.aborted) {
    throw new Error("AI 任务已取消")
  }

  if (!filePath) {
    throw new Error("图片下载失败，请检查网络后重试")
  }

  if (options.onImageReady) {
    options.onImageReady(filePath)
  }

  const uiImage = UIImage.fromFile(filePath)
  if (!uiImage) {
    throw new Error("无法解码图片数据")
  }

  if (options.signal?.aborted) {
    throw new Error("AI 任务已取消")
  }

  const base64 = uiImage.toJPEGBase64String(0.85)
  if (!base64) {
    throw new Error("图片 Base64 编码失败")
  }

  if (options.signal?.aborted) {
    throw new Error("AI 任务已取消")
  }

  if (!isAIAvailable()) {
    throw new Error(getAIUnavailableErrorMessage())
  }

  if (isCustomAIConfigured()) {
    const profile = loadCustomAIProfile()
    const routedGeneral = resolveGeneralAIConfigRoute(profile.general)
    if (!routedGeneral.supportsVision) {
      throw new Error("当前通用模型未启用视觉识别，请选择支持图片输入的模型并打开「支持视觉识别」")
    }
  }

  const systemPrompt =
    "你是一位卓越的二次元漫画汉化组翻译与视觉定位专家。请仔细观察用户提供的插画/漫画页面（支持日文、英文、韩文等多种语言）：\n" +
    "1. 识别画面中所有的对话气泡（竖排与横排）、分镜旁白框、手写小字和拟声词。\n" +
    "2. 提取气泡紧贴原图边界的归一化 2D 矩形坐标 [ymin, xmin, ymax, xmax]（整数范围 0 到 1000，务必精确贴合原始气泡的真实边界，不要过大也不要过小）。\n" +
    "3. 判断气泡的真实形态 shape：\n" +
    '   - "ellipse": 常见的圆形、椭圆形或胶囊状对话气泡（绝大多数漫画人物对话气泡）\n' +
    '   - "round_rect": 圆角矩形气泡或带弧度的说明框\n' +
    '   - "rectangle": 矩形分镜旁白框、方形对话框\n' +
    '   - "transparent": 无白色底框的画面悬浮字、手写小字、拟声词（需保留原图背景）\n' +
    "4. 提取原文并翻译为自然、生动、契合角色语气的简体中文。\n\n" +
    "请务必在回复最前面输出格式化的 JSON 坐标块：\n" +
    "```json\n" +
    "[\n" +
    '  {"box_2d": [ymin, xmin, ymax, xmax], "shape": "ellipse", "original": "日文原文", "translation": "中文翻译"}\n' +
    "]\n" +
    "```\n\n" +
    "在 JSON 块之后，请输出带序号的 Markdown 对照列表：\n" +
    "**[气泡 1]** (位置/说话者)\n" +
    "- **原文**：原文台词\n" +
    "- **译文**：中文翻译"

  let streamedOCRText = ""
  let lastParsedJsonBlock = ""
  let hasParsedClosedJson = false

  const contentParts: AdapterMessageContentPart[] = [
    {
      type: "text",
      text: "请识别并定位这张漫画/插画中的所有气泡与文字，返回坐标 JSON 和中文汉化翻译：",
    },
    {
      type: "image",
      imageBase64: base64,
      mimeType: "image/jpeg",
    },
  ]

  const fullOutput = await executeUniversalAI({
    systemPrompt,
    messages: [
      {
        role: "user",
        content: contentParts,
      },
    ],
    options: {
      onChunk: (text) => {
        streamedOCRText = text
        options.onChunk(text)

        if (options.onBubblesParsed && !hasParsedClosedJson) {
          const bubbles = extractOCRBubbles(streamedOCRText)
          if (bubbles.length > 0) {
            const parsedBlock = JSON.stringify(bubbles)
            if (parsedBlock !== lastParsedJsonBlock) {
              lastParsedJsonBlock = parsedBlock
              hasParsedClosedJson = true
              options.onBubblesParsed(bubbles)
            }
          }
        }
      },
      signal: options.signal,
    },
  })

  if (!fullOutput.trim()) {
    throw new Error("视觉模型未返回 OCR 文本，请确认所选模型支持图片输入")
  }

  const bubbles = extractOCRBubbles(fullOutput)
  if (!hasParsedClosedJson && options.onBubblesParsed) {
    options.onBubblesParsed(bubbles)
  }
  if (bubbles.length === 0) {
    throw new Error("视觉模型未返回可用的气泡坐标 JSON，请检查模型是否支持视觉识别或结构化输出")
  }

  return fullOutput
}

export interface StreamImageGenerateOptions extends StreamTranslateOptions {
  onImageGenerated?: (imageData: { base64: string; mediaType: string }) => void
}

/**
 * 生图汉化模式：调用具备图像生成能力的多模态模型生成汉化版图片或重绘图像
 */
export async function streamGenerateTranslatedImage(
  illust: PixivIllustration,
  pageIndex: number,
  options: StreamImageGenerateOptions
): Promise<string> {
  const url = imageUrlOf(illust, pageIndex, "large")
  if (!url) {
    throw new Error("无法获取图片地址")
  }

  if (options.signal?.aborted) {
    throw new Error("AI 任务已取消")
  }

  const filePath = await loadImage(url)
  if (options.signal?.aborted) {
    throw new Error("AI 任务已取消")
  }

  if (!filePath) {
    throw new Error("图片下载失败，请检查网络后重试")
  }

  const uiImage = UIImage.fromFile(filePath)
  if (!uiImage) {
    throw new Error("无法解码图片数据")
  }

  if (options.signal?.aborted) {
    throw new Error("AI 任务已取消")
  }

  const base64 = uiImage.toJPEGBase64String(0.85)
  if (!base64) {
    throw new Error("图片 Base64 编码失败")
  }

  if (options.signal?.aborted) {
    throw new Error("AI 任务已取消")
  }

  const profile = loadCustomAIProfile()
  const imageGenKey = getEffectiveImageGenKey(profile)
  const hasCustomImageGen = Boolean(
    profile.enabled &&
    profile.imageGen.enabled &&
    getEffectiveImageGenEndpoint(profile.imageGen) &&
    profile.imageGen.model &&
    (profile.general.noKeyRequired || imageGenKey)
  )
  if (profile.enabled && profile.imageGen.enabled && !hasCustomImageGen) {
    throw new Error("独立生图模型配置不完整，请检查模型名称、端点和 API 密钥")
  }
  if (!isAIAvailable() && !hasCustomImageGen) {
    throw new Error(getAIUnavailableErrorMessage())
  }

  if (hasCustomImageGen) {
    options.onChunk("正在使用自定义生图模型生成汉化图片...\n")
    const effectiveKey = imageGenKey
    const prompt =
      "Fully translate and typeset all comic speech bubbles and text into Simplified Chinese, keeping original art, screentones, and style intact."

    const { controller, cleanup } = createLinkedAbortController(options.signal)
    globalAITaskControllers.add(controller)

    try {
      const genResult = await requestCustomImageGen(profile.imageGen, effectiveKey, {
        prompt,
        referenceImageBase64: base64,
        referenceImageMimeType: "image/jpeg",
        signal: controller.signal,
      })

      if (!genResult.base64) {
        throw new Error("自定义生图模型未返回有效图片")
      }

      if (options.onImageGenerated) {
        options.onImageGenerated({
          base64: genResult.base64,
          mediaType: genResult.mediaType || "image/png",
        })
      }

      const finishMsg = "汉化生图已完成！"
      options.onChunk(finishMsg)
      return finishMsg
    } finally {
      globalAITaskControllers.delete(controller)
      cleanup()
    }
  }

  const systemPrompt =
    "You are an expert AI manga localization and inpainting artist. Your task is to directly generate and output the fully translated manga page image where speech bubbles and text (in Japanese, English, Korean, or other languages) are seamlessly translated and typeset into Simplified Chinese, keeping the original artwork, screentones, characters, and panels intact."

  const contentParts: AdapterMessageContentPart[] = [
    {
      type: "text",
      text: "Please generate and output the translated image with all dialogue and text translated and typeset into Simplified Chinese:",
    },
    {
      type: "image",
      imageBase64: base64,
      mimeType: "image/jpeg",
    },
  ]

  const emittedImageHashes = new Set<string>()

  const generatedResult = await executeUniversalAI({
    systemPrompt,
    messages: [
      {
        role: "user",
        content: contentParts,
      },
    ],
    options: {
      onChunk: (text) => {
        if (options.onImageGenerated && text.includes("data:image/")) {
          const regex = /data:(image\/[a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=]{100,})/g
          let match: RegExpExecArray | null
          while ((match = regex.exec(text)) !== null) {
            const mediaType = match[1] || "image/png"
            const imgBase64 = match[2]
            const quickHash = `${imgBase64.length}:${imgBase64.slice(0, 30)}:${imgBase64.slice(-30)}`
            if (!emittedImageHashes.has(quickHash)) {
              emittedImageHashes.add(quickHash)
              options.onImageGenerated({
                base64: imgBase64,
                mediaType,
              })
            }
          }
        }
        options.onChunk(text)
      },
      onImage: (img) => {
        if (options.onImageGenerated) {
          const quickHash = `chunk_img:${img.base64.length}:${img.base64.slice(0, 30)}`
          if (!emittedImageHashes.has(quickHash)) {
            emittedImageHashes.add(quickHash)
            options.onImageGenerated(img)
          }
        }
      },
      signal: options.signal,
    },
  })

  if (emittedImageHashes.size === 0) {
    throw new Error("当前模型未返回图片，请配置支持图片输出的独立生图模型")
  }
  return generatedResult
}
