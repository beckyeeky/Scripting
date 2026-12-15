import {
  Button,
  Divider,
  Group,
  HStack,
  Image,
  ProgressView,
  Spacer,
  Text,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  VStack,
  WebView,
  type Color,
} from "scripting"
import { appGlass } from "./components/glass"
import { requestPixivRoute } from "../store/routeNavigation"
import { CachedImage, presentExternalURL, routeForDescriptionLink } from "./components"
import { useLayoutMetrics, useEffectiveIsDark } from "./Hooks"
import { session } from "../api/session"
import { illustrationDetail } from "../api/pixiv"
import { imageUrlOf, pageThumbUrlOf, cachedFilePath, loadImage } from "../image/imageLoader"
import { saveImageToPixivAlbum, withAlbumKeepAlive } from "../downloader/photoAlbum"
import { loadSettings, type AmbientAlgorithm } from "../store/settings"
import type { PixivIllustration, TextEmbeddedImage } from "../types"
import type { IllustAmbientPalette } from "../image/colorExtractor"
import { generateAmbientBackgroundCss } from "./ambient"
import {
  calculateLineSpacing,
  isPaperThemeDisablingAmbient,
  loadNovelReaderSettings,
  onNovelReaderSettingsChanged,
  resolveFontName,
  resolvePaperThemePalette,
  type NovelReaderSettings,
} from "../store/novelReaderSettings"
import {
  buildTypographyPayload,
  disposeNovelWebViewController,
  renderNovelParagraphsHtml,
  resolvePaperBgKey,
  runAfterNovelWebViewRelease,
} from "./novelReaderShared"
import { WEB_GLASS_SHADOW } from "./components/shadow"
import { getNovelProgress, recordNovelProgress } from "../store/novelProgress"
import { completePendingOfflineImage, offlineImagePathMap } from "../store/novelOfflineLibrary"
import type { NovelTranslationSnapshot } from "../store/novelTranslation"
import { NOVEL_READER_RUNTIME_CSS, NOVEL_READER_RUNTIME_JS } from "./novelReaderRuntime"
import {
  buildNovelStyledContent,
  escapeNovelHtml,
  findNovelChapterTitleEnd,
  formatNovelInlineHtml,
  formatNovelInlineText,
} from "./novelInlineMarkup"

export function escapeHtml(text: string): string {
  return escapeNovelHtml(text)
}

/**
 * 纯文本版行内语法：去掉 [b:] 等装饰标记，注音保留为 汉字(假名)
 */
export function formatPixivRubyText(rawText: string): string {
  return formatNovelInlineText(rawText)
}

/**
 * 将 Pixiv 小说行内标记（装饰、注音与 jumpuri 链接）转换为 HTML 标签
 */
export function formatPixivRubyToHtml(rawText: string): string {
  return formatNovelInlineHtml(rawText)
}

/** 将译文写回已有 WebView 正文块，保留块 ID、图片和导航节点。 */
export function buildNovelTranslationPatchScript(
  snapshot: NovelTranslationSnapshot | null | undefined,
  anchorId?: string | null
): string {
  const translated: Record<string, string> = {}
  const translatedChaptersHtml: Record<string, string> = {}
  const translatedChaptersText: Record<string, string> = {}
  const translatedTitle = snapshot?.mode === "translated" ? snapshot.translatedTitle ?? "" : ""
  if (snapshot?.mode === "translated") {
    for (const block of Object.values(snapshot.blocks)) {
      if (block.status !== "done" || !block.translation) continue
      if (block.kind === "chapter") {
        translatedChaptersHtml[block.id] = formatPixivRubyToHtml(block.translation)
        translatedChaptersText[block.id] = block.translation
        continue
      }
      translated[block.id] = block.translation.split("\n").map((line) =>
        line.replace(/[\s\u3000]/g, "")
          ? `<p class="paragraph">${formatPixivRubyToHtml(line)}</p>`
          : '<div class="empty-line"></div>'
      ).join("\n")
    }
  }
  return `(() => {
    const rendered = ${JSON.stringify(translated)};
    const renderedChaptersHtml = ${JSON.stringify(translatedChaptersHtml)};
    const renderedChaptersText = ${JSON.stringify(translatedChaptersText)};
    const renderedTitle = ${JSON.stringify(translatedTitle)};
    const originals = window.__novelTranslationOriginals || (window.__novelTranslationOriginals = {});
    const titleNode = document.querySelector('.novel-header-title, .vertical-header-title');
    if (titleNode) {
      if (window.__novelTranslationOriginalTitle === undefined) window.__novelTranslationOriginalTitle = titleNode.textContent;
      const nextTitle = renderedTitle || window.__novelTranslationOriginalTitle;
      if (titleNode.textContent !== nextTitle) titleNode.textContent = nextTitle;
    }
    const anchor = document.getElementById(${JSON.stringify(anchorId ?? null)});
    const before = anchor && anchor.getBoundingClientRect();
    let changed = false;
    document.querySelectorAll('.text-chunk-block').forEach((node) => {
      const id = node.getAttribute('data-chunk-id');
      if (!id) return;
      if (!(id in originals)) originals[id] = node.innerHTML;
      const next = rendered[id] || originals[id];
      if (node.innerHTML !== next) { node.innerHTML = next; changed = true; }
    });
    document.querySelectorAll('.chapter-block').forEach((node) => {
      const id = node.getAttribute('data-chunk-id');
      const title = node.querySelector('.chapter-title');
      if (!id || !title) return;
      const key = 'chapter:' + id;
      if ('innerHTML' in title) {
        if (!(key in originals)) originals[key] = title.innerHTML;
        const next = renderedChaptersHtml[id] || originals[key];
        if (title.innerHTML !== next) { title.innerHTML = next; changed = true; }
      } else {
        if (!(key in originals)) originals[key] = title.textContent;
        const next = renderedChaptersText[id] || originals[key];
        if (title.textContent !== next) { title.textContent = next; changed = true; }
      }
    });
    if (anchor && before && changed) {
      requestAnimationFrame(() => {
        const after = anchor.getBoundingClientRect();
        window.scrollBy(after.left - before.left, after.top - before.top);
      });
    }
  })();`
}

export type NovelChunkType =
  | "text"
  | "newpage"
  | "chapter"
  | "uploadedimage"
  | "pixivimage"
  | "jump"

export interface NovelChunkItem {
  type: NovelChunkType
  id: string
  text?: string
  page?: number
  chapter?: number
  title?: string
  imageId?: string
  info?: TextEmbeddedImage
  illustId?: number
}

interface NovelParserState {
  pageIndex: number
  chapterIndex: number
  currentBuffer: string[]
  currentBufferChars: number
  items: NovelChunkItem[]
}

function flushTextBuffer(state: NovelParserState): void {
  if (state.currentBuffer.length === 0) return
  const rawJoined = state.currentBuffer.join("\n")
  // 检查是否全为空白（包括全角/半角空格和换行）
  if (rawJoined.replace(/[\s\r\n\u3000]/g, "").length > 0) {
    // 保留每一行的行首缩进与空格，仅去除 chunk 头尾的多余换行
    const text = rawJoined.replace(/^(?:[\r\n]+)/, "").replace(/(?:[\r\n]+)$/, "")
    if (text.length > 0) {
      state.items.push({
        type: "text",
        id: `chunk-${state.items.length}`,
        text,
      })
    }
  }
  state.currentBuffer = []
  state.currentBufferChars = 0
}

// ---- 行内标记扫描 ----
// 对齐 pixiv 官方 pixiv-novel-parser（PEG.js）的 grammar：
//   novel = (tag / text)*
//   tag   = tagNewpage / tagChapter / tagPixivimage / tagJump ...
// 标记之间没有先后约束，可以相邻（[newpage][chapter:…]），也可以嵌在正文中间
// （甲[newpage]乙）。因此不再按「整行 / 行首」判定，改为逐字符扫描最近的一个标记。

type NovelTagMatch =
  | { kind: "newpage"; start: number; end: number }
  | { kind: "chapter"; start: number; end: number; title: string }
  | { kind: "jump"; start: number; end: number; page: number }
  | { kind: "uploadedimage"; start: number; end: number; imageId: string }
  | {
      kind: "pixivimage"
      start: number
      end: number
      illustId: number
      page: number | undefined
    }

// 尝试以 start 处的 '[' 作为一个标记的起点
function matchNovelTagAt(line: string, start: number): NovelTagMatch | null {
  const rest = line.slice(start)

  let m = rest.match(/^\[newpage\]/i)
  if (m) {
    return { kind: "newpage", start, end: start + m[0].length }
  }

  // 保留移植版对全角章节标记的兼容。
  m = rest.match(/^[\[［]chapter\s*[:：]/i)
  if (m) {
    const titleStart = start + m[0].length
    const titleEnd = findNovelChapterTitleEnd(line, titleStart)
    if (titleEnd >= 0) {
      // 标题裁剪后为空（`[chapter:]` / `[chapter:   ]`）官方一律不认，整行原样显示；
      // 解析层与目录必须同口径，不存在「解析出空章节但目录藏起来」的中间态
      const title = line.slice(titleStart, titleEnd).trim()
      if (title) {
        return { kind: "chapter", start, end: titleEnd + 1, title }
      }
    }
    return null
  }

  m = rest.match(/^\[jump\s*[:：]\s*(\d+)\s*\]/i)
  if (m) {
    return {
      kind: "jump",
      start,
      end: start + m[0].length,
      page: parseInt(m[1], 10),
    }
  }

  m = rest.match(/^(\[{1,2})uploadedimage\s*[:：]\s*([^\s\]]+)\s*\]/i)
  if (m) {
    return {
      kind: "uploadedimage",
      start,
      end: start + m[0].length + (m[1].length === 2 && rest[m[0].length] === "]" ? 1 : 0),
      imageId: m[2].trim(),
    }
  }

  m = rest.match(/^\[pixivimage\s*[:：]\s*(\d+)(?:-(\d+))?\s*\]/i)
  if (m) {
    return {
      kind: "pixivimage",
      start,
      end: start + m[0].length,
      illustId: parseInt(m[1], 10),
      page: m[2] ? parseInt(m[2], 10) : undefined,
    }
  }

  return null
}

// 找 from 之后最先出现的标记
function findNextNovelTag(line: string, from: number): NovelTagMatch | null {
  for (let i = from; i < line.length; i++) {
    if (line[i] !== "[" && line[i] !== "［") continue
    const tag = matchNovelTagAt(line, i)
    if (tag) return tag
  }
  return null
}

// 把已确认的标记写入 items（文字在此之前已 flush）
function pushNovelTag(
  tag: NovelTagMatch,
  state: NovelParserState,
  textEmbeddedImages?: Record<string, TextEmbeddedImage>
): void {
  if (tag.kind === "newpage") {
    state.pageIndex += 1
    state.items.push({
      type: "newpage",
      id: `page-${state.pageIndex}`,
      page: state.pageIndex,
    })
    return
  }

  if (tag.kind === "chapter") {
    state.chapterIndex += 1
    // 标题保留原始标记：正文里由 renderInlineHtml 渲染（ruby / 加粗），
    // 目录菜单与 EPUB 走 formatPixivRubyText 退化为纯文本。
    state.items.push({
      type: "chapter",
      id: `chapter-${state.chapterIndex}`,
      title: tag.title.replace(/^(?:\[{1,2}|［{1,2})b\s*[:：]\s*([\s\S]+?)(?:\]{1,2}|］{1,2})$/i, "$1").trim(),
    })
    return
  }

  if (tag.kind === "jump") {
    state.items.push({
      type: "jump",
      id: `jump-${tag.page}-${state.items.length}`,
      page: tag.page,
    })
    return
  }

  if (tag.kind === "uploadedimage") {
    // 写法是 [[uploadedimage: 990000-1]]：`-N` 是多图上传里的序号，不是 id 的一部分。
    // API 返回的 key 两种形态都见过（带序号 / 不带），所以逐层尝试。
    const rawId = tag.imageId
    const seqMatch = rawId.match(/^(.+?)-(\d+)$/)
    const baseId = seqMatch ? seqMatch[1] : rawId
    const candidates = seqMatch ? [rawId, baseId] : [rawId]
    const info = textEmbeddedImages
      ? candidates.reduce<TextEmbeddedImage | undefined>((found, key) => {
          if (found) return found
          return (
            textEmbeddedImages[key] ||
            (textEmbeddedImages as any)[Number(key)] ||
            Object.values(textEmbeddedImages).find(
              (img: any) => img?.novelImageId === key || img?.id === key
            )
          )
        }, undefined)
      : undefined
    state.items.push({
      type: "uploadedimage",
      id: `up-${rawId}-${state.items.length}`,
      imageId: rawId,
      info,
    })
    return
  }

  state.items.push({
    type: "pixivimage",
    id: `px-${tag.illustId}-${tag.page || 0}-${state.items.length}`,
    illustId: tag.illustId,
    page: tag.page,
  })
}

function processLineIntoNovelItems(
  rawLine: string,
  state: NovelParserState,
  textEmbeddedImages?: Record<string, TextEmbeddedImage>
): void {
  let cursor = 0

  while (cursor < rawLine.length) {
    const tag = findNextNovelTag(rawLine, cursor)
    if (!tag) break

    const before = rawLine.slice(cursor, tag.start)
    if (before) {
      state.currentBuffer.push(before)
      state.currentBufferChars += before.length
    }
    flushTextBuffer(state)
    pushNovelTag(tag, state, textEmbeddedImages)
    cursor = tag.end
  }

  // 普通文本：保留原始缩进和空格
  const remaining = rawLine.slice(cursor)
  if (remaining || cursor === 0) {
    state.currentBuffer.push(remaining)
    state.currentBufferChars += remaining.length + 1
  }

  // 长段落自动分块，保持 0ms 滚动与精确定位
  if (state.currentBufferChars > 1500) {
    flushTextBuffer(state)
  }
}

export function parseNovelToChunks(
  rawText: string,
  textEmbeddedImages?: Record<string, TextEmbeddedImage>
): NovelChunkItem[] {
  if (!rawText) return []
  const lines = rawText.split(/\r?\n/)
  const state: NovelParserState = {
    pageIndex: 1,
    chapterIndex: 0,
    currentBuffer: [],
    currentBufferChars: 0,
    items: [],
  }

  for (let i = 0; i < lines.length; i++) {
    processLineIntoNovelItems(lines[i], state, textEmbeddedImages)
  }

  if (state.currentBuffer.length > 0) {
    flushTextBuffer(state)
  }

  return state.items
}

export interface NovelPageBlock {
  page: number
  items: NovelChunkItem[]
}

export function groupChunksByPage(chunks: NovelChunkItem[]): NovelPageBlock[] {
  if (chunks.length === 0) return []
  const pages: NovelPageBlock[] = []
  let currentBlock: NovelPageBlock = { page: 1, items: [] }
  pages.push(currentBlock)

  for (const chunk of chunks) {
    if (chunk.type === "newpage") {
      currentBlock = { page: chunk.page ?? 1, items: [chunk] }
      pages.push(currentBlock)
    } else {
      currentBlock.items.push(chunk)
    }
  }

  return pages
}

export function indexNovelChunkPages(chunks: NovelChunkItem[]): Record<string, number> {
  const result: Record<string, number> = {}
  let currentPage = 1
  for (const chunk of chunks) {
    if (chunk.type === "newpage") currentPage = chunk.page ?? currentPage
    result[chunk.id] = currentPage
  }
  return result
}

function getLocalImageDataUrl(filePath: string): string | null {
  try {
    if (!FileManager.existsSync(filePath)) return null
    const data = FileManager.readAsDataSync(filePath)
    if (!data) return null
    const lower = filePath.toLowerCase()
    const mime = lower.endsWith(".png")
      ? "image/png"
      : lower.endsWith(".webp")
      ? "image/webp"
      : "image/jpeg"
    return `data:${mime};base64,${data.toBase64String()}`
  } catch {
    return null
  }
}

function getUploadedImageUrl(info?: TextEmbeddedImage): string | null {
  if (!info) return null
  return (
    info.urls?.["1200x1200"] ||
    info.urls?.original ||
    info.urls?.["480mw"] ||
    (info as any)?.urls?.large ||
    (info as any)?.urls?.medium ||
    (info as any)?.url ||
    null
  )
}

/**
 * 文本段落渲染（纯原生 Text 渲染，整页一体化滚动，支持精确划词与复制）
 */
function NovelChunkTextView(props: {
  text: string
  settings: NovelReaderSettings
}) {
  const { text, settings } = props

  const fontName = resolveFontName(settings.fontId, settings.customFontPostscriptName)
  const lineSpacing =
    typeof settings.lineHeightRatio === "number" && isFinite(settings.lineHeightRatio)
      ? Math.round(settings.fontSize * Math.max(0.2, settings.lineHeightRatio - 1))
      : calculateLineSpacing(settings.fontSize, settings.lineSpacingLevel)
  const horizontalPad =
    settings.pageMargin === "full"
      ? 8
      : settings.pageMargin === "narrow"
      ? 12
      : settings.pageMargin === "wide"
      ? 24
      : settings.pageMargin === "extra_wide"
      ? 32
      : 16
  const verticalPad =
    settings.paragraphSpacing === "tight"
      ? 1
      : settings.paragraphSpacing === "compact"
      ? 2
      : settings.paragraphSpacing === "loose"
      ? 5
      : settings.paragraphSpacing === "wide"
      ? 7
      : 3
  const paperTextColor = isPaperThemeDisablingAmbient(settings)
    ? (resolvePaperThemePalette(settings).text as Color)
    : undefined

  const resolvedFont = useMemo(() => {
    if (fontName) {
      return { name: fontName, size: settings.fontSize }
    }
    return settings.fontSize
  }, [fontName, settings.fontSize])

  const plainFormattedText = useMemo(() => formatPixivRubyText(text), [text])
  const styledContent = useMemo(() => buildNovelStyledContent(text), [text])

  if (styledContent) {
    return (
      <Text
        font={resolvedFont}
        fontWeight={settings.fontWeight}
        lineSpacing={lineSpacing}
        foregroundStyle={paperTextColor}
        multilineTextAlignment="leading"
        textSelection={true}
        padding={{ horizontal: horizontalPad, vertical: verticalPad }}
        frame={{ maxWidth: "infinity", alignment: "leading" }}
        styledText={{ content: styledContent } as any}
      />
    )
  }

  return (
    <Text
      font={resolvedFont}
      fontWeight={settings.fontWeight}
      lineSpacing={lineSpacing}
      foregroundStyle={paperTextColor}
      multilineTextAlignment="leading"
      textSelection={true}
      padding={{ horizontal: horizontalPad, vertical: verticalPad }}
      frame={{ maxWidth: "infinity", alignment: "leading" }}
    >
      {plainFormattedText}
    </Text>
  )
}

/**
 * 正文插图卡片（带长按保存与清晰图预览）
 */
function NovelUploadedImageItemView(props: {
  imageId: string
  imageInfo?: TextEmbeddedImage
}) {
  const { imageId, imageInfo } = props
  const url = getUploadedImageUrl(imageInfo)

  const handleSaveToAlbum = useCallback(async () => {
    if (!url) return
    await withAlbumKeepAlive(async () => {
      const path = await loadImage(url, -1000)
      if (!path) return
      const success = await saveImageToPixivAlbum(path)
      if (success) {
        const albumName = loadSettings().downloadPhotoAlbumName || "Pix-Scripting"
        void Dialog.alert({ title: "已保存", message: `插图已成功保存至专属相簿「${albumName}」` })
      }
    })
  }, [url])

  if (!url) {
    return (
      <HStack
        spacing={8}
        padding={{ horizontal: 16, vertical: 10 }}
        alignment="center"
        frame={{ maxWidth: "infinity" }}
      >
        <HStack
          spacing={8}
          padding={{ horizontal: 14, vertical: 10 }}
          glassEffect={appGlass({ type: "rect", cornerRadius: 10 })}
          alignment="center"
        >
          <Image systemName="photo" foregroundStyle="secondaryLabel" />
          <Text font="footnote" foregroundStyle="secondaryLabel">
            正文插图 #{imageId}
          </Text>
        </HStack>
      </HStack>
    )
  }

  return (
    <VStack
      spacing={8}
      alignment="center"
      padding={{ horizontal: 16, vertical: 10 }}
      frame={{ maxWidth: "infinity" }}
    >
      <VStack
        glassEffect={appGlass({ type: "rect", cornerRadius: 14 })}
        clipped={true}
        contextMenu={{
          menuItems: (
            <Button
              title="保存插图至相簿"
              systemImage="square.and.arrow.down"
              action={handleSaveToAlbum}
            />
          ),
        }}
      >
        <CachedImage
          url={url}
          priority={-1000}
          useIntrinsicAspectRatio={true}
          contentMode="fit"
          cornerRadius={14}
        />
      </VStack>
    </VStack>
  )
}

/**
 * 正文引用的 Pixiv 插画卡片（带系统级长按菜单与跳转）
 */
function NovelPixivImageItemView(props: {
  illustId: number
  page?: number
}) {
  const { illustId, page = 0 } = props
  const [illust, setIllust] = useState<PixivIllustration | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true
    session
      .call((token) => illustrationDetail(illustId, token))
      .then((detail: PixivIllustration) => {
        if (active) {
          setIllust(detail)
          setLoading(false)
        }
      })
      .catch(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [illustId])

  if (loading) {
    return (
      <HStack
        spacing={8}
        padding={{ horizontal: 16, vertical: 10 }}
        alignment="center"
        frame={{ maxWidth: "infinity" }}
      >
        <HStack
          spacing={8}
          padding={{ horizontal: 14, vertical: 10 }}
          glassEffect={appGlass({ type: "rect", cornerRadius: 10 })}
          alignment="center"
        >
          <ProgressView progressViewStyle="circular" controlSize="small" />
          <Text font="footnote" foregroundStyle="secondaryLabel">
            正在载入 Pixiv 插画 #{illustId}...
          </Text>
        </HStack>
      </HStack>
    )
  }

  if (!illust) {
    return (
      <HStack padding={{ horizontal: 16, vertical: 6 }} frame={{ maxWidth: "infinity" }}>
        <Button
          action={() => requestPixivRoute(`illust:${illustId}`)}
          buttonStyle="plain"
          frame={{ maxWidth: "infinity" }}
        >
          <HStack
            spacing={8}
            padding={{ horizontal: 14, vertical: 10 }}
            glassEffect={appGlass({ type: "rect", cornerRadius: 10 })}
            frame={{ maxWidth: "infinity" }}
            alignment="center"
          >
            <Image systemName="photo" foregroundStyle="systemBlue" />
            <Text font="subheadline" foregroundStyle="systemBlue">
              Pixiv 插画 #{illustId}
            </Text>
            <Spacer />
            <Image systemName="chevron.right" font="footnote" foregroundStyle="secondaryLabel" />
          </HStack>
        </Button>
      </HStack>
    )
  }

  const pageIdx = Math.max(0, (page || 1) - 1)
  const highResUrl = imageUrlOf(illust, pageIdx, "large")
  const previewUrl = pageThumbUrlOf(illust, pageIdx)
  const pageAspect =
    illust.width && illust.height ? illust.width / illust.height : undefined

  return (
    <VStack
      spacing={8}
      alignment="center"
      padding={{ horizontal: 16, vertical: 10 }}
      frame={{ maxWidth: "infinity" }}
    >
      <Button
        action={() => requestPixivRoute(`illust:${illustId}`)}
        buttonStyle="plain"
        frame={{ maxWidth: "infinity" }}
        contextMenu={
          highResUrl
            ? {
                menuItems: (
                  <Group>
                    <Button
                      title="查看插画详情"
                      systemImage="arrow.up.right.square"
                      action={() => requestPixivRoute(`illust:${illustId}`)}
                    />
                    <Button
                      title="保存插画至相簿"
                      systemImage="square.and.arrow.down"
                      action={async () => {
                        await withAlbumKeepAlive(async () => {
                          const path = await loadImage(highResUrl, -1000)
                          if (path) {
                            const success = await saveImageToPixivAlbum(path)
                            if (success) {
                              const albumName = loadSettings().downloadPhotoAlbumName || "Pix-Scripting"
                              void Dialog.alert({
                                title: "已保存",
                                message: `插画原图已成功保存至专属相簿「${albumName}」`,
                              })
                            }
                          }
                        })
                      }}
                    />
                  </Group>
                ),
              }
            : undefined
        }
      >
        <VStack
          alignment="center"
          spacing={8}
          padding={{ horizontal: 12, vertical: 12 }}
          glassEffect={appGlass({ type: "rect", cornerRadius: 14 })}
          frame={{ maxWidth: "infinity" }}
        >
          {previewUrl || highResUrl ? (
            <CachedImage
              url={highResUrl || previewUrl}
              previewUrl={previewUrl ?? undefined}
              priority={-1000}
              aspectRatioValue={pageAspect}
              useIntrinsicAspectRatio={true}
              contentMode="fit"
              cornerRadius={10}
            />
          ) : null}

          <HStack spacing={6} alignment="center">
            <Text font="caption" fontWeight="semibold" foregroundStyle="systemBlue" lineLimit={1}>
              {illust.title}
            </Text>
            {illust.user?.name ? (
              <Text font="caption" foregroundStyle="secondaryLabel" lineLimit={1}>
                · by {illust.user.name}
              </Text>
            ) : null}
            <Image systemName="chevron.right" font="caption2" foregroundStyle="secondaryLabel" />
          </HStack>
        </VStack>
      </Button>
    </VStack>
  )
}

function NovelChunkRenderer(props: {
  item: NovelChunkItem
  translation?: NovelTranslationSnapshot | null
  markerPage?: number | null
  settings: NovelReaderSettings
  onJumpToPage?: (page: number) => void
}) {
  const { item, markerPage, settings, onJumpToPage, translation } = props

  if (item.type === "text" && item.text) {
    const block = translation?.mode === "translated" ? translation.blocks[item.id] : undefined
    return <NovelChunkTextView text={block?.status === "done" && block.translation ? block.translation : item.text} settings={settings} />
  }

  if (item.type === "chapter") {
    const block = translation?.mode === "translated" ? translation.blocks[item.id] : undefined
    const chapterTitle = block?.status === "done" && block.translation ? block.translation : item.title ?? ""
    return (
      <VStack
        spacing={2}
        alignment="leading"
        padding={{ horizontal: 16, top: 16, bottom: 6 }}
        frame={{ maxWidth: "infinity" }}
      >
        <HStack spacing={6} alignment="center">
          <Text font="caption" fontWeight="bold" foregroundStyle="systemBlue">
            CHAPTER
          </Text>
        </HStack>
        <Text
          font="title3"
          fontWeight="bold"
          frame={{ maxWidth: "infinity", alignment: "leading" }}
        >
          {formatPixivRubyText(chapterTitle)}
        </Text>
        <Divider />
      </VStack>
    )
  }

  if (item.type === "newpage") {
    const isBookmark = markerPage === item.page
    return (
      <HStack
        spacing={12}
        padding={{ horizontal: 16, vertical: 14 }}
        alignment="center"
        frame={{ maxWidth: "infinity" }}
      >
        <VStack frame={{ maxWidth: "infinity" }}>
          <Divider />
        </VStack>
        <HStack spacing={4} alignment="center">
          <Image
            systemName={isBookmark ? "book.pages.fill" : "doc.text"}
            font="footnote"
            foregroundStyle={isBookmark ? "systemBlue" : "secondaryLabel"}
          />
          <Text
            font="footnote"
            fontWeight={isBookmark ? "bold" : "regular"}
            foregroundStyle={isBookmark ? "systemBlue" : "secondaryLabel"}
          >
            第 {item.page} 页{isBookmark ? "（书签）" : ""}
          </Text>
        </HStack>
        <VStack frame={{ maxWidth: "infinity" }}>
          <Divider />
        </VStack>
      </HStack>
    )
  }

  if (item.type === "jump" && item.page) {
    return (
      <HStack
        spacing={8}
        padding={{ horizontal: 16, vertical: 4 }}
        frame={{ maxWidth: "infinity" }}
      >
        <Button
          action={() => onJumpToPage?.(item.page ?? 1)}
          buttonStyle="plain"
          frame={{ maxWidth: "infinity" }}
        >
          <HStack
            spacing={6}
            padding={{ horizontal: 10, vertical: 6 }}
            glassEffect={appGlass({ type: "rect", cornerRadius: 8 })}
          >
            <Text font="subheadline" foregroundStyle="systemBlue">
              📄 跳转至第 {item.page} 页
            </Text>
            <Image systemName="chevron.right" font="caption2" foregroundStyle="systemBlue" />
          </HStack>
        </Button>
      </HStack>
    )
  }

  if (item.type === "uploadedimage" && item.imageId) {
    return <NovelUploadedImageItemView imageId={item.imageId} imageInfo={item.info} />
  }

  if (item.type === "pixivimage" && item.illustId) {
    return <NovelPixivImageItemView illustId={item.illustId} page={item.page} />
  }

  return null
}

/**
 * 竖向文库本文本排版 HTML 生成器
 */
export function buildVerticalHtml(
  chunks: NovelChunkItem[],
  settings: NovelReaderSettings,
  targetChunkId?: string | null,
  targetPage?: number | null,
  imageCache?: Record<
    string,
    { dataUrl: string; title?: string; author?: string; illustId?: number }
  >,
  ambientActive?: boolean,
  ambientBgCss?: string,
  /** 续读锚点：正文版本 + 段内偏移 + 文本锚点，正文/排版变化后按片段安全恢复 */
  readingAnchor?: { chunkId?: string | null; page?: number; offset?: number; quote?: string } | null
): string {
  const tp = buildTypographyPayload(settings, { includeCustomBgDataUrl: true })
  const effectiveAmbientActive = Boolean(ambientActive && !tp.paperActive)
  const hasCustomBgImage = tp.customBgActive && Boolean(tp.customBgDataUrl)
  const fontFamily = tp.fontFamily
  const fontWeight = tp.fontWeight
  const lineHeight = tp.lineHeight

  const themeCssVars = `
  :root {
    color-scheme: light dark;
    --bg-color: transparent;
    --text-color: #1C1C1E;
    --secondary-text-color: #8E8E93;
    --divider-color: rgba(128, 128, 128, 0.2);
    --accent-color: #007AFF;
    --card-bg: rgba(255, 255, 255, 0.72);
    --card-border: rgba(0, 0, 0, 0.04);
    --glass-shadow: ${WEB_GLASS_SHADOW.light};
    --novel-letter-spacing-v: ${tp.letterSpacingV};
    --novel-paragraph-gap-v: ${tp.paragraphGapV};
    --novel-empty-line-v: ${tp.emptyLineV};
    --novel-side-padding: ${tp.sidePadding};
    --novel-strong-weight: ${tp.strongWeight};
    --novel-chapter-soft-weight: ${tp.chapterSoftWeight};
    --novel-chapter-classic-weight: ${tp.chapterClassicWeight};
    --novel-chapter-strong-weight: ${tp.chapterStrongWeight};
    --novel-header-title-weight: ${tp.headerTitleWeight};
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg-color: transparent;
      --text-color: #F2F2F7;
      --secondary-text-color: #98989D;
      --divider-color: rgba(255, 255, 255, 0.15);
      --accent-color: #0A84FF;
      --card-bg: rgba(36, 36, 38, 0.72);
      --card-border: rgba(255, 255, 255, 0.12);
      --glass-shadow: ${WEB_GLASS_SHADOW.dark};
    }
  }${
    tp.paperActive && tp.paperVars
      ? `
  :root {
    --bg-color: ${tp.paperVars.bg};
    --text-color: ${tp.paperVars.text};
    --secondary-text-color: ${tp.paperVars.secondary};
    --divider-color: ${tp.paperVars.divider};
    --accent-color: ${tp.paperVars.accent};
    --card-bg: ${tp.paperVars.cardBg};
    --card-border: ${tp.paperVars.cardBorder};
    --glass-shadow: ${tp.paperVars.glassShadow};
  }`
      : ""
  }`

  const paperBgImg = hasCustomBgImage ? `url("${tp.customBgDataUrl}")` : "none"
  const paperBgSize = tp.customBgFit === "repeat" ? "auto" : "cover"
  const paperBgRepeat = tp.customBgFit === "repeat" ? "repeat" : "no-repeat"
  const paperBlurFilter = tp.customBgBlurPx > 0 ? `blur(${tp.customBgBlurPx}px)` : "none"

  const bodyHtmlParts: string[] = []
  let currentPage = 1

  for (const chunk of chunks) {
    if (chunk.type === "newpage") {
      currentPage = chunk.page ?? 1
      bodyHtmlParts.push(
        `<div id="${chunk.id}" class="page-divider" data-page="${chunk.page ?? 1}" data-chunk-id="${chunk.id}"><span class="page-badge">第 ${chunk.page ?? 1} 页</span></div>`
      )
    } else if (chunk.type === "chapter") {
      bodyHtmlParts.push(
        `<div id="${chunk.id}" class="chapter-block" data-page="${currentPage}" data-chunk-id="${chunk.id}"><div class="chapter-tag">CHAPTER</div><h2 class="chapter-title">${formatPixivRubyToHtml(chunk.title ?? "")}</h2></div>`
      )
    } else if (chunk.type === "uploadedimage") {
      const cached = imageCache?.[chunk.id]
      if (cached?.dataUrl) {
        bodyHtmlParts.push(
          `<div id="${chunk.id}" class="illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}"><img class="novel-img" src="${cached.dataUrl}" alt="插图" /></div>`
        )
      } else {
        bodyHtmlParts.push(
          `<div id="${chunk.id}" class="illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}"><div class="illust-placeholder" data-chunk-id="${chunk.id}"><div class="illust-spinner"></div><span class="illust-hint">正文插图 #${escapeHtml(chunk.imageId ?? "")}</span></div></div>`
        )
      }
    } else if (chunk.type === "pixivimage") {
      const cached = imageCache?.[chunk.id]
      if (cached?.dataUrl) {
        bodyHtmlParts.push(
          `<div id="${chunk.id}" class="illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}"><div class="pixiv-illust-card" onclick="handleOpenIllust(${chunk.illustId})"><img class="novel-img" src="${cached.dataUrl}" alt="${escapeHtml(cached.title || 'Pixiv 插画')}" />${cached.title ? `<div class="illust-caption"><span class="illust-title">${escapeHtml(cached.title)}</span>${cached.author ? `<span class="illust-author"> · by ${escapeHtml(cached.author)}</span>` : ''}</div>` : ''}</div></div>`
        )
      } else {
        bodyHtmlParts.push(
          `<div id="${chunk.id}" class="illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}"><div class="illust-placeholder" onclick="handleOpenIllust(${chunk.illustId})" data-chunk-id="${chunk.id}"><div class="illust-spinner"></div><span class="illust-hint">Pixiv 插画 #${chunk.illustId}</span></div></div>`
        )
      }
    } else if (chunk.type === "jump") {
      bodyHtmlParts.push(
        `<div id="${chunk.id}" class="page-divider" data-page="${currentPage}" data-chunk-id="${chunk.id}"><button class="jump-btn" onclick="handleJumpToPage(${chunk.page ?? 1})">📄 跳转至第 ${chunk.page ?? 1} 页 →</button></div>`
      )
    } else if (chunk.type === "text") {
      const renderedParagraphs = renderNovelParagraphsHtml(
        chunk.text || "",
        formatPixivRubyToHtml,
        true
      )
      bodyHtmlParts.push(
        `<div id="${chunk.id}" class="text-chunk-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">${renderedParagraphs}</div>`
      )
    }
  }

  const safeTargetId = JSON.stringify(targetChunkId || null)
  const safeTargetPage = JSON.stringify(typeof targetPage === "number" ? targetPage : null)
  const safeRuntimeAnchor = JSON.stringify({
    chunkId: readingAnchor?.chunkId ?? targetChunkId ?? null,
    page: typeof readingAnchor?.page === "number"
      ? readingAnchor.page
      : (typeof targetPage === "number" ? targetPage : null),
    offset: typeof readingAnchor?.offset === "number" ? readingAnchor.offset : 0,
    quote: readingAnchor?.quote ?? "",
  })

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<meta name="color-scheme" content="light dark">
<style>
${themeCssVars}
  * {
    box-sizing: border-box;
    -webkit-touch-callout: default;
  }
  .ambient-bg-layer {
    position: fixed;
    top: 0;
    left: 0;
    width: 100vw;
    height: 100vh;
    z-index: -9999;
    pointer-events: none;
    background: ${ambientBgCss || "transparent"};
    opacity: ${effectiveAmbientActive ? 1 : 0};
    transition: background 0.4s ease, opacity 0.4s ease;
  }
  .paper-bg-layer {
    position: fixed;
    top: -24px;
    left: -24px;
    right: -24px;
    bottom: -24px;
    z-index: -9998;
    pointer-events: none;
    background-image: ${paperBgImg};
    background-size: ${paperBgSize};
    background-repeat: ${paperBgRepeat};
    background-position: center center;
    filter: ${paperBlurFilter};
    -webkit-filter: ${paperBlurFilter};
    opacity: ${hasCustomBgImage ? 1 : 0};
    transition: opacity 0.25s ease;
  }
  .paper-bg-overlay {
    position: fixed;
    top: 0;
    left: 0;
    width: 100vw;
    height: 100vh;
    z-index: -9997;
    pointer-events: none;
    background: ${hasCustomBgImage ? tp.customBgOverlayCss : "transparent"};
    opacity: ${hasCustomBgImage ? 1 : 0};
    transition: background 0.2s ease, opacity 0.25s ease;
  }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: ${effectiveAmbientActive || hasCustomBgImage ? "transparent !important" : "var(--bg-color)"};
    color: var(--text-color);
  }
  .vertical-container {
    width: 100%;
    height: 100%;
    min-height: 100%;
    padding: 24px max(var(--novel-side-padding, 20px), env(safe-area-inset-left));
    overflow-x: auto;
    overflow-y: hidden;
    -webkit-overflow-scrolling: touch;
    writing-mode: vertical-rl;
    -webkit-writing-mode: vertical-rl;
    text-orientation: mixed;
    -webkit-text-orientation: mixed;
    font-family: ${fontFamily};
    font-size: ${tp.fontSize}px;
    font-weight: ${fontWeight};
    line-height: ${lineHeight};
    letter-spacing: var(--novel-letter-spacing-v, 0.06em);
    display: inline-block;
  }
  .text-chunk-block {
    display: inline-block;
  }
  .paragraph {
    margin: 0 var(--novel-paragraph-gap-v, 10px);
    white-space: pre-wrap;
    line-break: strict;
    overflow-wrap: break-word;
    word-break: normal;
  }
  body[data-indent="one"] .paragraph {
    text-indent: 1em;
  }
  body[data-indent="two"] .paragraph {
    text-indent: 2em;
  }
  body[data-indent="four"] .paragraph {
    text-indent: 4em;
  }
  .tcy {
    -webkit-text-combine: horizontal;
    text-combine-upright: all;
  }
  .empty-line {
    width: var(--novel-empty-line-v, 14px);
    height: 100%;
    display: inline-block;
  }
  body[data-empty-lines="collapse"] .empty-line-extra {
    display: none;
  }
  .chapter-block {
    margin: 0 24px;
    border-left: 2px solid var(--divider-color);
    padding-left: 12px;
  }
  .chapter-tag {
    font-size: 0.7em;
    font-weight: bold;
    color: var(--accent-color);
    margin-bottom: 4px;
  }
  .chapter-title {
    margin: 0;
    font-size: 1.25em;
    font-weight: var(--novel-chapter-classic-weight, 700);
    color: var(--text-color);
  }
  .chapter-title strong {
    font-weight: var(--novel-chapter-strong-weight, 800);
  }
  body[data-chapter-style="centered"] .chapter-block {
    margin: 0 30px;
    border-left: none;
    padding: 0 8px;
    text-align: center;
  }
  body[data-chapter-style="centered"] .chapter-tag {
    display: none;
  }
  body[data-chapter-style="centered"] .chapter-title {
    font-size: 1.24em;
    font-weight: var(--novel-chapter-soft-weight, 600);
    letter-spacing: 0.08em;
  }
  body[data-chapter-style="minimal"] .chapter-block {
    margin: 0 26px;
    border-left: none;
    padding-left: 0;
  }
  body[data-chapter-style="minimal"] .chapter-tag {
    display: none;
  }
  body[data-chapter-style="minimal"] .chapter-title {
    font-size: 1.22em;
    font-weight: var(--novel-chapter-soft-weight, 600);
  }
  .page-divider {
    margin: 0 20px;
    padding: 0 8px;
    border-left: 1px dashed var(--divider-color);
    display: flex;
    align-items: center;
  }
  .page-badge {
    font-size: 0.75em;
    color: var(--secondary-text-color);
    padding: 4px 8px;
  }
  .illust-block {
    margin: 0 16px;
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    vertical-align: middle;
  }
  .novel-img {
    max-height: 75vh;
    max-width: 75vw;
    border-radius: 8px;
    object-fit: contain;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
  }
  .pixiv-illust-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    cursor: pointer;
  }
  .illust-caption {
    margin-top: 8px;
    font-size: 0.75em;
    writing-mode: horizontal-tb;
    -webkit-writing-mode: horizontal-tb;
    text-align: center;
    color: var(--accent-color);
  }
  .illust-author {
    color: var(--secondary-text-color);
  }
  .illust-placeholder {
    width: 200px;
    height: 160px;
    background: rgba(128, 128, 128, 0.1);
    border-radius: 8px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    border: 1px dashed var(--divider-color);
  }
  .illust-spinner {
    width: 20px;
    height: 20px;
    border: 2px solid var(--divider-color);
    border-top-color: var(--accent-color);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to { transform: rotate(360deg); }
  }
  .illust-hint {
    font-size: 0.7em;
    color: var(--secondary-text-color);
    writing-mode: horizontal-tb;
    -webkit-writing-mode: horizontal-tb;
  }
  .jump-btn {
    background: rgba(0, 122, 255, 0.1);
    color: var(--accent-color);
    border: 1px solid var(--accent-color);
    border-radius: 6px;
    padding: 6px 12px;
    font-size: 0.8em;
    cursor: pointer;
    writing-mode: horizontal-tb;
    -webkit-writing-mode: horizontal-tb;
    display: inline-block;
  }
  ruby rt {
    font-size: 0.55em;
    color: var(--secondary-text-color);
  }
  strong { font-weight: var(--novel-strong-weight, 700); }
  em { font-style: italic; }
  .novel-emphasis {
    text-emphasis-style: filled sesame;
    -webkit-text-emphasis-style: filled sesame;
    text-emphasis-position: over right;
    -webkit-text-emphasis-position: over right;
  }
  a {
    color: var(--accent-color);
    text-decoration: underline;
  }
${NOVEL_READER_RUNTIME_CSS}
</style>
</head>
<body data-indent="${tp.indentMode}" data-empty-lines="${tp.emptyLineMode}" data-chapter-style="${tp.chapterStyle}" data-paper-active="${tp.paperActive ? "1" : "0"}">
  <div id="ambient-bg-layer" class="ambient-bg-layer"></div>
  <div id="paper-bg-layer" class="paper-bg-layer" data-active="${hasCustomBgImage ? "1" : "0"}" data-has-image="${hasCustomBgImage ? "1" : "0"}"></div>
  <div id="paper-bg-overlay" class="paper-bg-overlay"></div>
  <div class="vertical-container">
    <div id="novel-start-anchor" style="width: 1px; height: 100%; display: inline-block; visibility: hidden; margin: 0; padding: 0;"></div>
    ${bodyHtmlParts.join("\n")}
  </div>
  <script>
${NOVEL_READER_RUNTIME_JS}
    var targetChunkId = ${safeTargetId};
    var runtimeAnchor = ${safeRuntimeAnchor};
    var targetPage = ${safeTargetPage};

    window.__appliedCustomBgKey = ${JSON.stringify(tp.customBgKey)};

    window.updateAmbientBackground = function(bgCss, enabled) {
      var layer = document.getElementById("ambient-bg-layer");
      var paperActive = document.body && document.body.dataset && document.body.dataset.paperActive === "1";
      if (!layer) return;
      if (!paperActive && enabled && bgCss) {
        layer.style.background = bgCss;
        layer.style.opacity = "1";
        document.documentElement.style.setProperty("background-color", "transparent", "important");
        document.body.style.setProperty("background-color", "transparent", "important");
      } else {
        layer.style.opacity = "0";
        var hasCustomImg = false;
        var paperLayer = document.getElementById("paper-bg-layer");
        if (paperLayer && (paperLayer.dataset.active === "1" || paperLayer.style.opacity === "1")) hasCustomImg = true;
        var bgTarget = hasCustomImg ? "transparent" : "var(--bg-color)";
        document.documentElement.style.setProperty("background-color", bgTarget, "important");
        document.body.style.setProperty("background-color", bgTarget, "important");
      }
    };

    window.applyTypography = function(config) {
      if (!config) return;
      var root = document.documentElement;
      var container = document.querySelector(".vertical-container");
      if (container) {
        if (config.fontFamily) container.style.fontFamily = config.fontFamily;
        if (config.fontSize) container.style.fontSize = config.fontSize + "px";
        if (config.fontWeight) container.style.fontWeight = config.fontWeight;
        if (config.lineHeight) container.style.lineHeight = config.lineHeight;
      }
      if (config.letterSpacingV) root.style.setProperty("--novel-letter-spacing-v", config.letterSpacingV);
      if (config.paragraphGapV) root.style.setProperty("--novel-paragraph-gap-v", config.paragraphGapV);
      if (config.emptyLineV) root.style.setProperty("--novel-empty-line-v", config.emptyLineV);
      if (config.sidePadding) root.style.setProperty("--novel-side-padding", config.sidePadding);
      if (config.strongWeight) root.style.setProperty("--novel-strong-weight", config.strongWeight);
      if (config.chapterSoftWeight) root.style.setProperty("--novel-chapter-soft-weight", config.chapterSoftWeight);
      if (config.chapterClassicWeight) root.style.setProperty("--novel-chapter-classic-weight", config.chapterClassicWeight);
      if (config.chapterStrongWeight) root.style.setProperty("--novel-chapter-strong-weight", config.chapterStrongWeight);
      if (config.headerTitleWeight) root.style.setProperty("--novel-header-title-weight", config.headerTitleWeight);

      if (document.body && document.body.dataset) {
        if (config.indentMode) document.body.dataset.indent = config.indentMode;
        if (config.emptyLineMode) document.body.dataset.emptyLines = config.emptyLineMode;
        if (config.chapterStyle) document.body.dataset.chapterStyle = config.chapterStyle;
        document.body.dataset.paperActive = config.paperActive ? "1" : "0";
      }

      var paperVarKeys = [
        ["--bg-color", "bg"],
        ["--text-color", "text"],
        ["--secondary-text-color", "secondary"],
        ["--divider-color", "divider"],
        ["--accent-color", "accent"],
        ["--card-bg", "cardBg"],
        ["--card-border", "cardBorder"],
        ["--glass-shadow", "glassShadow"]
      ];
      if (config.paperActive && config.paperVars) {
        for (var i = 0; i < paperVarKeys.length; i++) {
          root.style.setProperty(paperVarKeys[i][0], config.paperVars[paperVarKeys[i][1]]);
        }
        var amb = document.getElementById("ambient-bg-layer");
        if (amb) amb.style.opacity = "0";
      } else {
        for (var j = 0; j < paperVarKeys.length; j++) {
          root.style.removeProperty(paperVarKeys[j][0]);
        }
      }

      var paperLayer = document.getElementById("paper-bg-layer");
      var paperOverlay = document.getElementById("paper-bg-overlay");
      if (paperLayer && paperOverlay) {
        if (config.customBgActive) {
          if (typeof config.customBgDataUrl === "string" && config.customBgDataUrl.length > 0) {
            paperLayer.style.backgroundImage = 'url("' + config.customBgDataUrl + '")';
            paperLayer.dataset.hasImage = "1";
            window.__appliedCustomBgKey = config.customBgKey || "";
          } else if (config.customBgDataUrl === null) {
            paperLayer.style.backgroundImage = "none";
            paperLayer.dataset.hasImage = "0";
            window.__appliedCustomBgKey = "";
          }
          var hasImg =
            paperLayer.dataset.hasImage === "1" ||
            (paperLayer.style.backgroundImage && paperLayer.style.backgroundImage !== "none");
          paperLayer.style.backgroundSize = config.customBgFit === "repeat" ? "auto" : "cover";
          paperLayer.style.backgroundRepeat = config.customBgFit === "repeat" ? "repeat" : "no-repeat";
          var blurVal = (config.customBgBlurPx && config.customBgBlurPx > 0) ? ("blur(" + config.customBgBlurPx + "px)") : "none";
          paperLayer.style.filter = blurVal;
          paperLayer.style.webkitFilter = blurVal;
          paperLayer.style.opacity = hasImg ? "1" : "0";
          paperLayer.dataset.active = hasImg ? "1" : "0";
          paperOverlay.style.background = hasImg ? (config.customBgOverlayCss || "transparent") : "transparent";
          paperOverlay.style.opacity = hasImg ? "1" : "0";
          if (hasImg) {
            document.documentElement.style.setProperty("background-color", "transparent", "important");
            document.body.style.setProperty("background-color", "transparent", "important");
          } else {
            document.documentElement.style.setProperty("background-color", "var(--bg-color)", "important");
            document.body.style.setProperty("background-color", "var(--bg-color)", "important");
          }
        } else {
          paperLayer.style.opacity = "0";
          paperLayer.dataset.active = "0";
          paperOverlay.style.opacity = "0";
          if (config.paperActive) {
            document.documentElement.style.setProperty("background-color", "var(--bg-color)", "important");
            document.body.style.setProperty("background-color", "var(--bg-color)", "important");
          }
        }
      }
    };

    function handleOpenIllust(illustId) {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.openIllust) {
        window.webkit.messageHandlers.openIllust.postMessage({ illustId: illustId });
      }
    }

    function handleJumpToPage(page) {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.jumpToPage) {
        window.webkit.messageHandlers.jumpToPage.postMessage({ page: page });
      }
    }

    function handleLinkClick(url) {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.openLink) {
        window.webkit.messageHandlers.openLink.postMessage({ url: url });
      }
    }

    function escapeInlineHtml(value) {
      if (value == null) return "";
      return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    window.pendingImages = window.pendingImages || {};

    function applyImageToDom(chunkId, info) {
      if (!chunkId || !info || !info.dataUrl) return false;
      var container = document.getElementById(chunkId) || document.querySelector('[data-chunk-id="' + chunkId + '"]');
      if (!container) return false;
      var safeSrc = escapeInlineHtml(info.dataUrl);
      var safeTitle = escapeInlineHtml(info.title || "");
      var safeAuthor = escapeInlineHtml(info.author || "");
      var safeIllustId = Number(info.illustId);
      if (isFinite(safeIllustId) && safeIllustId > 0) {
        safeIllustId = Math.floor(safeIllustId);
        var captionHtml = '';
        if (safeTitle) {
          captionHtml = '<div class="illust-caption"><span class="illust-title">' + safeTitle + '</span>' + (safeAuthor ? '<span class="illust-author"> · by ' + safeAuthor + '</span>' : '') + '</div>';
        }
        container.innerHTML = '<div class="pixiv-illust-card" onclick="handleOpenIllust(' + safeIllustId + ')">' +
          '<img class="novel-img" src="' + safeSrc + '" alt="' + (safeTitle || 'Pixiv 插画') + '" />' +
          captionHtml +
          '</div>';
      } else {
        container.innerHTML = '<img class="novel-img" src="' + safeSrc + '" alt="插图" />';
      }
      // 图片撑开高度后重新对齐续读位置；用户已滚动则绝不拉回
      realignAfterImageLoad();
      return true;
    }

    function flushPendingImages() {
      if (!window.pendingImages) return;
      var keys = Object.keys(window.pendingImages);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (window.pendingImages[k]) {
          var success = applyImageToDom(k, window.pendingImages[k]);
          if (success) {
            delete window.pendingImages[k];
          }
        }
      }
    }

    window.updateNovelImage = function(chunkId, dataUrl, title, author, illustId) {
      var info = { dataUrl: dataUrl, title: title, author: author, illustId: illustId };
      window.pendingImages[chunkId] = info;
      var success = applyImageToDom(chunkId, info);
      if (!success) {
        setTimeout(flushPendingImages, 100);
        setTimeout(flushPendingImages, 300);
        setTimeout(flushPendingImages, 800);
        setTimeout(flushPendingImages, 1500);
      }
    };

    function scrollToNovelStart() {
      var anchor = document.getElementById("novel-start-anchor");
      if (anchor && typeof anchor.scrollIntoView === "function") {
        try {
          anchor.scrollIntoView({ inline: "start", block: "start", behavior: "instant" });
        } catch (e) {
          anchor.scrollIntoView(true);
        }
      }
      var container = document.querySelector(".vertical-container");
      var maxScroll = Math.max(
        container ? container.scrollWidth : 0,
        document.documentElement ? document.documentElement.scrollWidth : 0,
        document.body ? document.body.scrollWidth : 0,
        window.innerWidth || 0,
        1000000
      );
      if (container) container.scrollLeft = maxScroll;
      window.scrollTo(maxScroll, 0);
    }

    var isRestoringOrResizing = false;
    var resizeRestoreTimer = null;

    function restoreProgress(customTargetId) {
      var chunkToFind = customTargetId || targetChunkId;
      // 优先使用文本锚点：正文或排版变化后仍能找回位置
      if (!customTargetId && runtimeAnchor && (runtimeAnchor.quote || runtimeAnchor.chunkId)) {
        var result = NovelReaderRuntime.jumpToAnchor({
          chunkId: runtimeAnchor.chunkId || chunkToFind,
          page: runtimeAnchor.page || targetPage,
          quote: runtimeAnchor.quote,
          offset: runtimeAnchor.offset,
        });
        if (result.chunkId && result.matched !== "start") return true;
      }
      if (chunkToFind && chunkToFind !== "novel-top-anchor" && chunkToFind !== "chunk-0") {
        var el = document.getElementById(chunkToFind);
        if (el && typeof el.scrollIntoView === "function") {
          NovelReaderRuntime.scrollElementIntoView(el);
          return true;
        }
      }
      if (targetPage && targetPage > 1 && !customTargetId) {
        var pageEl = document.getElementById("page-" + targetPage);
        if (pageEl && typeof pageEl.scrollIntoView === "function") {
          try {
            pageEl.scrollIntoView({ inline: "start", block: "start", behavior: "instant" });
            return true;
          } catch (e) {
            pageEl.scrollIntoView(true);
            return true;
          }
        }
      }
      if (!customTargetId) {
        scrollToNovelStart();
      }
      return false;
    }

    window.restoreToChunk = function(chunkId) {
      var target = chunkId || targetChunkId;
      if (!target) return;
      targetChunkId = target;
      isRestoringOrResizing = true;
      if (scrollTimer) clearTimeout(scrollTimer);
      restoreProgress(target);
      var attempts = [40, 100, 220, 450];
      attempts.forEach(function(d) {
        setTimeout(function() {
          restoreProgress(target);
        }, d);
      });
      setTimeout(function() {
        isRestoringOrResizing = false;
      }, 600);
    };

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function() { flushPendingImages(); restoreProgress(); });
    } else {
      flushPendingImages();
      restoreProgress();
    }
    window.addEventListener("load", function() {
      flushPendingImages();
      restoreProgress();
      setTimeout(function() { restoreProgress(); }, 50);
      setTimeout(function() { restoreProgress(); }, 150);
      setTimeout(function() { restoreProgress(); }, 350);
      setTimeout(function() { restoreProgress(); }, 700);
    });
    requestAnimationFrame(function() { restoreProgress(); });

    var scrollTimer = null;
    function reportProgress() {
      if (isRestoringOrResizing) return;

      // 1. 尝试通过多点采样定位
      var samplePoints = [
        [Math.max(10, window.innerWidth - 40), 100],
        [Math.max(10, window.innerWidth - 80), 150],
        [Math.max(10, window.innerWidth - 120), 200],
        [Math.max(10, window.innerWidth - 160), 250],
        [window.innerWidth / 2, 150]
      ];
      var foundEl = null;
      for (var i = 0; i < samplePoints.length; i++) {
        var el = document.elementFromPoint(samplePoints[i][0], samplePoints[i][1]);
        while (el && !el.getAttribute("data-chunk-id") && el !== document.body && el !== document.documentElement) {
          el = el.parentElement;
        }
        if (el && el.getAttribute("data-chunk-id")) {
          foundEl = el;
          break;
        }
      }

      // 2. 若采样未命中（如落在空白或间距），通过几何位置计算视口右侧最贴近的分块
      if (!foundEl) {
        var allChunks = document.querySelectorAll("[data-chunk-id]");
        var bestEl = null;
        var bestDist = 999999;
        for (var j = 0; j < allChunks.length; j++) {
          var rect = allChunks[j].getBoundingClientRect();
          if (rect.right > 0 && rect.left < window.innerWidth) {
            var dist = Math.abs(rect.right - window.innerWidth);
            if (dist < bestDist) {
              bestDist = dist;
              bestEl = allChunks[j];
            }
          }
        }
        foundEl = bestEl;
      }

      if (foundEl && foundEl.getAttribute("data-chunk-id")) {
        var chunkId = foundEl.getAttribute("data-chunk-id");
        var pageNum = parseInt(foundEl.getAttribute("data-page") || "1", 10);
        targetChunkId = chunkId;
        var anchorInfo = NovelReaderRuntime.computeAnchor(
          foundEl, Math.max(24, window.innerHeight * 0.15)) || { offset: 0, quote: "" };
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.onProgressChange) {
          window.webkit.messageHandlers.onProgressChange.postMessage({
            chunkId: chunkId,
            page: pageNum,
            offset: anchorInfo.offset || 0,
            quote: anchorInfo.quote || ""
          });
        }
      }
    }

    var vContainer = document.querySelector(".vertical-container");
    if (vContainer) {
      vContainer.addEventListener("scroll", function() {
        if (NovelReaderRuntime.noteScroll() && isRestoringOrResizing) {
          isRestoringOrResizing = false;
          NovelReaderRuntime.setSettling(false);
        }
        if (isRestoringOrResizing) return;
        if (scrollTimer) clearTimeout(scrollTimer);
        scrollTimer = setTimeout(reportProgress, 80);
      }, { passive: true });
      vContainer.addEventListener("touchend", function() {
        if (isRestoringOrResizing) return;
        setTimeout(reportProgress, 20);
      }, { passive: true });
    }
    window.addEventListener("scroll", function() {
      if (NovelReaderRuntime.noteScroll() && isRestoringOrResizing) {
        isRestoringOrResizing = false;
        NovelReaderRuntime.setSettling(false);
      }
      if (isRestoringOrResizing) return;
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(reportProgress, 80);
    }, { passive: true });
    window.addEventListener("touchstart", function() {
      NovelReaderRuntime.setSettling(false);
    }, { passive: true });

    // 图片迟加载后的重新对齐：仅待稳态内生效，用户接管后绝不拉回
    function realignAfterImageLoad() {
      NovelReaderRuntime.realignAfterContentChange(function() {
        if (targetChunkId && targetChunkId !== "novel-top-anchor") {
          restoreProgress(targetChunkId);
        }
      });
    }

    // 目录 / 检索命中跳转（TS 侧下发）：滚动 + 命中高亮
    window.jumpToReaderAnchor = function(payload) {
      isRestoringOrResizing = true;
      var target = (payload && payload.chunkId) || null;
      if (target) targetChunkId = target;
      var result = NovelReaderRuntime.jumpToAnchor(payload || {});
      if (payload && payload.quote) {
        var hitEl = NovelReaderRuntime.findElementForQuote(payload.quote, target);
        if (hitEl) NovelReaderRuntime.highlightQuote(hitEl, payload.quote);
      }
      setTimeout(function() {
        isRestoringOrResizing = false;
        NovelReaderRuntime.setSettling(false);
      }, 300);
      return result;
    };
    window.clearReaderHighlight = function() { NovelReaderRuntime.clearHighlight(); };
    window.addEventListener("touchend", function() {
      if (isRestoringOrResizing) return;
      setTimeout(reportProgress, 20);
    }, { passive: true });
    window.addEventListener("resize", function() {
      isRestoringOrResizing = true;
      if (scrollTimer) clearTimeout(scrollTimer);
      if (resizeRestoreTimer) clearTimeout(resizeRestoreTimer);
      resizeRestoreTimer = setTimeout(function() {
        if (targetChunkId) {
          window.restoreToChunk(targetChunkId);
        } else {
          isRestoringOrResizing = false;
        }
      }, 120);
    });
    document.addEventListener("visibilitychange", function() {
      reportProgress();
    });
    window.addEventListener("pagehide", function() {
      reportProgress();
    });
  </script>
</body>
</html>`
}

/**
 * 竖排 Web 渲染引擎组件（文库本直书，横向翻阅）
 */
function NovelVerticalReaderView(props: {
  novelId?: number
  chunks: NovelChunkItem[]
  settings: NovelReaderSettings
  targetChunkId?: string | null
  targetPage?: number
  /** 续读锚点（正文版本 + 段内偏移 + 文本锚点），正文/排版变化后按片段安全恢复 */
  readingAnchor?: { chunkId?: string | null; page?: number; offset?: number; quote?: string } | null
  ambientEnabled?: boolean
  ambientPalette?: IllustAmbientPalette | null
  ambientAlgorithm?: AmbientAlgorithm
  onProgressChange?: (
    page: number,
    chunkId?: string,
    detail?: { offset?: number; quote?: string }
  ) => void
  onJumpToPage?: (page: number) => void
  /** 向外暴露 WebView 控制器，供上层下发目录/检索跳转与高亮 */
  controllerSink?: { current: WebViewController | null }
  translation?: NovelTranslationSnapshot | null
}) {
  const {
    novelId,
    chunks,
    settings,
    targetChunkId,
    readingAnchor,
    targetPage,
    ambientEnabled,
    ambientPalette,
    ambientAlgorithm,
    onProgressChange,
    onJumpToPage,
    translation,
  } = props
  const translationRef = useRef(translation)
  translationRef.current = translation

  const { height: screenHeight, isiPad, isLandscape } = useLayoutMetrics()

  // 离线书库里「已真实落盘」的插图路径（chunkId → 路径）：断网重启后仍能显示正文插图
  const offlineImagePaths = useMemo<Record<string, string>>(
    () => (novelId ? offlineImagePathMap(novelId) : {}),
    [novelId]
  )

  const containerHeight = useMemo(() => {
    const margin = isiPad ? (isLandscape ? 180 : 220) : 200
    return Math.max(480, Math.round(screenHeight - margin))
  }, [screenHeight, isiPad, isLandscape])

  const [imageCache, setImageCache] = useState<
    Record<
      string,
      { dataUrl: string; title?: string; author?: string; illustId?: number }
    >
  >(() => {
    const initial: Record<
      string,
      { dataUrl: string; title?: string; author?: string; illustId?: number }
    > = {}
    for (const chunk of chunks) {
      if (chunk.type === "uploadedimage") {
        const url = getUploadedImageUrl(chunk.info)
        if (url) {
          const path = cachedFilePath(url)
          if (path) {
            const dataUrl = getLocalImageDataUrl(path)
            if (dataUrl) {
              initial[chunk.id] = { dataUrl }
            }
          }
        }
      }
    }
    return initial
  })

  const lastImageNovelIdRef = useRef(novelId)
  const imageCacheRef = useRef(imageCache)
  if (lastImageNovelIdRef.current !== novelId) {
    lastImageNovelIdRef.current = novelId
    imageCacheRef.current = {}
  }

  const prevNovelIdStateRef = useRef(novelId)
  useEffect(() => {
    if (prevNovelIdStateRef.current === novelId) return
    prevNovelIdStateRef.current = novelId
    setImageCache({})
  }, [novelId])

  const onProgressChangeRef = useRef(onProgressChange)
  onProgressChangeRef.current = onProgressChange
  const onJumpToPageRef = useRef(onJumpToPage)
  onJumpToPageRef.current = onJumpToPage
  const novelIdRef = useRef(novelId)
  novelIdRef.current = novelId
  const currentChunkIdRef = useRef<string | null>(targetChunkId ?? null)

  // 保持稳定的 WebViewController 单例
  const controllerRef = useRef<WebViewController | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = new WebViewController()
  }
  const controller = controllerRef.current
  // 暴露控制器给上层（只读用途：下发目录/检索跳转脚本）
  useEffect(() => {
    const sink = props.controllerSink
    if (!sink) return
    sink.current = controller
    return () => {
      sink.current = null
    }
  }, [controller, props.controllerSink])

  const isDark = useEffectiveIsDark()
  const ambientActive = Boolean(ambientEnabled && !isPaperThemeDisablingAmbient(settings) && ambientPalette)
  const ambientBgCss = generateAmbientBackgroundCss(
    ambientPalette,
    ambientAlgorithm ?? "classic",
    isDark
  )

  // 环境光只更新当前已完成加载的文档；串行发送避免慢 JS 回包造成新旧配色倒序。
  const readerAliveRef = useRef(true)
  const htmlGenerationRef = useRef(0)
  const readyGenerationRef = useRef(0)
  const ambientSnapshotRef = useRef({ bgCss: ambientBgCss, enabled: ambientActive })
  ambientSnapshotRef.current = { bgCss: ambientBgCss, enabled: ambientActive }
  const appliedAmbientRef = useRef<{
    generation: number
    bgCss: string
    enabled: boolean | undefined
  } | null>(null)
  const ambientUpdateTailRef = useRef<Promise<void>>(Promise.resolve())
  const syncAmbient = useCallback(() => {
    const generation = htmlGenerationRef.current
    ambientUpdateTailRef.current = ambientUpdateTailRef.current.then(async () => {
      if (!readerAliveRef.current || !generation ||
          generation !== htmlGenerationRef.current ||
          generation !== readyGenerationRef.current) return
      const ctrl = controllerRef.current
      if (!ctrl) return
      const snapshot = ambientSnapshotRef.current
      const applied = appliedAmbientRef.current
      if (applied?.generation === generation &&
          applied.bgCss === snapshot.bgCss && applied.enabled === snapshot.enabled) return
      const script = `if (window.updateAmbientBackground) { window.updateAmbientBackground(${JSON.stringify(snapshot.bgCss)}, ${JSON.stringify(snapshot.enabled)}); }`
      await ctrl.evaluateJavaScript(script)
      if (readerAliveRef.current && generation === htmlGenerationRef.current) {
        appliedAmbientRef.current = { generation, ...snapshot }
      }
    }).catch(() => {})
  }, [])

  const replayLoadedImages = useCallback(() => {
    const ctrl = controllerRef.current
    if (!ctrl) return
    const currentCached = imageCacheRef.current
    const keys = Object.keys(currentCached)
    if (keys.length === 0) return
    for (const chunkId of keys) {
      const item = currentCached[chunkId]
      if (item?.dataUrl) {
        const script = item.illustId
          ? `if (window.updateNovelImage) { window.updateNovelImage(${JSON.stringify(
              chunkId
            )}, ${JSON.stringify(item.dataUrl)}, ${JSON.stringify(item.title || "")}, ${JSON.stringify(
              item.author || ""
            )}, ${item.illustId}); }`
          : `if (window.updateNovelImage) { window.updateNovelImage(${JSON.stringify(
              chunkId
            )}, ${JSON.stringify(item.dataUrl)}); }`
        void ctrl.evaluateJavaScript(script).catch(() => {})
      }
    }
  }, [])

  // 仅真正卸载才释放控制器；换作品/重建 HTML 只令旧加载与补发失效。
  useEffect(() => {
    return () => {
      readerAliveRef.current = false
      htmlGenerationRef.current += 1
      readyGenerationRef.current = 0
      disposeNovelWebViewController(controllerRef.current)
    }
  }, [])

  // 监听容器高度/横竖屏变化：通知 WebKit 重新精准锚定到当前 Chunk ID
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl) return
    const chunkId = currentChunkIdRef.current
    const script = `if (window.restoreToChunk) { window.restoreToChunk(${JSON.stringify(chunkId || null)}); }`
    const timer = setTimeout(() => {
      void ctrl.evaluateJavaScript(script).catch(() => {})
    }, 180)
    return () => clearTimeout(timer)
  }, [containerHeight])

  // 同一控制器的 message handler 只注册一次，回调从 ref 读取最新业务状态。
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl) return

    void ctrl.addScriptMessageHandler("onProgressChange", (data: any) => {
      if (!data) return
      const page = typeof data.page === "number" ? data.page : 1
      const chunkId = typeof data.chunkId === "string" ? data.chunkId : undefined
      if (chunkId) {
        currentChunkIdRef.current = chunkId
      }
      const detail = {
        offset: typeof data.offset === "number" ? data.offset : undefined,
        quote: typeof data.quote === "string" && data.quote ? data.quote : undefined,
      }
      onProgressChangeRef.current?.(page, chunkId, detail)
    }).catch(() => {})

    void ctrl.addScriptMessageHandler("openIllust", (data: any) => {
      const illustId =
        typeof data?.illustId === "number" ? data.illustId : parseInt(data?.illustId, 10)
      if (illustId && !isNaN(illustId)) {
        requestPixivRoute(`illust:${illustId}`)
      }
    }).catch(() => {})

    void ctrl.addScriptMessageHandler("jumpToPage", (data: any) => {
      const page = typeof data?.page === "number" ? data.page : parseInt(data?.page, 10)
      if (page && !isNaN(page)) {
        onJumpToPageRef.current?.(page)
      }
    }).catch(() => {})

    void ctrl.addScriptMessageHandler("openLink", (data: any) => {
      const url = typeof data?.url === "string" ? data.url : ""
      if (!url) return
      if (url.startsWith("http://") || url.startsWith("https://")) {
        void presentExternalURL(url)
      } else {
        const target = routeForDescriptionLink(url) ?? url
        requestPixivRoute(target)
      }
    }).catch(() => {})

  }, [])

  const hasLoadedRef = useRef(false)
  const lastAppliedPaperBgKeyRef = useRef<string>("")

  // 作品/正文变更才重建文档，首帧仍使用本次渲染的环境光快照。
  useEffect(() => {
    const generation = ++htmlGenerationRef.current
    readyGenerationRef.current = 0
    const ctrl = controllerRef.current
    if (!ctrl || chunks.length === 0) return

    const html = buildVerticalHtml(
      chunks,
      settings,
      targetChunkId,
      targetPage,
      imageCacheRef.current,
      ambientActive,
      ambientBgCss,
      readingAnchor
    )
    lastAppliedPaperBgKeyRef.current = resolvePaperBgKey(settings)

    const startLoad = () => {
      void (async () => {
        if (!readerAliveRef.current || generation !== htmlGenerationRef.current) return
        const loaded = await ctrl.loadHTML(html)
        // loadHTML 被替代/取消时返回 false；旧代次和卸载后的完成不能开闸。
        if (!loaded || !readerAliveRef.current || generation !== htmlGenerationRef.current) return
        readyGenerationRef.current = generation
        syncAmbient()
        replayLoadedImages()
        void ctrl.evaluateJavaScript(buildNovelTranslationPatchScript(translationRef.current, currentChunkIdRef.current)).catch(() => {})
      })().catch(() => {})
    }

    if (hasLoadedRef.current) {
      startLoad()
    } else {
      hasLoadedRef.current = true
      runAfterNovelWebViewRelease(startLoad)
    }

    return () => {
      if (generation === htmlGenerationRef.current) {
        htmlGenerationRef.current += 1
        readyGenerationRef.current = 0
      }
    }
  }, [novelId, chunks])

  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || !readyGenerationRef.current || readyGenerationRef.current !== htmlGenerationRef.current) return
    void ctrl.evaluateJavaScript(buildNovelTranslationPatchScript(translation, currentChunkIdRef.current)).catch(() => {})
  }, [translation])

  // 当环境光色板异步就绪或设置变更时，动态平滑热更新 WebKit 内部画布
  useEffect(() => {
    syncAmbient()
  }, [ambientPalette, ambientAlgorithm, isDark, ambientActive])

  // 实时响应字体、字号、字重、行距、纸面主题与背景图变更（0ms 毫秒级即时生效）
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl) return

    const nextBgKey = resolvePaperBgKey(settings)
    const needBgDataUrl = nextBgKey !== lastAppliedPaperBgKeyRef.current
    const payload = buildTypographyPayload(settings, {
      includeCustomBgDataUrl: needBgDataUrl,
    })
    if (needBgDataUrl) {
      lastAppliedPaperBgKeyRef.current = nextBgKey
    }

    const script = `if (window.applyTypography) { window.applyTypography(${JSON.stringify(payload)}); }`

    void ctrl.evaluateJavaScript(script).catch(() => {})
    syncAmbient()
  }, [settings, syncAmbient])

  const commitLoadedImage = useCallback(
    (
      chunkId: string,
      entry: { dataUrl: string; title?: string; author?: string; illustId?: number }
    ) => {
      imageCacheRef.current = { ...imageCacheRef.current, [chunkId]: entry }
      setImageCache((prev: any) => ({ ...prev, [chunkId]: entry }))
      if (readyGenerationRef.current === htmlGenerationRef.current && readyGenerationRef.current > 0) {
        const script = entry.illustId
          ? `if (window.updateNovelImage) { window.updateNovelImage(${JSON.stringify(
              chunkId
            )}, ${JSON.stringify(entry.dataUrl)}, ${JSON.stringify(entry.title || "")}, ${JSON.stringify(
              entry.author || ""
            )}, ${entry.illustId}); }`
          : `if (window.updateNovelImage) { window.updateNovelImage(${JSON.stringify(
              chunkId
            )}, ${JSON.stringify(entry.dataUrl)}); }`
        void controller.evaluateJavaScript(script).catch(() => {})
      }
    },
    [controller]
  )

  // 异步拉取正文插图与引用的 Pixiv 插画
  useEffect(() => {
    let active = true

    for (const chunk of chunks) {
      if (chunk.type !== "uploadedimage" && chunk.type !== "pixivimage") continue

      // 离线书库优先：已真实落盘的插图直接读本地字节，断网/缓存被清理后依然可读
      const offlinePath = offlineImagePaths[chunk.id]
      if (offlinePath) {
        const offlineDataUrl = getLocalImageDataUrl(offlinePath)
        if (offlineDataUrl) {
          commitLoadedImage(chunk.id, { dataUrl: offlineDataUrl })
          continue
        }
      }

      if (chunk.type === "uploadedimage") {
        const url = getUploadedImageUrl(chunk.info)
        if (!url || imageCacheRef.current[chunk.id]?.dataUrl) continue

        loadImage(url, -1000)
          .then((path) => {
            if (!active || !path) return
            const dataUrl = getLocalImageDataUrl(path)
            if (!dataUrl) return
            // 该篇若已保存离线，把这次真实拿到的字节补进书库（原本待补/缺地址的插图）
            if (novelId) completePendingOfflineImage(novelId, chunk.id, path)
            commitLoadedImage(chunk.id, { dataUrl })
          })
          .catch(() => {})
      } else if (chunk.type === "pixivimage" && chunk.illustId) {
        if (imageCacheRef.current[chunk.id]?.dataUrl) continue
        const illustId = chunk.illustId
        const pageIdx = Math.max(0, (chunk.page || 1) - 1)

        session
          .call((token) => illustrationDetail(illustId, token))
          .then(async (illust: PixivIllustration) => {
            if (!active || !illust) return
            const url = imageUrlOf(illust, pageIdx, "large")
            if (!url) return
            const path = await loadImage(url, -1000)
            if (!active || !path) return
            const dataUrl = getLocalImageDataUrl(path)
            if (!dataUrl) return
            const title = illust.title || `Pixiv 插画 #${illustId}`
            const author = illust.user?.name || ""
            if (novelId) completePendingOfflineImage(novelId, chunk.id, path)
            commitLoadedImage(chunk.id, { dataUrl, title, author, illustId })
          })
          .catch(() => {})
      }
    }

    return () => {
      active = false
    }
  }, [chunks, commitLoadedImage, offlineImagePaths, novelId])

  return (
    <VStack
      key="novel-webview-vertical"
      frame={{ maxWidth: "infinity", height: containerHeight }}
    >
      <WebView controller={controller} />
    </VStack>
  )
}

/**
 * 小说正文统一渲染引擎组件：
 * 1. 横排模式：原生 SwiftUI 节点树，直接融入外层全局 ScrollView，整页一体化滚动，完全杜绝嵌套滚动；
 * 2. 竖排模式：WebKit 文库本直书引擎，横向翻阅，支持标点悬挂旋转与右对齐注音假名。
 */
export function NovelReaderView(props: {
  novelId?: number
  text: string
  title?: string
  markerPage?: number | null
  currentPage?: number
  textEmbeddedImages?: Record<string, TextEmbeddedImage>
  ambientEnabled?: boolean
  ambientPalette?: IllustAmbientPalette | null
  ambientAlgorithm?: AmbientAlgorithm
  onJumpToPage?: (page: number) => void
  onReady?: (totalPages: number, chunkPages: Record<string, number>) => void
  onProgressChange?: (
    page: number,
    chunkId?: string,
    detail?: { offset?: number; quote?: string }
  ) => void
  onChunkVisible?: (chunkId: string) => void
  /** 续读锚点（正文版本 + 段内偏移 + 文本锚点），正文/排版变化后安全恢复 */
  readingAnchor?: { chunkId?: string | null; page?: number; offset?: number; quote?: string } | null
  /** 向外暴露 WebView 控制器（仅竖向引擎可用），供目录/检索下发跳转与高亮 */
  controllerSink?: { current: WebViewController | null }
  translation?: NovelTranslationSnapshot | null
}) {
  const {
    novelId,
    text,
    textEmbeddedImages,
    markerPage,
    currentPage = 1,
    ambientEnabled,
    ambientPalette,
    ambientAlgorithm,
    onJumpToPage,
    onReady,
    onProgressChange,
    onChunkVisible,
    readingAnchor,
    controllerSink,
    translation,
  } = props

  const [settings, setSettings] = useState<NovelReaderSettings>(() =>
    loadNovelReaderSettings()
  )

  useEffect(() => {
    return onNovelReaderSettingsChanged((updated) => {
      setSettings(updated)
    })
  }, [])

  // 同步初始化分块
  const syncChunks = useMemo(() => {
    if (!text) return []
    if (text.length <= 100000) {
      return parseNovelToChunks(text, textEmbeddedImages)
    }
    return null
  }, [text, textEmbeddedImages])

  const [asyncChunks, setAsyncChunks] = useState<NovelChunkItem[] | null>(null)
  const chunks = syncChunks ?? asyncChunks ?? []
  const pageBlocks = useMemo(() => groupChunksByPage(chunks), [chunks])

  const onReadyRef = useRef(onReady)
  onReadyRef.current = onReady

  useEffect(() => {
    let active = true
    if (syncChunks) {
      setAsyncChunks(null)
      const total = Math.max(1, groupChunksByPage(syncChunks).length)
      onReadyRef.current?.(total, indexNovelChunkPages(syncChunks))
      return
    }

    void Promise.resolve().then(() => {
      const parsed = parseNovelToChunks(text, textEmbeddedImages)
      if (active) {
        setAsyncChunks(parsed)
        const total = Math.max(1, groupChunksByPage(parsed).length)
        onReadyRef.current?.(total, indexNovelChunkPages(parsed))
      }
    })

    return () => {
      active = false
    }
  }, [text, textEmbeddedImages, syncChunks])

  const currentBlock = pageBlocks.find((b) => b.page === currentPage) ?? pageBlocks[0]
  const displayedChunks = settings.pageDisplayMode === "paged"
    ? currentBlock?.items ?? []
    : chunks

  // 竖向排版模式（独立 WebKit 文库本直书引擎，横向翻阅）
  if (settings.layoutDirection === "vertical") {
    if (displayedChunks.length === 0) {
      return (
        <VStack spacing={0} frame={{ maxWidth: "infinity", height: 60 }} alignment="center">
          <Spacer />
          <ProgressView progressViewStyle="circular" />
          <Spacer />
        </VStack>
      )
    }

    const savedProgress = novelId ? getNovelProgress(novelId) : undefined
    const targetChunkId = savedProgress?.chunkId ?? null
    const targetPage = savedProgress?.page ?? currentPage ?? markerPage ?? 1

    return (
      <NovelVerticalReaderView
        key={settings.pageDisplayMode === "paged" ? `novel-vertical-page-${currentPage}` : "novel-vertical-continuous"}
        novelId={novelId}
        chunks={displayedChunks}
        settings={settings}
        targetChunkId={targetChunkId}
        targetPage={targetPage}
        readingAnchor={readingAnchor}
        controllerSink={controllerSink}
        ambientEnabled={ambientEnabled}
        ambientPalette={ambientPalette}
        ambientAlgorithm={ambientAlgorithm}
        onProgressChange={(page, chunkId, detail) => {
          onProgressChange?.(page, chunkId, detail)
          if (chunkId) onChunkVisible?.(chunkId)
        }}
        onJumpToPage={onJumpToPage}
        translation={translation}
      />
    )
  }

  // 横向排版模式（原生 SwiftUI 节点树，直接融入外层 ScrollView 参与整页连续平滑滚动与 0ms 精确跳转）
  if (pageBlocks.length === 0) {
    return (
      <VStack spacing={0} frame={{ maxWidth: "infinity", height: 60 }} alignment="center">
        <Spacer />
        <ProgressView progressViewStyle="circular" />
        <Spacer />
      </VStack>
    )
  }

  return (
    <VStack
      scrollTargetLayout={true}
      alignment="leading"
      spacing={0}
      frame={{ maxWidth: "infinity" }}
    >
      {/* 顶部锚点 */}
      <VStack key="novel-top-anchor" frame={{ height: 0 }} />

      {pageBlocks.length > 1 && (settings.pageDisplayMode === "continuous" || currentBlock.page === 1) ? (
        <VStack key="page-1" alignment="leading" frame={{ maxWidth: "infinity" }}>
          <NovelChunkRenderer item={{ type: "newpage", id: "page-1", page: 1 }} markerPage={markerPage}
            settings={settings} onJumpToPage={onJumpToPage} />
        </VStack>
      ) : null}
      {/* 单页小说没有分页符时仍显示书签提示 */}
      {pageBlocks.length === 1 && markerPage === 1 ? (
        <HStack
          key="novel-marker-top-hint"
          spacing={12}
          padding={{ horizontal: 16, vertical: 14 }}
          alignment="center"
          frame={{ maxWidth: "infinity" }}
        >
          <VStack frame={{ maxWidth: "infinity" }}>
            <Divider />
          </VStack>
          <HStack spacing={4} alignment="center">
            <Image systemName="book.pages.fill" font="footnote" foregroundStyle="systemBlue" />
            <Text font="footnote" fontWeight="bold" foregroundStyle="systemBlue">
              第 1 页（书签）
            </Text>
          </HStack>
          <VStack frame={{ maxWidth: "infinity" }}>
            <Divider />
          </VStack>
        </HStack>
      ) : null}

      {/* 渲染当前页的内容，每个分块挂载精准 key (SwiftUI 节点标识符)，直接作为 scrollTargetLayout 的直接子节点，支持 ScrollViewReader 0ms 精确定位与实时进度感知 */}
      {displayedChunks.map((item) => (
        <VStack
          key={item.id}
          alignment="leading"
          spacing={0}
          frame={{ maxWidth: "infinity" }}
          textSelection={true}
        >
          <NovelChunkRenderer
            item={item}
            markerPage={markerPage}
            settings={settings}
            onJumpToPage={onJumpToPage}
            translation={translation}
          />
        </VStack>
      ))}
    </VStack>
  )
}

export const NovelReaderWebView = NovelReaderView
