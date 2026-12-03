import { AISheetScaffold, OriginalCaptionCollapsible } from "./AISheetScaffold"
import {
  Button,
  HStack,
  ScrollView,
  Spacer,
  Text,
  TextField,
  useEffect,
  useRef,
  useState,
  VStack,
} from "scripting"
import { appGlass } from "../components/glass"
import type { PixivNovel, PixivNovelDetail } from "../../types"
import {
  cleanHtmlCaption,
  cleanNovelTextForAI,
  getNovelPageText,
  streamContinueNovel,
  streamSummarizeNovel,
  streamTranslateText,
} from "../../api/aiService"
import { createThrottledUpdater } from "./throttle"
import { PRESET_CONTINUE_PROMPTS, type NovelAIMode } from "./types"
import { triggerHaptic } from "../../platform/haptics"

interface NovelAIResult {
  source: string
  text: string
  error: string | null
  complete: boolean
}

export function NovelAISheet(props: {
  novel: PixivNovel | PixivNovelDetail
  fullText: string
  currentPage?: number
  totalPages?: number
  mode: NovelAIMode
  isPresented: boolean
  onChanged: (presented: boolean) => void
}) {
  const {
    novel,
    fullText,
    currentPage = 1,
    totalPages = 1,
    mode,
    isPresented,
    onChanged,
  } = props

  const isMultiPage = totalPages > 1

  const [selectedPage, setSelectedPage] = useState(currentPage)
  const [loading, setLoading] = useState(false)
  const [streaming, setStreaming] = useState(false)
  const [progressInfo, setProgressInfo] = useState<string | null>(null)
  const [showOriginalCaption, setShowOriginalCaption] = useState(false)

  const [results, setResults] = useState<Record<string, NovelAIResult>>({})

  const [continueInstruction, setContinueInstruction] = useState("")

  interface NovelTaskToken {
    id: number
    aborted: boolean
    onAbort?: (cb: () => void) => () => void
    triggerAbort?: () => void
  }

  const activeTaskTokenRef = useRef<NovelTaskToken>({ id: 0, aborted: false })
  const activeThrottlerRef = useRef<{ cancel: () => void } | null>(null)
  const taskSeqRef = useRef(0)
  const rawCaption = cleanHtmlCaption(novel.caption)

  useEffect(() => {
    if (!isPresented) {
      setSelectedPage(currentPage)
    }
  }, [isPresented, currentPage])

  const taskSource = mode === "caption"
    ? rawCaption
    : mode === "continue" && isMultiPage
      ? getNovelPageText(fullText, selectedPage)
      : fullText
  const taskKey = mode === "continue" ? `${mode}:${selectedPage}` : mode
  const cached = results[taskKey]
  const currentResult = cached?.source === taskSource ? cached : undefined

  function updateResult(patch: Partial<NovelAIResult>) {
    setResults((previous) => {
      const stored = previous[taskKey]
      return {
        ...previous,
        [taskKey]: {
          ...(stored?.source === taskSource
            ? stored
            : { source: taskSource, text: "", error: null, complete: false }),
          ...patch,
        },
      }
    })
  }

  function handleStop() {
    activeTaskTokenRef.current.triggerAbort?.()
    activeTaskTokenRef.current.aborted = true
    activeThrottlerRef.current?.cancel()
    activeThrottlerRef.current = null
    setStreaming(false)
    setLoading(false)
    setProgressInfo(null)
  }

  async function execute(forceRetry = false) {
    if (!isPresented) return

    if (!forceRetry && currentResult?.complete) return

    handleStop()

    const abortListeners = new Set<() => void>()
    const taskToken: NovelTaskToken = {
      id: ++taskSeqRef.current,
      aborted: false,
      onAbort: (cb: () => void) => {
        abortListeners.add(cb)
        return () => abortListeners.delete(cb)
      },
      triggerAbort: () => {
        taskToken.aborted = true
        for (const listener of abortListeners) {
          try {
            listener()
          } catch {}
        }
      },
    }
    activeTaskTokenRef.current = taskToken
    setLoading(true)
    setProgressInfo(null)

    updateResult({ text: "", error: null, complete: false })

    const isActive = () => activeTaskTokenRef.current.id === taskToken.id && !taskToken.aborted
    const throttler = createThrottledUpdater((text) => {
      if (isActive()) updateResult({ text })
    }, 65)
    activeThrottlerRef.current = throttler

    try {
      const onChunk = (text: string) => {
        if (isActive()) throttler.push(text)
      }
      setStreaming(true)
      let finalResult: string
      if (mode === "caption") {
        finalResult = rawCaption
          ? await streamTranslateText(rawCaption, { onChunk, signal: taskToken })
          : "该小说作者未填写简介。"
      } else if (mode === "summary") {
        finalResult = await streamSummarizeNovel(taskSource, {
          onChunk,
          onProgress: ({ chunkIndex, totalChunks }) => {
            if (isActive()) {
              setProgressInfo(chunkIndex === totalChunks ? "正在汇总全文" : `已处理 ${chunkIndex} / ${totalChunks} 段`)
            }
          },
          signal: taskToken,
        }) || "未获取到小说正文文本。"
      } else {
        const cleanedText = cleanNovelTextForAI(taskSource)
        finalResult = cleanedText
          ? await streamContinueNovel(cleanedText, continueInstruction, { onChunk, signal: taskToken })
          : "未获取到小说正文文本。"
      }

      if (isActive()) {
        throttler.flush(finalResult)
        updateResult({ complete: true })
        triggerHaptic(0.8, 0.8)
      }
    } catch (e: any) {
      throttler.cancel()
      if (isActive()) updateResult({ error: e?.message || "AI 请求发生异常" })
    } finally {
      if (activeTaskTokenRef.current.id === taskToken.id) {
        setLoading(false)
        setStreaming(false)
        setProgressInfo(null)
      }
    }
  }

  useEffect(() => {
    if (isPresented && (mode === "caption" || mode === "summary")) {
      void execute()
    }
    return handleStop
  }, [isPresented, mode, taskKey, taskSource])

  return (
    <AISheetScaffold
      title={mode === "summary" ? "全文总结" : ""}
      loading={loading}
      streaming={streaming}
      error={currentResult?.error ?? null}
      resultText={currentResult?.text ?? ""}
      progressInfo={progressInfo}
      useMarkdown={true}
      onDismiss={() => {
        handleStop()
        onChanged(false)
      }}
      onRetry={() => void execute(true)}
      onStop={handleStop}
    >
      {/* 1. 简介模式：支持折叠查看原文 */}
      {mode === "caption" && Boolean(rawCaption) && (
        <OriginalCaptionCollapsible
          rawCaption={rawCaption}
          showOriginal={showOriginalCaption}
          onToggle={() => setShowOriginalCaption(!showOriginalCaption)}
        />
      )}

      {/* 2. 多页小说的轻量分页胶囊切换栏 */}
      {isMultiPage && mode === "continue" && (
        <HStack
          padding={{ horizontal: 12, vertical: 8 }}
          glassEffect={appGlass("capsule")}
          contentShape="capsule"
          alignment="center"
        >
          <Button
            title=""
            systemImage="chevron.left"
            disabled={selectedPage <= 1 || loading || streaming}
            action={() => {
              setSelectedPage((p) => Math.max(1, p - 1))
              triggerHaptic("selection")
            }}
          />
          <Spacer />
          <Text font="subheadline" fontWeight="medium" foregroundStyle="secondaryLabel">
            第 {selectedPage} / {totalPages} 页
          </Text>
          <Spacer />
          <Button
            title=""
            systemImage="chevron.right"
            disabled={selectedPage >= totalPages || loading || streaming}
            action={() => {
              setSelectedPage((p) => Math.min(totalPages, p + 1))
              triggerHaptic("selection")
            }}
          />
        </HStack>
      )}

      {/* 3. 续写模式：轻量 Chips 预设与走向输入栏 */}
      {mode === "continue" && (
        <VStack spacing={10} frame={{ maxWidth: "infinity" }}>
          <ScrollView axes="horizontal">
            <HStack spacing={8} padding={{ vertical: 2 }}>
              {PRESET_CONTINUE_PROMPTS.map((prompt: string) => {
                const isSelected = continueInstruction === prompt
                return (
                  <Button
                    key={prompt}
                    title={prompt}
                    buttonStyle={isSelected ? "borderedProminent" : "bordered"}
                    action={() => {
                      setContinueInstruction(isSelected ? "" : prompt)
                      triggerHaptic("selection")
                    }}
                  />
                )
              })}
            </HStack>
          </ScrollView>
          <HStack spacing={8} alignment="center">
            <TextField
              title="续写要求"
              prompt="输入走向提示词（选填）…"
              value={continueInstruction}
              onChanged={setContinueInstruction}
            />
            <Button
              title="续写"
              systemImage="wand.and.stars"
              buttonStyle="borderedProminent"
              disabled={loading || streaming}
              action={() => void execute(true)}
            />
          </HStack>
        </VStack>
      )}
    </AISheetScaffold>
  )
}
