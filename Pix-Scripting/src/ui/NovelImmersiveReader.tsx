import {
  Button,
  type Color,
  Device,
  Divider,
  Group,
  HStack,
  Image,
  Menu,
  NavigationStack,
  ProgressView,
  Rectangle,
  ScrollView,
  Spacer,
  Text,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type VirtualNode,
  VStack,
  WebView,
  ZStack,
} from "scripting"
import { appGlass, appInteractiveGlass, appCustomTint } from "./components/glass"
import { WEB_GLASS_SHADOW, shadowFloat } from "./components/shadow"
import { PrivacyShield } from "./components/PrivacyShield"
import { DynamicIslandBrandCapsule } from "./components/DynamicIslandBrandCapsule"
import { useLayoutMetrics, useEffectiveIsDark } from "./Hooks"
import { presentExternalURL, routeForDescriptionLink } from "./components"
import { requestPixivRoute } from "../store/routeNavigation"
import {
  calculateLineSpacing,
  isPaperThemeDisablingAmbient,
  loadNovelReaderSettings,
  onNovelReaderSettingsChanged,
  resolveFontName,
  resolvePaperBackdropHex,
  resolvePaperThemeColorScheme,
  type NovelReaderSettings,
} from "../store/novelReaderSettings"
import {
  buildTypographyPayload,
  disposeNovelWebViewController,
  renderNovelParagraphsHtml,
  resolvePaperBgKey,
  runAfterNovelWebViewRelease,
  type NovelTypographyPayload,
} from "./novelReaderShared"
import type { AmbientAlgorithm } from "../store/settings"
import type { IllustAmbientPalette } from "../image/colorExtractor"
import { getNovelProgress, recordNovelProgress } from "../store/novelProgress"
import {
  completePendingOfflineImage,
  offlineImagePathMap,
  readOfflineEpisode,
  synthesizeOfflineNovelDetail,
} from "../store/novelOfflineLibrary"
import {
  anchorFromProgress,
  computeNovelContentVersion,
  createNovelAnchor,
  type NovelReadingAnchor,
} from "../store/novelAnchor"
import { NovelOutlineSearchSheet, type NovelJumpTarget } from "./NovelOutlineSearchSheet"
import { getCachedNovelMarker, recordNovelMarker } from "../store/bookmarkSync"
import { NovelTypographySheet } from "./NovelTypographySheet"
import type { PixivIllustration, PixivNovel, PixivNovelDetail, TextEmbeddedImage } from "../types"
import {
  escapeHtml,
  formatPixivRubyToHtml,
  groupChunksByPage,
  parseNovelToChunks,
  buildNovelTranslationPatchScript,
  type NovelChunkItem,
} from "./NovelReader"
import {
  NOVEL_READER_RUNTIME_CSS,
  NOVEL_READER_RUNTIME_JS,
  anchorFromReaderMessage,
  readerJumpPayload,
} from "./novelReaderRuntime"
import { imageUrlOf, loadImage, novelThumbUrlOf } from "../image/imageLoader"
import { useNovelExperimentalAmbientPalette, generateAmbientBackgroundCss } from "./ambient"
import { session } from "../api/session"
import { illustrationDetail, novelDetail, novelViewerData, addNovelMarker, deleteNovelMarker } from "../api/pixiv"
import { getCachedNovel, cacheNovel } from "../store/novelCache"
import { recordNovelHistory } from "../store/history"
import { useSeriesEpisodeNav, type SeriesEpisodeNavState } from "./SeriesEpisodePager"
import { triggerHaptic } from "../platform/haptics"
import { useNovelTranslation } from "./useNovelTranslation"
import { cleanHtmlCaption } from "../api/aiService"

function isVirtualNode(v: unknown): v is VirtualNode {
  return !!v && typeof v === "object" && ("render" in v || "isInternal" in v || "props" in v)
}

function extractNovelCoverUrl(novel: PixivNovelDetail | PixivNovel | null | undefined): string | null {
  if (!novel) return null
  return (
    novel.image_urls?.large ||
    novel.image_urls?.medium ||
    (novel as any)?.series?.cover_image_urls?.medium ||
    novelThumbUrlOf(novel as any) ||
    null
  )
}

export interface NovelImmersiveReaderViewProps {
  novelId: number
  title: string
  caption: string
  text: string
  coverUrl?: string | null
  textEmbeddedImages?: Record<string, TextEmbeddedImage>
  markerPage?: number | null
  currentPage?: number
  initialChunkId?: string | null
  seriesID?: number | null
  seriesTitle?: string | null
  seriesPrev?: { id: number; title?: string } | null
  seriesNext?: { id: number; title?: string } | null
  episodeNumber?: number | null
  /** 续读锚点（正文版本 + 段内偏移 + 文本锚点），用于正文/排版变化后的安全恢复 */
  initialAnchor?: { chunkId?: string | null; page?: number; offset?: number; quote?: string } | null
  onClose: (
    lastChunkId: string | null,
    page: number,
    finalNovelId: number,
    anchor?: NovelReadingAnchor
  ) => void
  onToggleMarker?: () => Promise<void> | void
  /** 按指定页码切换书签（可选）：沉浸阅读器内部换章或父级当前页滞后时，避免写到错误作品的页码 */
  onToggleMarkerAtPage?: (page: number) => Promise<void> | void
  onJumpToPage?: (page: number) => void
  onNavigateNovel?: (novelId: number) => void
  onNavigateSeries?: (seriesId: number) => void
  /** 是否允许应用「大屏版心」（仅 iPad 全屏模式生效） */
  allowContentWidth?: boolean
}

let cachedBooksIconDataUrl: string | null = null
let cachedLeftIconDataUrl: string | null = null
let cachedRightIconDataUrl: string | null = null
let cachedUpIconDataUrl: string | null = null
let cachedDownIconDataUrl: string | null = null

function getSystemSymbolDataUrl(name: string, tintColor: Color = "systemBlue"): string | null {
  try {
    if (typeof UIImage !== "undefined" && typeof UIImage.fromSFSymbol === "function") {
      const img = UIImage.fromSFSymbol(name)
      const tinted = img?.withTintColor(tintColor)
      const b64 = tinted?.toPNGBase64String() || img?.toPNGBase64String()
      if (b64) return `data:image/png;base64,${b64}`
    }
  } catch {}
  return null
}

function getBooksSymbolDataUrl(): string {
  if (!cachedBooksIconDataUrl) {
    cachedBooksIconDataUrl = getSystemSymbolDataUrl("books.vertical", "systemBlue") || ""
  }
  return cachedBooksIconDataUrl
}

function getLeftSymbolDataUrl(): string {
  if (!cachedLeftIconDataUrl) {
    cachedLeftIconDataUrl = getSystemSymbolDataUrl("chevron.left", "systemBlue") || ""
  }
  return cachedLeftIconDataUrl
}

function getRightSymbolDataUrl(): string {
  if (!cachedRightIconDataUrl) {
    cachedRightIconDataUrl = getSystemSymbolDataUrl("chevron.right", "systemBlue") || ""
  }
  return cachedRightIconDataUrl
}

function getUpSymbolDataUrl(): string {
  if (!cachedUpIconDataUrl) {
    cachedUpIconDataUrl = getSystemSymbolDataUrl("chevron.up", "systemBlue") || ""
  }
  return cachedUpIconDataUrl
}

function getDownSymbolDataUrl(): string {
  if (!cachedDownIconDataUrl) {
    cachedDownIconDataUrl = getSystemSymbolDataUrl("chevron.down", "systemBlue") || ""
  }
  return cachedDownIconDataUrl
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

function resolveUploadedImageUrl(
  chunk: NovelChunkItem,
  imagesMap?: Record<string, TextEmbeddedImage>
): string | null {
  const directUrl = getUploadedImageUrl(chunk.info)
  if (directUrl) return directUrl

  if (!chunk.imageId || !imagesMap) return null
  const id = chunk.imageId
  const imgObj =
    imagesMap[id] ||
    (imagesMap as any)[Number(id)] ||
    Object.values(imagesMap).find(
      (img: any) =>
        img?.novelImageId === id ||
        img?.id === id ||
        String(img?.novelImageId) === String(id) ||
        String(img?.id) === String(id)
    )

  return getUploadedImageUrl(imgObj)
}

function resolveFontFamily(settings: NovelReaderSettings): string {
  if (settings.fontId === "songti") {
    return "ui-serif, 'Songti SC', 'Source Han Serif SC', serif"
  }
  if (settings.fontId === "kaiti") {
    return "'Kaiti SC', 'STKaiti', serif"
  }
  if (settings.fontId === "yuanti") {
    return "'Yuanti SC', 'STYuan', sans-serif"
  }
  if (settings.fontId === "hiragino_mincho") {
    return "'Hiragino Mincho ProN', 'HiraMinProN-W3', serif"
  }
  if (settings.fontId === "hiragino_maru") {
    return "'Hiragino Maru Gothic ProN', 'HiraMaruProN-W4', sans-serif"
  }
  if (settings.fontId === "hiragino_sans") {
    return "'Hiragino Sans', 'Hiragino Kaku Gothic ProN', sans-serif"
  }
  const fontName = resolveFontName(settings.fontId, settings.customFontPostscriptName)
  if (fontName) {
    return `"${fontName}", -apple-system, BlinkMacSystemFont, sans-serif`
  }
  return "-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif"
}

const THEME_CSS_VARS = `
  :root {
    color-scheme: light dark;
    --bg-color: #FAFAFA;
    --text-color: #1C1C1E;
    --secondary-text-color: #8E8E93;
    --divider-color: rgba(128, 128, 128, 0.18);
    --accent-color: #007AFF;
    --card-bg: rgba(255, 255, 255, 0.72);
    --card-border: rgba(0, 0, 0, 0.04);
    --glass-shadow: ${WEB_GLASS_SHADOW.light};
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg-color: #000000;
      --text-color: #F2F2F7;
      --secondary-text-color: #98989D;
      --divider-color: rgba(255, 255, 255, 0.15);
      --accent-color: #0A84FF;
      --card-bg: rgba(36, 36, 38, 0.72);
      --card-border: rgba(255, 255, 255, 0.12);
      --glass-shadow: ${WEB_GLASS_SHADOW.dark};
    }
  }
`

function buildInitialPaperOverrideCss(tp: NovelTypographyPayload): string {
  const layoutVars = `
  :root {
    --novel-letter-spacing-h: ${tp.letterSpacingH};
    --novel-letter-spacing-v: ${tp.letterSpacingV};
    --novel-paragraph-gap-h: ${tp.paragraphGapH};
    --novel-paragraph-gap-v: ${tp.paragraphGapV};
    --novel-empty-line-h: ${tp.emptyLineH};
    --novel-empty-line-v: ${tp.emptyLineV};
    --novel-side-padding: ${tp.sidePadding};
    --novel-content-max-width: ${tp.contentMaxWidth};
    --novel-text-align: ${tp.textAlign};
    --novel-strong-weight: ${tp.strongWeight};
    --novel-chapter-soft-weight: ${tp.chapterSoftWeight};
    --novel-chapter-classic-weight: ${tp.chapterClassicWeight};
    --novel-chapter-strong-weight: ${tp.chapterStrongWeight};
    --novel-header-title-weight: ${tp.headerTitleWeight};
  }`
  if (!tp.paperActive || !tp.paperVars) return layoutVars
  const v = tp.paperVars
  return `${layoutVars}
  :root {
    --bg-color: ${v.bg};
    --text-color: ${v.text};
    --secondary-text-color: ${v.secondary};
    --divider-color: ${v.divider};
    --accent-color: ${v.accent};
    --card-bg: ${v.cardBg};
    --card-border: ${v.cardBorder};
    --glass-shadow: ${v.glassShadow};
  }`
}

function buildPaperBgLayerCss(tp: NovelTypographyPayload): string {
  const hasImage = tp.customBgActive && Boolean(tp.customBgDataUrl)
  const bgImg = hasImage ? `url("${tp.customBgDataUrl}")` : "none"
  const bgSize = tp.customBgFit === "repeat" ? "auto" : "cover"
  const bgRepeat = tp.customBgFit === "repeat" ? "repeat" : "no-repeat"
  const blurFilter = tp.customBgBlurPx > 0 ? `blur(${tp.customBgBlurPx}px)` : "none"
  return `
  .paper-bg-layer {
    position: fixed;
    top: -24px;
    left: -24px;
    right: -24px;
    bottom: -24px;
    z-index: -9998;
    pointer-events: none;
    background-image: ${bgImg};
    background-size: ${bgSize};
    background-repeat: ${bgRepeat};
    background-position: center center;
    filter: ${blurFilter};
    -webkit-filter: ${blurFilter};
    opacity: ${hasImage ? 1 : 0};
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
    background: ${hasImage ? tp.customBgOverlayCss : "transparent"};
    opacity: ${hasImage ? 1 : 0};
    transition: background 0.2s ease, opacity 0.25s ease;
  }`
}

function buildSharedAmbientAndTypographyJs(
  isVertical: boolean,
  initialCustomBgKey: string
): string {
  return `
    window.__appliedCustomBgKey = ${JSON.stringify(initialCustomBgKey)};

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
      var target = ${isVertical ? 'document.querySelector(".vertical-container")' : "document.body"};
      if (target) {
        if (config.fontFamily) target.style.fontFamily = config.fontFamily;
        if (config.fontSize) target.style.fontSize = config.fontSize + "px";
        if (config.fontWeight) target.style.fontWeight = config.fontWeight;
        if (config.lineHeight) target.style.lineHeight = config.lineHeight;
      }
      if (config.letterSpacingH) root.style.setProperty("--novel-letter-spacing-h", config.letterSpacingH);
      if (config.letterSpacingV) root.style.setProperty("--novel-letter-spacing-v", config.letterSpacingV);
      if (config.paragraphGapH) root.style.setProperty("--novel-paragraph-gap-h", config.paragraphGapH);
      if (config.paragraphGapV) root.style.setProperty("--novel-paragraph-gap-v", config.paragraphGapV);
      if (config.emptyLineH) root.style.setProperty("--novel-empty-line-h", config.emptyLineH);
      if (config.emptyLineV) root.style.setProperty("--novel-empty-line-v", config.emptyLineV);
      if (config.sidePadding) root.style.setProperty("--novel-side-padding", config.sidePadding);
      if (config.contentMaxWidth) root.style.setProperty("--novel-content-max-width", config.contentMaxWidth);
      if (config.textAlign) root.style.setProperty("--novel-text-align", config.textAlign);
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
    };`
}

interface BuildHtmlOptions {
  chunks: NovelChunkItem[]
  settings: NovelReaderSettings
  initialChunkId?: string | null
  initialPage?: number | null
  /** 续读锚点：块 id + 段内偏移 + 文本锚点，正文/排版变化后可安全回退 */
  initialAnchor?: { chunkId?: string | null; page?: number; offset?: number; quote?: string } | null
  title: string
  seriesNav?: SeriesEpisodeNavState | null
  imageCache?: Record<
    string,
    { dataUrl: string; title?: string; author?: string; illustId?: number }
  >
  ambientActive?: boolean
  ambientBgCss?: string
  /** 文档代际：切章后旧文档的迟到消息按代际丢弃，避免跨篇写入 */
  ownerGeneration?: number
  /** 是否允许应用「大屏版心」（仅 iPad 全屏模式生效） */
  allowContentWidth?: boolean
}

/**
 * 构建沉浸式横向流式排版 HTML 模板
 */
function buildHorizontalImmersiveHtml(options: BuildHtmlOptions): string {
  const {
    chunks,
    settings,
    initialChunkId,
    initialPage,
    initialAnchor,
    title,
    seriesNav,
    imageCache,
    ambientActive,
    ambientBgCss: propBgCss,
    ownerGeneration,
    allowContentWidth,
  } = options
  const tp = buildTypographyPayload(settings, {
    includeCustomBgDataUrl: true,
    allowContentWidth,
  })
  const effectiveAmbientActive = Boolean(ambientActive && !tp.paperActive)
  const hasCustomBgImage = tp.customBgActive && Boolean(tp.customBgDataUrl)
  const ambientBgCss = propBgCss || "transparent"

  const fontFamily = tp.fontFamily
  const fontWeight = tp.fontWeight
  const lineHeight = tp.lineHeight

  const bodyParts: string[] = []
  let currentPage = 1
  const firstChunk = chunks[0]

  for (const chunk of chunks) {
    if (chunk.type === "newpage") {
      currentPage = chunk.page ?? 1
      bodyParts.push(
        `<div id="${chunk.id}" class="novel-chunk page-divider${chunk === firstChunk ? " page-divider-first" : ""}" data-page="${chunk.page ?? 1}" data-chunk-id="${chunk.id}">
          <span class="page-badge">第 ${chunk.page ?? 1} 页</span>
        </div>`
      )
    } else if (chunk.type === "chapter") {
      bodyParts.push(
        `<div id="${chunk.id}" class="novel-chunk chapter-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
          <div class="chapter-tag">CHAPTER</div>
          <h2 class="chapter-title">${formatPixivRubyToHtml(chunk.title ?? "")}</h2>
        </div>`
      )
    } else if (chunk.type === "uploadedimage") {
      const cached = imageCache?.[chunk.id]
      if (cached?.dataUrl) {
        bodyParts.push(
          `<div id="${chunk.id}" class="novel-chunk illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
            <img class="novel-img" src="${cached.dataUrl}" alt="插图" />
          </div>`
        )
      } else {
        bodyParts.push(
          `<div id="${chunk.id}" class="novel-chunk illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
            <div class="illust-placeholder" data-chunk-id="${chunk.id}">
              <div class="illust-spinner"></div>
              <span class="illust-hint">正文插图 #${escapeHtml(chunk.imageId ?? "")}</span>
            </div>
          </div>`
        )
      }
    } else if (chunk.type === "pixivimage") {
      const cached = imageCache?.[chunk.id]
      if (cached?.dataUrl) {
        bodyParts.push(
          `<div id="${chunk.id}" class="novel-chunk illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
            <div class="pixiv-illust-card" onclick="handleOpenIllust(${chunk.illustId})">
              <img class="novel-img" src="${cached.dataUrl}" alt="${escapeHtml(cached.title || "Pixiv 插画")}" />
              ${cached.title ? `<div class="illust-caption"><span class="illust-title">${escapeHtml(cached.title)}</span>${cached.author ? `<span class="illust-author"> · by ${escapeHtml(cached.author)}</span>` : ""}</div>` : ""}
            </div>
          </div>`
        )
      } else {
        bodyParts.push(
          `<div id="${chunk.id}" class="novel-chunk illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
            <div class="illust-placeholder" onclick="handleOpenIllust(${chunk.illustId})" data-chunk-id="${chunk.id}">
              <div class="illust-spinner"></div>
              <span class="illust-hint">Pixiv 插画 #${chunk.illustId}</span>
            </div>
          </div>`
        )
      }
    } else if (chunk.type === "jump") {
      bodyParts.push(
        `<div id="${chunk.id}" class="novel-chunk page-divider" data-page="${currentPage}" data-chunk-id="${chunk.id}">
          <button class="jump-btn" onclick="handleJumpToPage(${chunk.page ?? 1})">📄 跳转至第 ${chunk.page ?? 1} 页 →</button>
        </div>`
      )
    } else if (chunk.type === "text") {
      const renderedParagraphs = renderNovelParagraphsHtml(
        chunk.text || "",
        formatPixivRubyToHtml,
        false
      )
      bodyParts.push(
        `<div id="${chunk.id}" class="novel-chunk text-chunk-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
          ${renderedParagraphs}
        </div>`
      )
    }
  }

  // 结尾：系列翻页器（横排文末）
  let footerHtml = ""
  if (seriesNav?.seriesID) {
    const seriesTitleText = seriesNav.seriesTitle || "系列目录"
    const episodeText = seriesNav.episodeNumber != null ? `（第${seriesNav.episodeNumber}话）` : ""
    const hasPrev = Boolean(seriesNav.hasPrev && seriesNav.prevID)
    const hasNext = Boolean(seriesNav.hasNext && seriesNav.nextID)

    const booksIconUrl = getBooksSymbolDataUrl()
    const leftIconUrl = getLeftSymbolDataUrl()
    const rightIconUrl = getRightSymbolDataUrl()

    footerHtml = `
      <div class="novel-footer-container">
        <div class="novel-end-divider">✦ 本话完 ✦</div>
        <div class="series-nav-bar">
          <button class="series-nav-circle series-nav-prev ${hasPrev ? "" : "hidden"}" ${hasPrev ? `onclick="handleSeriesNav('prev', ${seriesNav.prevID})"` : "disabled"} title="上一话">
            ${leftIconUrl ? `<img class="nav-arrow-symbol" src="${leftIconUrl}" alt="‹" />` : "‹"}
          </button>
          <button class="series-nav-center" onclick="handleSeriesNav('series', ${seriesNav.seriesID})" title="查看系列详情">
            ${booksIconUrl ? `<img class="nav-series-symbol" src="${booksIconUrl}" alt="系列" />` : ""}
            <span class="nav-series-title">${escapeHtml(seriesTitleText)}${escapeHtml(episodeText)}</span>
          </button>
          <button class="series-nav-circle series-nav-next ${hasNext ? "" : "hidden"}" ${hasNext ? `onclick="handleSeriesNav('next', ${seriesNav.nextID})"` : "disabled"} title="下一话">
            ${rightIconUrl ? `<img class="nav-arrow-symbol" src="${rightIconUrl}" alt="›" />` : "›"}
          </button>
        </div>
      </div>
    `
  } else {
    footerHtml = `
      <div class="novel-footer-container">
        <div class="novel-end-divider">✦ 全文完 ✦</div>
      </div>
    `
  }

  const safeInitialChunk = JSON.stringify(initialChunkId || null)
  const safeInitialPage = JSON.stringify(typeof initialPage === "number" ? initialPage : null)
  const safeInitialAnchor = JSON.stringify({
    chunkId: initialAnchor?.chunkId ?? initialChunkId ?? null,
    page: typeof initialAnchor?.page === "number" ? initialAnchor.page : null,
    offset: typeof initialAnchor?.offset === "number" ? initialAnchor.offset : 0,
    quote: initialAnchor?.quote ?? "",
  })
  const safeOwnerGeneration = JSON.stringify(
    typeof ownerGeneration === "number" ? ownerGeneration : 0
  )

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<style>
${THEME_CSS_VARS}
${buildInitialPaperOverrideCss(tp)}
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
    background: ${ambientBgCss};
    opacity: ${effectiveAmbientActive ? 1 : 0};
    transition: background 0.4s ease, opacity 0.4s ease;
  }
${buildPaperBgLayerCss(tp)}
  html {
    background: ${effectiveAmbientActive || hasCustomBgImage ? "transparent !important" : "var(--bg-color)"};
    margin: 0;
    padding: 0;
  }
  body {
    margin: 0;
    padding: 0;
    background: ${effectiveAmbientActive || hasCustomBgImage ? "transparent !important" : "var(--bg-color)"};
    color: var(--text-color);
    -webkit-text-size-adjust: 100%;
    -webkit-user-select: text;
    user-select: text;
    overflow-x: hidden;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    font-family: ${fontFamily};
    font-size: ${tp.fontSize}px;
    font-weight: ${fontWeight};
    line-height: ${lineHeight};
    letter-spacing: var(--novel-letter-spacing-h, 0.03em);
  }

  .immersive-content-wrapper {
    width: 100%;
    max-width: var(--novel-content-max-width, 760px);
    margin: 0 auto;
    box-sizing: border-box;
    padding-top: 68px;
    padding-bottom: 100px;
    padding-left: max(var(--novel-side-padding, 24px), env(safe-area-inset-left));
    padding-right: max(var(--novel-side-padding, 24px), env(safe-area-inset-right));
  }

  @media (max-width: 480px) {
    .immersive-content-wrapper {
      padding-top: 64px;
      padding-bottom: 90px;
      padding-left: max(var(--novel-side-padding, 18px), env(safe-area-inset-left));
      padding-right: max(var(--novel-side-padding, 18px), env(safe-area-inset-right));
    }
  }

  .novel-header-title {
    font-size: 1.45em;
    font-weight: var(--novel-header-title-weight, 700);
    margin-bottom: 32px;
    color: var(--text-color);
    line-height: 1.35;
    border-bottom: 1px solid var(--divider-color);
    padding-bottom: 18px;
  }

  .paragraph {
    margin: 0 0 var(--novel-paragraph-gap-h, 1.15em) 0;
    white-space: pre-wrap;
    word-wrap: break-word;
    word-break: break-word;
    text-align: var(--novel-text-align, justify);
    line-break: strict;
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
  .empty-line {
    height: var(--novel-empty-line-h, 1.1em);
  }
  body[data-empty-lines="collapse"] .empty-line-extra {
    display: none;
  }

  .chapter-block {
    margin: 40px 0 24px 0;
    padding: 12px 16px;
    border-left: 4px solid var(--accent-color);
    background: rgba(0, 122, 255, 0.04);
    border-radius: 0 8px 8px 0;
  }
  .chapter-tag {
    font-size: 0.72em;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: var(--accent-color);
    margin-bottom: 4px;
  }
  .chapter-title {
    margin: 0;
    font-size: 1.28em;
    font-weight: var(--novel-chapter-classic-weight, 700);
    color: var(--text-color);
  }
  .chapter-title strong {
    font-weight: var(--novel-chapter-strong-weight, 800);
  }
  body[data-chapter-style="centered"] .chapter-block {
    margin: 44px 0 28px 0;
    padding: 8px;
    border-left: none;
    background: transparent;
    border-radius: 0;
    text-align: center;
  }
  body[data-chapter-style="centered"] .chapter-tag {
    display: none;
  }
  body[data-chapter-style="centered"] .chapter-title {
    font-size: 1.26em;
    font-weight: var(--novel-chapter-soft-weight, 600);
    letter-spacing: 0.06em;
  }
  body[data-chapter-style="minimal"] .chapter-block {
    margin: 40px 0 20px 0;
    padding: 0 0 10px 0;
    border-left: none;
    background: transparent;
    border-radius: 0;
    border-bottom: 1px solid var(--divider-color);
  }
  body[data-chapter-style="minimal"] .chapter-tag {
    display: none;
  }
  body[data-chapter-style="minimal"] .chapter-title {
    font-size: 1.24em;
    font-weight: var(--novel-chapter-soft-weight, 600);
  }

  .page-divider {
    margin: 36px 0 24px 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 12px;
  }
  /* 正文首个分页标记（多页小说的第 1 页）：上边距压到 12px，
     避免正文顶端凭空多出 36px 空白；仅横排版生效，竖排版无此定义。 */
  .page-divider-first {
    margin-top: 12px;
  }
  .page-divider::before, .page-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--divider-color);
  }
  .page-badge {
    font-size: 0.8em;
    color: var(--secondary-text-color);
    padding: 3px 12px;
    border-radius: 12px;
    background: rgba(128, 128, 128, 0.08);
  }

  .illust-block {
    margin: 28px 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
  }
  .novel-img {
    max-width: 100%;
    max-height: 75vh;
    border-radius: 12px;
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.12);
    object-fit: contain;
  }
  .pixiv-illust-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    cursor: pointer;
  }
  .illust-caption {
    margin-top: 10px;
    font-size: 0.82em;
    text-align: center;
    color: var(--accent-color);
  }
  .illust-author {
    color: var(--secondary-text-color);
  }
  .illust-placeholder {
    width: 100%;
    max-width: 380px;
    height: 180px;
    background: rgba(128, 128, 128, 0.08);
    border: 1px dashed var(--divider-color);
    border-radius: 12px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
  }
  .illust-spinner {
    width: 24px;
    height: 24px;
    border: 2px solid var(--divider-color);
    border-top-color: var(--accent-color);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to { transform: rotate(360deg); }
  }
  .illust-hint {
    font-size: 0.78em;
    color: var(--secondary-text-color);
  }

  .jump-btn {
    background: rgba(0, 122, 255, 0.08);
    color: var(--accent-color);
    border: 1px solid var(--accent-color);
    border-radius: 8px;
    padding: 8px 16px;
    font-size: 0.88em;
    cursor: pointer;
  }

  ruby rt {
    font-size: 0.55em;
    color: var(--secondary-text-color);
  }
  strong { font-weight: 700; }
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

  .novel-footer-container {
    margin-top: 60px;
    padding-top: 24px;
    border-top: 1px solid var(--divider-color);
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .novel-end-divider {
    font-size: 0.88em;
    letter-spacing: 0.2em;
    color: var(--secondary-text-color);
    margin-bottom: 24px;
  }
  .series-nav-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    max-width: 520px;
  }
  .series-nav-circle {
    width: 44px;
    height: 44px;
    border-radius: 22px;
    background: var(--card-bg);
    border: 0.5px solid var(--card-border);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--accent-color);
    cursor: pointer;
    -webkit-backdrop-filter: blur(25px) saturate(190%);
    backdrop-filter: blur(25px) saturate(190%);
    box-shadow: var(--glass-shadow);
    flex-shrink: 0;
    transition: opacity 0.15s ease;
  }
  .series-nav-circle.hidden {
    visibility: hidden;
    pointer-events: none;
  }
  .series-nav-center {
    flex: 1;
    max-width: 380px;
    margin: 0 12px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 0 16px;
    border-radius: 22px;
    background: var(--card-bg);
    border: 0.5px solid var(--card-border);
    color: var(--accent-color);
    font-size: 0.9em;
    font-weight: 600;
    cursor: pointer;
    overflow: hidden;
    -webkit-backdrop-filter: blur(25px) saturate(190%);
    backdrop-filter: blur(25px) saturate(190%);
    box-shadow: var(--glass-shadow);
  }
  .nav-series-symbol {
    width: 17px;
    height: 17px;
    object-fit: contain;
    flex-shrink: 0;
    vertical-align: middle;
  }
  .nav-arrow-symbol {
    width: 17px;
    height: 17px;
    object-fit: contain;
    flex-shrink: 0;
    vertical-align: middle;
  }
  .nav-series-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
${NOVEL_READER_RUNTIME_CSS}
</style>
</head>
<body data-indent="${tp.indentMode}" data-empty-lines="${tp.emptyLineMode}" data-chapter-style="${tp.chapterStyle}" data-paper-active="${tp.paperActive ? "1" : "0"}">
  <div id="ambient-bg-layer" class="ambient-bg-layer"></div>
  <div id="paper-bg-layer" class="paper-bg-layer" data-active="${hasCustomBgImage ? "1" : "0"}" data-has-image="${hasCustomBgImage ? "1" : "0"}"></div>
  <div id="paper-bg-overlay" class="paper-bg-overlay"></div>
  <div class="immersive-content-wrapper">
    <div id="novel-top-anchor" class="novel-chunk" data-page="1" data-chunk-id="novel-top-anchor"></div>
    <h1 class="novel-header-title">${escapeHtml(title)}</h1>
    ${bodyParts.join("\n")}
    ${footerHtml}
  </div>

  <script>
${NOVEL_READER_RUNTIME_JS}
    var targetChunkId = ${safeInitialChunk};
    var targetPage = ${safeInitialPage};
    var initialAnchor = ${safeInitialAnchor};
    var isRestoring = true;
    // 文档代际标识：本页脚本只代表这一次载入的正文，旧文档（已被替换）的迟到回调一律不再向上通报
    var novelOwnerId = ${safeOwnerGeneration};
    window.__novelOwnerId = novelOwnerId;
    function postNovelMessage(name, payload) {
      if (window.__novelOwnerId !== novelOwnerId) return false;
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (!handlers || !handlers[name]) return false;
      var body = payload || {};
      body.owner = novelOwnerId;
      handlers[name].postMessage(body);
      return true;
    }

${buildSharedAmbientAndTypographyJs(false, tp.customBgKey)}

    function handleOpenIllust(illustId) {
      postNovelMessage("openIllust", { illustId: illustId });
    }

    function handleJumpToPage(page) {
      postNovelMessage("jumpToPage", { page: page });
    }

    function handleSeriesNav(action, id) {
      postNovelMessage("onSeriesNav", { action: action, id: id });
    }

    window.updateSeriesNav = function(nav) {
      if (!nav || !nav.seriesID) return;
      var container = document.querySelector(".series-nav-bar");
      if (!container) return;
      var prevBtn = container.querySelector(".series-nav-prev");
      var nextBtn = container.querySelector(".series-nav-next");
      var titleSpan = container.querySelector(".nav-series-title");
      if (titleSpan) {
        var epText = nav.episodeNumber != null ? "（第" + nav.episodeNumber + "话）" : "";
        titleSpan.innerText = (nav.seriesTitle || "系列目录") + epText;
      }
      if (prevBtn) {
        if (nav.hasPrev && nav.prevID) {
          prevBtn.classList.remove("hidden");
          prevBtn.onclick = function() { handleSeriesNav("prev", nav.prevID); };
        } else {
          prevBtn.classList.add("hidden");
          prevBtn.onclick = null;
        }
      }
      if (nextBtn) {
        if (nav.hasNext && nav.nextID) {
          nextBtn.classList.remove("hidden");
          nextBtn.onclick = function() { handleSeriesNav("next", nav.nextID); };
        } else {
          nextBtn.classList.add("hidden");
          nextBtn.onclick = null;
        }
      }
    };

    function handleLinkClick(url) {
      postNovelMessage("openLink", { url: url });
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
          '<img class="novel-img" src="' + safeSrc + '" alt="' + (safeTitle || '插图') + '" />' +
          captionHtml +
          '</div>';
      } else {
        container.innerHTML = '<img class="novel-img" src="' + safeSrc + '" alt="正文插图" />';
      }
      // 插图撑开高度后重新对齐续读位置，避免迟加载把阅读位置推走
      if (typeof realignToTarget === "function") realignToTarget();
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

    function notifyReaderReady() {
      flushPendingImages();
      postNovelMessage("readerReady", {});
    }

    window.addEventListener("DOMContentLoaded", notifyReaderReady);
    window.addEventListener("load", notifyReaderReady);
    if (document.readyState === "complete" || document.readyState === "interactive") {
      setTimeout(notifyReaderReady, 0);
    }

    function checkPlaceholders() {
      flushPendingImages();
      var spinners = document.querySelectorAll(".illust-spinner");
      if (spinners.length > 0) {
        postNovelMessage("readerReady", {});
      }
    }
    setTimeout(checkPlaceholders, 300);
    setTimeout(checkPlaceholders, 1000);
    setTimeout(checkPlaceholders, 2500);

    // 续读恢复：块 id → 文本锚点 → 页码 → 开头，统一交给运行时判定
    var READER_SETTLE_MS = 6000;
    function restoreProgress(chunkId) {
      var target = chunkId || targetChunkId;
      var payload = { chunkId: target, page: targetPage, quote: initialAnchor.quote,
        offset: initialAnchor.offset };
      NovelReaderRuntime.setSettling(true);
      var result = NovelReaderRuntime.jumpToAnchor(payload);
      if (result.chunkId && result.matched !== "start") return true;
      if (target && target !== "novel-top-anchor") {
        var el = document.getElementById(target);
        if (el) {
          NovelReaderRuntime.scrollElementIntoView(el);
          return true;
        }
      }
      return false;
    }

    // 图片迟加载会改变文档高度：仅在「待稳态」内重新对齐，用户已滚动则绝不拉回
    function realignToTarget() {
      NovelReaderRuntime.realignAfterContentChange(function() {
        restoreProgress(targetChunkId);
      });
    }

    function finishSettling() {
      isRestoring = false;
      NovelReaderRuntime.setSettling(false);
      initObserver();
    }

    // 目录 / 检索命中跳转（TS 侧下发），跳转后高亮命中片段
    window.jumpToReaderAnchor = function(payload) {
      isRestoring = true;
      var target = (payload && payload.chunkId) || null;
      if (target) targetChunkId = target;
      var result = NovelReaderRuntime.jumpToAnchor(payload || {});
      if (payload && payload.quote) {
        var hitEl = NovelReaderRuntime.findElementForQuote(payload.quote, target);
        if (hitEl) NovelReaderRuntime.highlightQuote(hitEl, payload.quote);
      }
      setTimeout(function() {
        isRestoring = false;
        NovelReaderRuntime.setSettling(false);
      }, 300);
      return result;
    };

    window.clearReaderHighlight = function() { NovelReaderRuntime.clearHighlight(); };

    // 程序化滚动（恢复/跳转）不算用户接管；用户一旦主动滚动就放弃自动校正，绝不拉回
    function noteReaderScroll() {
      if (NovelReaderRuntime.noteScroll() && isRestoring) finishSettling();
    }
    window.addEventListener("touchstart", function() {
      NovelReaderRuntime.setSettling(false);
    }, { passive: true });
    window.addEventListener("scroll", function() {
      noteReaderScroll();
    }, { passive: true });

    document.addEventListener("click", function(e) {
      var selection = window.getSelection();
      if (selection && selection.toString().trim().length > 0) return;
      var target = e.target;
      if (target.closest("button") || target.closest("a") || target.closest(".pixiv-illust-card")) {
        return;
      }
      postNovelMessage("toggleControls", {});
    });

    var progressTimer = null;
    var lastReportedChunk = null;

    function initObserver() {
      if (!window.IntersectionObserver) return;
      var observer = new IntersectionObserver(function(entries) {
        if (isRestoring) return;
        var visibleEntries = entries.filter(function(entry) { return entry.isIntersecting; });
        if (visibleEntries.length === 0) return;

        var topEntry = visibleEntries[0];
        var chunkId = topEntry.target.getAttribute("data-chunk-id");
        var pageAttr = topEntry.target.getAttribute("data-page");
        var page = pageAttr ? parseInt(pageAttr, 10) : 1;
        var anchorInfo = NovelReaderRuntime.computeAnchor(
          topEntry.target, Math.max(24, window.innerHeight * 0.15)) || { offset: 0, quote: "" };

        if (chunkId && chunkId !== lastReportedChunk) {
          lastReportedChunk = chunkId;
          if (progressTimer) clearTimeout(progressTimer);
          progressTimer = setTimeout(function() {
            postNovelMessage("onProgressChange", { page: page, chunkId: chunkId,
              offset: anchorInfo.offset || 0, quote: anchorInfo.quote || "" });
          }, 100);
        }
      }, {
        root: null,
        rootMargin: "-15% 0px -60% 0px",
        threshold: 0
      });

      var chunks = document.querySelectorAll(".novel-chunk");
      for (var i = 0; i < chunks.length; i++) {
        observer.observe(chunks[i]);
      }
    }

    window.addEventListener("DOMContentLoaded", function() {
      restoreProgress(targetChunkId);
      initObserver();
      setTimeout(function() {
        if (!NovelReaderRuntime.hasUserTakenOver()) restoreProgress(targetChunkId);
      }, 250);
      setTimeout(function() {
        if (NovelReaderRuntime.isSettling() && !NovelReaderRuntime.hasUserTakenOver()) {
          restoreProgress(targetChunkId);
        }
      }, 1200);
      // 待稳态兜底：图片迟迟不返回时也必须恢复进度上报
      setTimeout(function() {
        if (isRestoring && !NovelReaderRuntime.hasUserTakenOver()) finishSettling();
      }, READER_SETTLE_MS);
    });
  </script>
</body>
</html>`
}

/**
 * 构建沉浸式竖向文库本直书排版 HTML 模板（从右向左翻阅，日式传统文库本排版）
 */
function buildVerticalImmersiveHtml(options: BuildHtmlOptions): string {
  const {
    chunks,
    settings,
    initialChunkId,
    initialPage,
    initialAnchor,
    title,
    seriesNav,
    imageCache,
    ambientActive,
    ambientBgCss: propBgCss,
    ownerGeneration,
    allowContentWidth,
  } = options
  const tp = buildTypographyPayload(settings, {
    includeCustomBgDataUrl: true,
    allowContentWidth,
  })
  const effectiveAmbientActive = Boolean(ambientActive && !tp.paperActive)
  const hasCustomBgImage = tp.customBgActive && Boolean(tp.customBgDataUrl)
  const ambientBgCss = propBgCss || "transparent"

  const fontFamily = tp.fontFamily
  const fontWeight = tp.fontWeight
  const lineHeight = tp.lineHeight

  const bodyParts: string[] = []
  let currentPage = 1
  const firstChunk = chunks[0]

  for (const chunk of chunks) {
    if (chunk.type === "newpage") {
      currentPage = chunk.page ?? 1
      bodyParts.push(
        `<div id="${chunk.id}" class="novel-chunk page-divider${chunk === firstChunk ? " page-divider-first" : ""}" data-page="${chunk.page ?? 1}" data-chunk-id="${chunk.id}">
          <span class="page-badge">第 ${chunk.page ?? 1} 页</span>
        </div>`
      )
    } else if (chunk.type === "chapter") {
      bodyParts.push(
        `<div id="${chunk.id}" class="novel-chunk chapter-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
          <div class="chapter-tag">CHAPTER</div>
          <h2 class="chapter-title">${formatPixivRubyToHtml(chunk.title ?? "")}</h2>
        </div>`
      )
    } else if (chunk.type === "uploadedimage") {
      const cached = imageCache?.[chunk.id]
      if (cached?.dataUrl) {
        bodyParts.push(
          `<div id="${chunk.id}" class="novel-chunk illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
            <img class="novel-img" src="${cached.dataUrl}" alt="插图" />
          </div>`
        )
      } else {
        bodyParts.push(
          `<div id="${chunk.id}" class="novel-chunk illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
            <div class="illust-placeholder" data-chunk-id="${chunk.id}">
              <div class="illust-spinner"></div>
              <span class="illust-hint">正文插图 #${escapeHtml(chunk.imageId ?? "")}</span>
            </div>
          </div>`
        )
      }
    } else if (chunk.type === "pixivimage") {
      const cached = imageCache?.[chunk.id]
      if (cached?.dataUrl) {
        bodyParts.push(
          `<div id="${chunk.id}" class="novel-chunk illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
            <div class="pixiv-illust-card" onclick="handleOpenIllust(${chunk.illustId})">
              <img class="novel-img" src="${cached.dataUrl}" alt="${escapeHtml(cached.title || "Pixiv 插画")}" />
              ${cached.title ? `<div class="illust-caption"><span class="illust-title">${escapeHtml(cached.title)}</span>${cached.author ? `<span class="illust-author"> · by ${escapeHtml(cached.author)}</span>` : ""}</div>` : ""}
            </div>
          </div>`
        )
      } else {
        bodyParts.push(
          `<div id="${chunk.id}" class="novel-chunk illust-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
            <div class="illust-placeholder" onclick="handleOpenIllust(${chunk.illustId})" data-chunk-id="${chunk.id}">
              <div class="illust-spinner"></div>
              <span class="illust-hint">Pixiv 插画 #${chunk.illustId}</span>
            </div>
          </div>`
        )
      }
    } else if (chunk.type === "jump") {
      bodyParts.push(
        `<div id="${chunk.id}" class="novel-chunk page-divider" data-page="${currentPage}" data-chunk-id="${chunk.id}">
          <button class="jump-btn" onclick="handleJumpToPage(${chunk.page ?? 1})">📄 跳转至第 ${chunk.page ?? 1} 页 →</button>
        </div>`
      )
    } else if (chunk.type === "text") {
      const renderedParagraphs = renderNovelParagraphsHtml(
        chunk.text || "",
        formatPixivRubyToHtml,
        true
      )
      bodyParts.push(
        `<div id="${chunk.id}" class="novel-chunk text-chunk-block" data-page="${currentPage}" data-chunk-id="${chunk.id}">
          ${renderedParagraphs}
        </div>`
      )
    }
  }

  // 结尾：系列翻页器（文库本最左侧文末，纯正纵列直书立柱方案 A）
  let footerHtml = ""
  if (seriesNav?.seriesID) {
    const seriesTitleText = seriesNav.seriesTitle || "系列目录"
    const episodeText = seriesNav.episodeNumber != null ? `（第${seriesNav.episodeNumber}话）` : ""
    const hasPrev = Boolean(seriesNav.hasPrev && seriesNav.prevID)
    const hasNext = Boolean(seriesNav.hasNext && seriesNav.nextID)

    const booksIconUrl = getBooksSymbolDataUrl()
    const upIconUrl = getUpSymbolDataUrl()
    const downIconUrl = getDownSymbolDataUrl()

    footerHtml = `
      <div class="novel-footer-vertical">
        <!-- 第一列（右）：竖排 本话完 -->
        <div class="novel-end-divider-vertical">✦ 本话完 ✦</div>

        <!-- 第二列（左）：纵列直书章节切换立柱 -->
        <div class="series-nav-bar-vertical">
          <!-- 上一话：chevron.up -->
          <button class="series-nav-circle-vertical series-nav-prev ${hasPrev ? "" : "hidden"}" ${hasPrev ? `onclick="handleSeriesNav('prev', ${seriesNav.prevID})"` : "disabled"} title="上一话">
            ${upIconUrl ? `<img class="nav-arrow-symbol" src="${upIconUrl}" alt="‹" />` : "‹"}
          </button>

          <!-- 系列胶囊（竖立立柱）：books.vertical + 竖排直书标题 -->
          <button class="series-nav-center-vertical" onclick="handleSeriesNav('series', ${seriesNav.seriesID})" title="查看系列详情">
            ${booksIconUrl ? `<img class="nav-series-symbol-vertical" src="${booksIconUrl}" alt="系列" />` : ""}
            <span class="nav-series-title-vertical">${escapeHtml(seriesTitleText)}${escapeHtml(episodeText)}</span>
          </button>

          <!-- 下一话：chevron.down -->
          <button class="series-nav-circle-vertical series-nav-next ${hasNext ? "" : "hidden"}" ${hasNext ? `onclick="handleSeriesNav('next', ${seriesNav.nextID})"` : "disabled"} title="下一话">
            ${downIconUrl ? `<img class="nav-arrow-symbol" src="${downIconUrl}" alt="›" />` : "›"}
          </button>
        </div>
      </div>
    `
  } else {
    footerHtml = `
      <div class="novel-footer-vertical">
        <div class="novel-end-divider-vertical">✦ 全文完 ✦</div>
      </div>
    `
  }

  const safeInitialChunk = JSON.stringify(initialChunkId || null)
  const safeInitialPage = JSON.stringify(typeof initialPage === "number" ? initialPage : null)
  const safeInitialAnchor = JSON.stringify({
    chunkId: initialAnchor?.chunkId ?? initialChunkId ?? null,
    page: typeof initialAnchor?.page === "number" ? initialAnchor.page : null,
    offset: typeof initialAnchor?.offset === "number" ? initialAnchor.offset : 0,
    quote: initialAnchor?.quote ?? "",
  })
  const safeOwnerGeneration = JSON.stringify(
    typeof ownerGeneration === "number" ? ownerGeneration : 0
  )

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<style>
${THEME_CSS_VARS}
${buildInitialPaperOverrideCss(tp)}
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
    background: ${ambientBgCss};
    opacity: ${effectiveAmbientActive ? 1 : 0};
    transition: background 0.4s ease, opacity 0.4s ease;
  }
${buildPaperBgLayerCss(tp)}
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: ${effectiveAmbientActive || hasCustomBgImage ? "transparent !important" : "var(--bg-color)"};
    color: var(--text-color);
    -webkit-text-size-adjust: 100%;
    -webkit-user-select: text;
    user-select: text;
  }

  .vertical-container {
    width: 100%;
    height: 100%;
    min-height: 100%;
    box-sizing: border-box;
    padding-top: 76px;
    padding-bottom: 64px;
    padding-left: max(var(--novel-side-padding, 24px), env(safe-area-inset-left));
    padding-right: max(var(--novel-side-padding, 24px), env(safe-area-inset-right));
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

  .vertical-title-section {
    margin: 0 36px 0 16px;
    display: inline-block;
    height: 100%;
    vertical-align: top;
  }

  .vertical-header-title {
    font-size: 1.4em;
    font-weight: var(--novel-header-title-weight, 700);
    color: var(--text-color);
    line-height: 1.4;
    margin: 0;
    border-left: 2px solid var(--divider-color);
    padding-left: 14px;
    letter-spacing: 0.08em;
  }

  .text-chunk-block {
    display: inline-block;
    height: 100%;
    vertical-align: top;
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
    margin: 0 32px;
    border-left: 3px solid var(--accent-color);
    padding-left: 12px;
    display: inline-block;
    height: 100%;
    vertical-align: top;
  }
  .chapter-tag {
    font-size: 0.7em;
    font-weight: bold;
    color: var(--accent-color);
    margin-bottom: 6px;
    letter-spacing: 0.08em;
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
    margin: 0 36px;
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
    margin: 0 30px;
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
    margin: 0 24px;
    padding: 0 8px;
    border-left: 1px dashed var(--divider-color);
    display: inline-flex;
    align-items: center;
    height: 100%;
    vertical-align: middle;
  }
  .page-badge {
    font-size: 0.75em;
    color: var(--secondary-text-color);
    padding: 4px 8px;
    writing-mode: horizontal-tb;
    -webkit-writing-mode: horizontal-tb;
    background: rgba(128, 128, 128, 0.08);
    border-radius: 10px;
  }

  .illust-block {
    margin: 0 20px;
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    vertical-align: middle;
    height: 100%;
  }
  .novel-img {
    max-height: 72vh;
    max-width: 72vw;
    border-radius: 12px;
    object-fit: contain;
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.12);
  }
  .pixiv-illust-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    cursor: pointer;
  }
  .illust-caption {
    margin-top: 8px;
    font-size: 0.78em;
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
    background: rgba(128, 128, 128, 0.08);
    border: 1px dashed var(--divider-color);
    border-radius: 12px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    writing-mode: horizontal-tb;
    -webkit-writing-mode: horizontal-tb;
  }
  .illust-spinner {
    width: 22px;
    height: 22px;
    border: 2px solid var(--divider-color);
    border-top-color: var(--accent-color);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to { transform: rotate(360deg); }
  }
  .illust-hint {
    font-size: 0.75em;
    color: var(--secondary-text-color);
    writing-mode: horizontal-tb;
    -webkit-writing-mode: horizontal-tb;
  }

  .jump-btn {
    background: rgba(0, 122, 255, 0.08);
    color: var(--accent-color);
    border: 1px solid var(--accent-color);
    border-radius: 8px;
    padding: 8px 16px;
    font-size: 0.88em;
    cursor: pointer;
    writing-mode: horizontal-tb;
    -webkit-writing-mode: horizontal-tb;
  }

  ruby rt {
    font-size: 0.55em;
    color: var(--secondary-text-color);
  }
  strong { font-weight: 700; }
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

  .novel-footer-vertical {
    margin: 0 48px 0 24px;
    display: inline-flex;
    flex-direction: row-reverse;
    align-items: center;
    justify-content: center;
    height: 100%;
    vertical-align: top;
    gap: 36px;
  }
  .novel-end-divider-vertical {
    writing-mode: vertical-rl;
    -webkit-writing-mode: vertical-rl;
    text-orientation: upright;
    -webkit-text-orientation: upright;
    font-size: 0.95em;
    letter-spacing: 0.32em;
    color: var(--secondary-text-color);
    white-space: nowrap;
    padding: 0 10px;
    border-right: 1px dashed var(--divider-color);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .series-nav-bar-vertical {
    writing-mode: horizontal-tb !important;
    -webkit-writing-mode: horizontal-tb !important;
    display: flex !important;
    flex-direction: column !important;
    align-items: center !important;
    justify-content: center !important;
    gap: 14px;
    height: 100%;
    max-height: 80vh;
  }
  .series-nav-circle-vertical {
    width: 44px;
    height: 44px;
    border-radius: 22px;
    background: var(--card-bg);
    border: 0.5px solid var(--card-border);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--accent-color);
    cursor: pointer;
    -webkit-backdrop-filter: blur(25px) saturate(190%);
    backdrop-filter: blur(25px) saturate(190%);
    box-shadow: var(--glass-shadow);
    flex-shrink: 0;
    transition: opacity 0.15s ease;
  }
  .series-nav-circle-vertical.hidden {
    visibility: hidden;
    pointer-events: none;
  }
  .series-nav-center-vertical {
    writing-mode: horizontal-tb !important;
    -webkit-writing-mode: horizontal-tb !important;
    width: 44px;
    min-height: 150px;
    max-height: 380px;
    display: flex !important;
    flex-direction: column !important;
    align-items: center !important;
    justify-content: center !important;
    gap: 10px;
    padding: 16px 0;
    border-radius: 22px;
    background: var(--card-bg);
    border: 0.5px solid var(--card-border);
    color: var(--accent-color);
    cursor: pointer;
    -webkit-backdrop-filter: blur(25px) saturate(190%);
    backdrop-filter: blur(25px) saturate(190%);
    box-shadow: var(--glass-shadow);
    overflow: hidden;
  }
  .nav-series-symbol-vertical {
    width: 21px;
    height: 21px;
    object-fit: contain;
    flex-shrink: 0;
    margin-bottom: 5px;
  }
  .nav-series-title-vertical {
    writing-mode: vertical-rl;
    -webkit-writing-mode: vertical-rl;
    text-orientation: mixed;
    -webkit-text-orientation: mixed;
    font-size: 1.08em;
    font-weight: 600;
    line-height: 1.35;
    letter-spacing: 0.06em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-height: 300px;
    display: inline-block;
  }
  .nav-arrow-symbol {
    width: 17px;
    height: 17px;
    object-fit: contain;
    flex-shrink: 0;
    vertical-align: middle;
  }
  .series-nav-circle-vertical .nav-arrow-symbol {
    width: 19px;
    height: 19px;
  }
${NOVEL_READER_RUNTIME_CSS}
</style>
</head>
<body data-indent="${tp.indentMode}" data-empty-lines="${tp.emptyLineMode}" data-chapter-style="${tp.chapterStyle}" data-paper-active="${tp.paperActive ? "1" : "0"}">
  <div id="ambient-bg-layer" class="ambient-bg-layer"></div>
  <div id="paper-bg-layer" class="paper-bg-layer" data-active="${hasCustomBgImage ? "1" : "0"}" data-has-image="${hasCustomBgImage ? "1" : "0"}"></div>
  <div id="paper-bg-overlay" class="paper-bg-overlay"></div>
  <div class="vertical-container">
    <div id="novel-top-anchor" class="novel-chunk" data-page="1" data-chunk-id="novel-top-anchor" style="width: 1px; height: 100%; display: inline-block; visibility: hidden;"></div>
    <div class="vertical-title-section">
      <h1 class="vertical-header-title">${escapeHtml(title)}</h1>
    </div>
    ${bodyParts.join("\n")}
    ${footerHtml}
  </div>

  <script>
${NOVEL_READER_RUNTIME_JS}
    var targetChunkId = ${safeInitialChunk};
    var targetPage = ${safeInitialPage};
    var initialAnchor = ${safeInitialAnchor};
    var isRestoring = true;
    // 文档代际标识：本页脚本只代表这一次载入的正文，旧文档（已被替换）的迟到回调一律不再向上通报
    var novelOwnerId = ${safeOwnerGeneration};
    window.__novelOwnerId = novelOwnerId;
    function postNovelMessage(name, payload) {
      if (window.__novelOwnerId !== novelOwnerId) return false;
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (!handlers || !handlers[name]) return false;
      var body = payload || {};
      body.owner = novelOwnerId;
      handlers[name].postMessage(body);
      return true;
    }

${buildSharedAmbientAndTypographyJs(true, tp.customBgKey)}

    function handleOpenIllust(illustId) {
      postNovelMessage("openIllust", { illustId: illustId });
    }

    function handleJumpToPage(page) {
      postNovelMessage("jumpToPage", { page: page });
    }

    function handleSeriesNav(action, id) {
      postNovelMessage("onSeriesNav", { action: action, id: id });
    }

    window.updateSeriesNav = function(nav) {
      if (!nav || !nav.seriesID) return;
      var container = document.querySelector(".series-nav-bar-vertical") || document.querySelector(".series-nav-bar");
      if (!container) return;
      var prevBtn = container.querySelector(".series-nav-prev");
      var nextBtn = container.querySelector(".series-nav-next");
      var titleSpan = container.querySelector(".nav-series-title-vertical") || container.querySelector(".nav-series-title");
      if (titleSpan) {
        var epText = nav.episodeNumber != null ? "（第" + nav.episodeNumber + "话）" : "";
        titleSpan.innerText = (nav.seriesTitle || "系列目录") + epText;
      }
      if (prevBtn) {
        if (nav.hasPrev && nav.prevID) {
          prevBtn.classList.remove("hidden");
          prevBtn.onclick = function() { handleSeriesNav("prev", nav.prevID); };
        } else {
          prevBtn.classList.add("hidden");
          prevBtn.onclick = null;
        }
      }
      if (nextBtn) {
        if (nav.hasNext && nav.nextID) {
          nextBtn.classList.remove("hidden");
          nextBtn.onclick = function() { handleSeriesNav("next", nav.nextID); };
        } else {
          nextBtn.classList.add("hidden");
          nextBtn.onclick = null;
        }
      }
    };

    function handleLinkClick(url) {
      postNovelMessage("openLink", { url: url });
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
          '<img class="novel-img" src="' + safeSrc + '" alt="' + (safeTitle || '插图') + '" />' +
          captionHtml +
          '</div>';
      } else {
        container.innerHTML = '<img class="novel-img" src="' + safeSrc + '" alt="正文插图" />';
      }
      // 插图撑开高度后重新对齐续读位置，避免迟加载把阅读位置推走
      if (typeof realignToTarget === "function") realignToTarget();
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

    function notifyReaderReady() {
      flushPendingImages();
      postNovelMessage("readerReady", {});
    }

    window.addEventListener("DOMContentLoaded", notifyReaderReady);
    window.addEventListener("load", notifyReaderReady);
    if (document.readyState === "complete" || document.readyState === "interactive") {
      setTimeout(notifyReaderReady, 0);
    }

    function checkPlaceholders() {
      flushPendingImages();
      var spinners = document.querySelectorAll(".illust-spinner");
      if (spinners.length > 0) {
        postNovelMessage("readerReady", {});
      }
    }
    setTimeout(checkPlaceholders, 300);
    setTimeout(checkPlaceholders, 1000);
    setTimeout(checkPlaceholders, 2500);

    function scrollToNovelStart() {
      var container = document.querySelector(".vertical-container");
      if (container) {
        var maxScroll = Math.max(container.scrollWidth, 1000000);
        container.scrollLeft = maxScroll;
      }
    }

    // 续读恢复：块 id → 文本锚点 → 页码 → 直书起点（从右向左，起点在末尾）
    var READER_SETTLE_MS = 6000;
    function restoreProgress(chunkId) {
      var target = chunkId || targetChunkId;
      var payload = { chunkId: target, page: targetPage, quote: initialAnchor.quote,
        offset: initialAnchor.offset };
      NovelReaderRuntime.setSettling(true);
      var result = NovelReaderRuntime.jumpToAnchor(payload);
      if (result.chunkId && result.matched !== "start") return true;
      if (target && target !== "novel-top-anchor") {
        var el = document.getElementById(target);
        if (el) {
          NovelReaderRuntime.scrollElementIntoView(el);
          return true;
        }
      }
      scrollToNovelStart();
      return false;
    }

    function realignToTarget() {
      NovelReaderRuntime.realignAfterContentChange(function() {
        restoreProgress(targetChunkId);
      });
    }

    function finishSettling() {
      isRestoring = false;
      NovelReaderRuntime.setSettling(false);
      initObserver();
    }

    window.jumpToReaderAnchor = function(payload) {
      isRestoring = true;
      var target = (payload && payload.chunkId) || null;
      if (target) targetChunkId = target;
      var result = NovelReaderRuntime.jumpToAnchor(payload || {});
      if (payload && payload.quote) {
        var hitEl = NovelReaderRuntime.findElementForQuote(payload.quote, target);
        if (hitEl) NovelReaderRuntime.highlightQuote(hitEl, payload.quote);
      }
      setTimeout(function() {
        isRestoring = false;
        NovelReaderRuntime.setSettling(false);
      }, 300);
      return result;
    };

    window.clearReaderHighlight = function() { NovelReaderRuntime.clearHighlight(); };

    var containerEl = document.querySelector(".vertical-container");
    var scrollTarget = containerEl || window;

    function noteReaderScroll() {
      if (NovelReaderRuntime.noteScroll() && isRestoring) finishSettling();
    }
    scrollTarget.addEventListener("scroll", function() {
      noteReaderScroll();
    }, { passive: true });
    window.addEventListener("touchstart", function() {
      NovelReaderRuntime.setSettling(false);
    }, { passive: true });

    document.addEventListener("click", function(e) {
      var selection = window.getSelection();
      if (selection && selection.toString().trim().length > 0) return;
      var target = e.target;
      if (target.closest("button") || target.closest("a") || target.closest(".pixiv-illust-card")) {
        return;
      }
      postNovelMessage("toggleControls", {});
    });

    var progressTimer = null;
    var lastReportedChunk = null;

    function initObserver() {
      if (!window.IntersectionObserver) return;
      var observer = new IntersectionObserver(function(entries) {
        if (isRestoring) return;
        var visibleEntries = entries.filter(function(entry) { return entry.isIntersecting; });
        if (visibleEntries.length === 0) return;

        var rightEntry = visibleEntries[0];
        var chunkId = rightEntry.target.getAttribute("data-chunk-id");
        var pageAttr = rightEntry.target.getAttribute("data-page");
        var page = pageAttr ? parseInt(pageAttr, 10) : 1;
        var anchorInfo = NovelReaderRuntime.computeAnchor(
          rightEntry.target, Math.max(24, window.innerHeight * 0.15)) || { offset: 0, quote: "" };

        if (chunkId && chunkId !== lastReportedChunk) {
          lastReportedChunk = chunkId;
          if (progressTimer) clearTimeout(progressTimer);
          progressTimer = setTimeout(function() {
            postNovelMessage("onProgressChange", { page: page, chunkId: chunkId,
              offset: anchorInfo.offset || 0, quote: anchorInfo.quote || "" });
          }, 100);
        }
      }, {
        root: null,
        rootMargin: "0px -15% 0px -50%",
        threshold: 0
      });

      var chunks = document.querySelectorAll(".novel-chunk");
      for (var i = 0; i < chunks.length; i++) {
        observer.observe(chunks[i]);
      }
    }

    window.addEventListener("DOMContentLoaded", function() {
      restoreProgress(targetChunkId);
      initObserver();
      setTimeout(function() {
        if (!NovelReaderRuntime.hasUserTakenOver()) restoreProgress(targetChunkId);
      }, 250);
      setTimeout(function() {
        if (NovelReaderRuntime.isSettling() && !NovelReaderRuntime.hasUserTakenOver()) {
          restoreProgress(targetChunkId);
        }
      }, 1200);
      // 待稳态兜底：图片迟迟不返回时也必须恢复进度上报
      setTimeout(function() {
        if (isRestoring && !NovelReaderRuntime.hasUserTakenOver()) finishSettling();
      }, READER_SETTLE_MS);
    });
  </script>
</body>
</html>`
}

/**
 * 统一排版调度引擎：根据 settings.layoutDirection 分发横向流式排版或竖向文库本直书排版。
 * 导出以便离线测试直接校验生成 HTML 中的注入脚本与锚点协议（无需 WebView 宿主）。
 */
export function buildImmersiveHtml(options: BuildHtmlOptions): string {
  if (options.settings.layoutDirection === "vertical") {
    return buildVerticalImmersiveHtml(options)
  }
  return buildHorizontalImmersiveHtml(options)
}

export function NovelImmersiveReaderView(props: NovelImmersiveReaderViewProps) {
  const {
    novelId,
    title,
    caption,
    text,
    coverUrl,
    textEmbeddedImages,
    markerPage,
    currentPage: propCurrentPage = 1,
    initialChunkId,
    seriesID,
    seriesTitle,
    seriesPrev,
    seriesNext,
    episodeNumber,
    onClose,
    onToggleMarker,
    onToggleMarkerAtPage,
    onJumpToPage,
    onNavigateNovel,
    onNavigateSeries,
    allowContentWidth,
  } = props

  // 自治章节状态机：允许在沉浸全屏阅读器内部直接换章连续阅读，绝不退出全屏
  const [activeNovelId, setActiveNovelId] = useState(novelId)
  const [activeTitle, setActiveTitle] = useState(title)
  const [activeCaption, setActiveCaption] = useState(caption)
  const [activeText, setActiveText] = useState(text)
  const [activeCoverUrl, setActiveCoverUrl] = useState<string | null | undefined>(coverUrl)
  const [activeImages, setActiveImages] = useState<Record<string, TextEmbeddedImage> | undefined>(
    textEmbeddedImages
  )
  const [switchingEpisode, setSwitchingEpisode] = useState(false)
  const [switchHint, setSwitchHint] = useState<string | null>(null)
  /** 当前篇章是断网后由离线书库载入的（明确标注，不宣称为在线内容） */
  const [offlineEpisodeNotice, setOfflineEpisodeNotice] = useState<string | null>(null)

  // 内部换章后的书签页码（当前作品与父级传入的 novelId 不同时使用，避免把页码写到原作品）
  const [activeMarkerPage, setActiveMarkerPage] = useState<number | null>(null)

  // 当前内嵌 WebView 文档的代际标识：切章会换掉整篇正文文档，
  // 旧文档的迟到消息（滚动进度、跳页、系列翻页）一律按代际丢弃，绝不写到新作品。
  const documentGenerationRef = useRef(0)

  // 接入小说正文同款沉浸光感（设置值与状态跟随“对小说正文页启用”）
  const {
    ambientEnabled,
    ambientBackground,
    ambientPalette,
    ambientAlgorithm,
  } = useNovelExperimentalAmbientPalette(activeCoverUrl)
  const [settings, setSettings] = useState<NovelReaderSettings>(() => loadNovelReaderSettings())
  const paperDisablesAmbient = isPaperThemeDisablingAmbient(settings)
  const paperBackdropHex = resolvePaperBackdropHex(settings)
  const paperColorScheme = resolvePaperThemeColorScheme(settings)
  const isDark = useEffectiveIsDark()
  const ambientActive = !paperDisablesAmbient && ambientEnabled && (!!ambientBackground || !!ambientPalette)
  const ambientBgCss = generateAmbientBackgroundCss(ambientPalette, ambientAlgorithm, isDark)

  const [controlsVisible, setControlsVisible] = useState(true)
  const [showTypography, setShowTypography] = useState(false)
  const [currentPage, setCurrentPage] = useState(propCurrentPage)
  const [markerBusy, setMarkerBusy] = useState(false)

  // 当父组件 textEmbeddedImages 或 coverUrl 异步就绪时同步更新
  useEffect(() => {
    if (activeNovelId === novelId) {
      setActiveCaption(caption)
      if (textEmbeddedImages) setActiveImages(textEmbeddedImages)
      if (coverUrl !== undefined) setActiveCoverUrl(coverUrl)
    }
  }, [novelId, caption, textEmbeddedImages, coverUrl, activeNovelId])

  // 监听版式变更（字体、字号、行距、以及横竖排切换）
  useEffect(() => {
    return onNovelReaderSettingsChanged((updated) => {
      setSettings(updated)
    })
  }, [])

  // 离线书库里「已真实落盘」的插图路径（chunkId → 路径），供静默换章后的正文插图使用
  const offlineImagePaths = useMemo<Record<string, string>>(
    () => (activeNovelId ? offlineImagePathMap(activeNovelId) : {}),
    [activeNovelId]
  )

  // 直接复用小说正文页的话数导航 Hook，随 activeNovelId 自动异步补齐系列全集链表
  const nav = useSeriesEpisodeNav({
    workID: activeNovelId,
    seriesID,
    seriesTitleFallback: seriesTitle,
    kind: "novel",
    initialPrev: activeNovelId === novelId ? seriesPrev : null,
    initialNext: activeNovelId === novelId ? seriesNext : null,
    initialEpisodeNumber: activeNovelId === novelId ? episodeNumber : null,
  })
  const { session: translationSession, snapshot: translation } = useNovelTranslation(
    activeNovelId, activeTitle, activeCaption, activeText, nav.seriesID
  )
  const translationRef = useRef(translation)
  translationRef.current = translation

  const currentChunkIdRef = useRef<string | null>(initialChunkId ?? null)
  const novelIdRef = useRef(activeNovelId)
  // 当前阅读锚点（含正文版本/段内偏移/文本锚点），用于目录检索跳转后的「返回原位置」与跨文档恢复
  const currentAnchorRef = useRef<NovelReadingAnchor | null>(null)
  const returnAnchorRef = useRef<NovelReadingAnchor | null>(null)
  const [showOutlineSearch, setShowOutlineSearch] = useState(false)
  const [canReturnToPrevious, setCanReturnToPrevious] = useState(false)

  // 代际与当前作品引用必须在提交后统一更新，避免渲染期副作用导致消息校验错位
  useEffect(() => {
    novelIdRef.current = activeNovelId
  }, [activeNovelId])

  const controllerRef = useRef<any>(null)
  if (!controllerRef.current) {
    controllerRef.current = new WebViewController()
  }
  const controller = controllerRef.current

  // 分块解析
  const chunks = useMemo(() => {
    if (!activeText) return []
    return parseNovelToChunks(activeText, activeImages)
  }, [activeText, activeImages])

  // 正文/解析版本：正文或解析规则变化后，旧锚点按文本锚点安全回退
  const contentVersion = useMemo(() => computeNovelContentVersion(activeText), [activeText])
  const contentVersionRef = useRef(contentVersion)
  contentVersionRef.current = contentVersion
  const chunksRef = useRef<NovelChunkItem[]>([])
  chunksRef.current = chunks
  const displayedChunks = useMemo(() => {
    if (settings.pageDisplayMode === "continuous") return chunks
    const pages = groupChunksByPage(chunks)
    return pages.find((page) => page.page === currentPage)?.items ?? pages[0]?.items ?? []
  }, [chunks, currentPage, settings.pageDisplayMode])

  // 图片缓存
  const [imageCache, setImageCache] = useState<
    Record<string, { dataUrl: string; title?: string; author?: string; illustId?: number }>
  >({})
  const imageCacheRef = useRef(imageCache)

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

  // 页面就绪或重试时向 WebKit 重放所有已有缓存插图，确保零时序打空
  const replayLoadedImages = useCallback(() => {
    const ctrl = controllerRef.current
    if (!ctrl) return
    const currentCached = imageCacheRef.current
    const keys = Object.keys(currentCached)
    if (keys.length === 0) return
    for (const chunkId of keys) {
      const item = currentCached[chunkId]
      if (item?.dataUrl) {
        const script = `if (window.updateNovelImage) { window.updateNovelImage(${JSON.stringify(chunkId)}, ${JSON.stringify(item.dataUrl)}, ${JSON.stringify(item.title || "")}, ${JSON.stringify(item.author || "")}, ${item.illustId ?? "null"}); }`
        void ctrl.evaluateJavaScript(script).catch(() => {})
      }
    }
  }, [])
  const replayLoadedImagesRef = useRef(replayLoadedImages)
  replayLoadedImagesRef.current = replayLoadedImages

  // 关闭处理器：回传最终所在的 activeNovelId 与阅读位置（锚点含偏移与文本锚点）
  const handleClose = useCallback(() => {
    triggerHaptic("light")
    onClose(
      currentChunkIdRef.current,
      currentPage,
      activeNovelId,
      currentAnchorRef.current ?? undefined
    )
  }, [onClose, currentPage, activeNovelId])

  // 切换书签
  const handleToggleMarker = useCallback(async () => {
    if (markerBusy || !onToggleMarker) return
    triggerHaptic("medium")
    setMarkerBusy(true)
    try {
      await onToggleMarker()
    } finally {
      setMarkerBusy(false)
    }
  }, [markerBusy, onToggleMarker])

  // 跳页：内部换章后父级跳页回调仍绑定原作品，必须改写到当前作品自身的进度，避免跨篇污染
  const handlePageChange = useCallback(
    (page: number) => {
      triggerHaptic("selection")
      setCurrentPage(page)
      const ownerId = novelIdRef.current
      if (ownerId && ownerId !== novelId) {
        recordNovelProgress(ownerId, page, currentChunkIdRef.current ?? undefined, true)
      } else {
        onJumpToPage?.(page)
      }
      if (settings.pageDisplayMode === "paged") {
        currentAnchorRef.current = createNovelAnchor({
          novelId: ownerId,
          page,
          contentVersion: contentVersionRef.current,
        })
        currentChunkIdRef.current = null
      }
      const ctrl = controllerRef.current
      if (ctrl) {
        const targetId = `page-${page}`
        const script = `
          var el = document.getElementById(${JSON.stringify(targetId)}) || document.querySelector('[data-page="${page}"]');
          if (el) el.scrollIntoView({ inline: 'start', block: 'start', behavior: 'smooth' });
        `
        void ctrl.evaluateJavaScript(script).catch(() => {})
      }
    },
    [onJumpToPage, novelId, settings.pageDisplayMode]
  )

  // 书签：按「当前作品 + 当前页」写入，跨篇时直接落到该作品自己的书签接口
  const handleToggleActiveMarker = useCallback(async () => {
    if (markerBusy) return
    const ownerId = novelIdRef.current
    const page = Math.max(1, currentPageRef.current || 1)
    if (!ownerId) return
    if (ownerId === novelId) {
      // 父级 currentPage 可能滞后于阅读器内部页码，优先按阅读器当前页切换
      if (onToggleMarkerAtPage) {
        triggerHaptic("medium")
        setMarkerBusy(true)
        try {
          await onToggleMarkerAtPage(page)
        } catch (err: any) {
          console.warn("Toggle novel marker failed:", err?.message ?? err)
        } finally {
          setMarkerBusy(false)
        }
        return
      }
      await handleToggleMarker()
      return
    }

    triggerHaptic("medium")
    setMarkerBusy(true)
    try {
      const currentMarker = getCachedNovelMarker(ownerId) ?? null
      if (currentMarker === page) {
        await session.call((token) => deleteNovelMarker(ownerId, token))
        recordNovelMarker(ownerId, null)
        setActiveMarkerPage(null)
      } else {
        await session.call((token) => addNovelMarker(ownerId, page, token))
        recordNovelMarker(ownerId, page)
        setActiveMarkerPage(page)
      }
    } catch (err: any) {
      console.warn("Toggle novel marker failed:", err?.message ?? err)
    } finally {
      setMarkerBusy(false)
    }
  }, [handleToggleMarker, markerBusy, novelId, onToggleMarkerAtPage])

  /** 把锚点下发到 WebView：滚动 + 命中高亮，由运行时统一判定落点 */
  const sendReaderJump = useCallback((payload: {
    chunkId: string | null
    page: number
    offset: number
    quote?: string
  }) => {
    const ctrl = controllerRef.current
    if (!ctrl) return
    const script = `if (window.jumpToReaderAnchor) { window.jumpToReaderAnchor(${JSON.stringify({
      chunkId: payload.chunkId,
      page: payload.page,
      offset: payload.offset,
      quote: payload.quote ?? "",
    })}); }`
    void ctrl.evaluateJavaScript(script).catch(() => {})
  }, [])

  /** 目录 / 检索命中 → 锚点（命中文本同时作为可恢复文本锚点） */
  const anchorForJump = useCallback((target: NovelJumpTarget): NovelReadingAnchor => {
    const list = chunksRef.current
    const index = list.findIndex((item) => item.id === target.chunkId)
    const chunk = index >= 0 ? list[index] : null
    const sourceText = chunk ? (chunk.type === "chapter" ? chunk.title ?? "" : chunk.text ?? "") : ""
    const anchor = createNovelAnchor({
      novelId: activeNovelIdRef.current,
      page: target.page,
      chunkId: target.chunkId,
      chunkIndex: index >= 0 ? index : undefined,
      chunkText: sourceText,
      contentVersion: contentVersionRef.current,
      offset: target.offset,
    })
    if (target.quote) anchor.quote = target.quote
    return anchor
  }, [])

  const handleOutlineSearchJump = useCallback((target: NovelJumpTarget) => {
    // 记录跳转前位置，供「返回原位置」使用
    const previous = currentAnchorRef.current
    if (previous) {
      returnAnchorRef.current = previous
    } else if (currentChunkIdRef.current) {
      const list = chunksRef.current
      const index = list.findIndex((item) => item.id === currentChunkIdRef.current)
      const chunk = index >= 0 ? list[index] : null
      returnAnchorRef.current = createNovelAnchor({
        novelId: activeNovelIdRef.current,
        page: currentPageRef.current,
        chunkId: currentChunkIdRef.current,
        chunkIndex: index >= 0 ? index : undefined,
        chunkText: chunk ? (chunk.type === "chapter" ? chunk.title ?? "" : chunk.text ?? "") : "",
        contentVersion: contentVersionRef.current,
      })
    }
    setCanReturnToPrevious(Boolean(returnAnchorRef.current))

    const anchor = anchorForJump(target)
    const payload = readerJumpPayload(anchor, chunksRef.current, contentVersionRef.current)
    sendReaderJump(payload)
    currentChunkIdRef.current = target.chunkId
    if (target.page && target.page !== currentPageRef.current) {
      setCurrentPage(target.page)
    }
  }, [anchorForJump, sendReaderJump])

  const handleReturnToPrevious = useCallback(() => {
    const anchor = returnAnchorRef.current
    if (!anchor) return
    const payload = readerJumpPayload(anchor, chunksRef.current, contentVersionRef.current)
    sendReaderJump(payload)
    currentChunkIdRef.current = payload.chunkId
    if (payload.page && payload.page !== currentPageRef.current) setCurrentPage(payload.page)
    setCanReturnToPrevious(false)
  }, [sendReaderJump])

  // 沉浸阅读器内部静默换章管线（不退出全屏，瞬时无缝切章）
  const handleSwitchEpisode = useCallback(
    async (targetNovelId: number, direction: "prev" | "next") => {
      if (targetNovelId === activeNovelId || switchingEpisode) return
      triggerHaptic("light")
      setSwitchingEpisode(true)
      setSwitchHint(direction === "next" ? "正在载入下一话..." : "正在载入上一话...")
      let switchFailed = false

      try {
        const cached = getCachedNovel(targetNovelId)
        const offlineRecord = readOfflineEpisode(targetNovelId)
        const detailPromise = cached
          ? Promise.resolve(cached)
          : session.call((token) => novelDetail(targetNovelId, token))
        const viewerPromise = session.call((token) => novelViewerData(targetNovelId, token))

        let detail: PixivNovelDetail | PixivNovel | null = null
        let viewerText: string | null = null
        let viewerImages: Record<string, TextEmbeddedImage> | undefined
        try {
          const [remoteDetail, viewer] = await Promise.all([detailPromise, viewerPromise])
          detail = remoteDetail ?? null
          viewerText = viewer?.text ?? null
          viewerImages = viewer?.textEmbeddedImages
        } catch {
          // 网络失败且该话已离线保存时，用离线正文继续换章，绝不弹回原篇或报错退出
          if (!offlineRecord) throw new Error("offline-unavailable")
        }

        const offlineFallback = !viewerText && Boolean(offlineRecord)
        if (!detail && offlineRecord) {
          detail = synthesizeOfflineNovelDetail(offlineRecord, cached ?? null)
        }

        if (detail) {
          cacheNovel(detail)
          recordNovelHistory({ ...detail, is_muted: false, visible: true } as any)
        }

        const newTitle = detail?.title || offlineRecord?.title || (direction === "next" ? "下一话" : "上一话")
        const newText = viewerText || offlineRecord?.text || ""
        const newCover = extractNovelCoverUrl(detail) ?? offlineRecord?.coverUrl ?? null
        const newImages =
          viewerImages ??
          (detail as any)?.textEmbeddedImages ??
          (detail as any)?.text_embedded_images ??
          undefined

        // 读取该新章节的历史进度与书签（默认从开头开始）
        const saved = getNovelProgress(targetNovelId)
        const targetChunk = saved?.chunkId ?? null
        const targetPage = saved?.page ?? 1
        const detailMarker =
          (detail as any)?.novel_marker?.page ?? (detail as any)?.marker?.page ?? null
        const nextMarker = typeof detailMarker === "number" && detailMarker > 0
          ? detailMarker
          : (getCachedNovelMarker(targetNovelId) ?? null)
        if (typeof detailMarker === "number" && detailMarker > 0) {
          recordNovelMarker(targetNovelId, detailMarker)
        }

        setActiveNovelId(targetNovelId)
        setActiveTitle(newTitle)
        setActiveCaption(cleanHtmlCaption(detail?.caption))
        setActiveText(newText)
        setActiveCoverUrl(newCover)
        setActiveImages(newImages)
        setOfflineEpisodeNotice(offlineFallback ? "离线阅读：本话正文来自离线书库" : null)
        imageCacheRef.current = {}
        setImageCache({})
        setCurrentPage(targetPage)
        setActiveMarkerPage(nextMarker)
        currentChunkIdRef.current = targetChunk
        currentAnchorRef.current = saved ? anchorFromProgress(saved) : null

        // 视口平滑归位至开头
        const ctrl = controllerRef.current
        if (ctrl) {
          void ctrl
            .evaluateJavaScript(
              "if (typeof scrollToNovelStart === 'function') { scrollToNovelStart(); } else { window.scrollTo(0, 0); }"
            )
            .catch(() => {})
        }
        triggerHaptic("success")
      } catch {
        switchFailed = true
        triggerHaptic("error")
        setSwitchHint("载入失败，请重试")
        setTimeout(() => setSwitchHint(null), 2000)
      } finally {
        setSwitchingEpisode(false)
        // 失败提示需要真正可见：成功后立即收起，失败时保留到定时器收起
        if (!switchFailed) setSwitchHint(null)
      }
    },
    [activeNovelId, switchingEpisode]
  )

  // 保证 WebViewController 仅在组件彻底卸载（用户退出沉浸全屏）时才 dispose
  useEffect(() => {
    return () => {
      readerAliveRef.current = false
      htmlGenerationRef.current += 1
      readyGenerationRef.current = 0
      disposeNovelWebViewController(controllerRef.current)
    }
  }, [])

  // 保证 handler 闭包访问的均为最新引用
  const activeNovelIdRef = useRef(activeNovelId)
  activeNovelIdRef.current = activeNovelId
  const currentPageRef = useRef(currentPage)
  currentPageRef.current = currentPage
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onNavigateSeriesRef = useRef(onNavigateSeries)
  onNavigateSeriesRef.current = onNavigateSeries
  const handlePageChangeRef = useRef(handlePageChange)
  handlePageChangeRef.current = handlePageChange
  const handleSwitchEpisodeRef = useRef(handleSwitchEpisode)
  handleSwitchEpisodeRef.current = handleSwitchEpisode

  // 仅在组件挂载时注册一次 scriptMessageHandlers，绝不重复注册也不随切章销毁
  const handlersRegisteredRef = useRef(false)
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || handlersRegisteredRef.current) return
    handlersRegisteredRef.current = true

    // 代际校验：仅接受当前有效文档发来的消息，丢弃切篇期间迟到的旧正文进度/跳页/翻页
    const isStaleDocument = (data: any): boolean => {
      const owner = data?.owner
      return typeof owner === "number" && owner !== documentGenerationRef.current
    }

    void ctrl.addScriptMessageHandler("onProgressChange", (data: any) => {
      if (!data || isStaleDocument(data)) return
      const page = typeof data.page === "number" ? data.page : 1
      const chunkId = typeof data.chunkId === "string" ? data.chunkId : undefined
      if (chunkId) {
        currentChunkIdRef.current = chunkId
      }
      if (page !== currentPageRef.current) {
        triggerHaptic("selection")
        setCurrentPage(page)
      }
      const id = activeNovelIdRef.current
      if (id && chunkId) {
        // 段内偏移与文本锚点：正文/排版变化后仍可安全找回阅读位置
        const list = chunksRef.current
        const index = list.findIndex((item) => item.id === chunkId)
        const chunk = index >= 0 ? list[index] : null
        const sourceText = chunk
          ? (chunk.type === "chapter" ? chunk.title ?? "" : chunk.text ?? "")
          : ""
        const anchor = anchorFromReaderMessage(
          {
            novelId: id,
            page,
            chunkId,
            offset: typeof data.offset === "number" ? data.offset : 0,
            quote: typeof data.quote === "string" ? data.quote : "",
            chunkIndex: index >= 0 ? index : undefined,
          },
          sourceText,
          contentVersionRef.current,
          id
        )
        if (anchor) {
          currentAnchorRef.current = anchor
          recordNovelProgress(id, page, chunkId, false, {
            contentVersion: anchor.contentVersion,
            offset: anchor.offset,
            quote: anchor.quote,
            chunkIndex: anchor.chunkIndex,
          })
        } else {
          recordNovelProgress(id, page, chunkId)
        }
      }
    }).catch(() => {})

    void ctrl.addScriptMessageHandler("toggleControls", (data: any) => {
      if (isStaleDocument(data)) return
      setControlsVisible((prev) => !prev)
    }).catch(() => {})

    void ctrl.addScriptMessageHandler("readerReady", (data: any) => {
      if (isStaleDocument(data)) return
      syncAmbient()
      replayLoadedImagesRef.current()
    }).catch(() => {})

    void ctrl.addScriptMessageHandler("openIllust", (data: any) => {
      if (isStaleDocument(data)) return
      const illustId =
        typeof data?.illustId === "number" ? data.illustId : parseInt(data?.illustId, 10)
      if (illustId && !isNaN(illustId)) {
        requestPixivRoute(`illust:${illustId}`)
      }
    }).catch(() => {})

    void ctrl.addScriptMessageHandler("jumpToPage", (data: any) => {
      if (isStaleDocument(data)) return
      const page = typeof data?.page === "number" ? data.page : parseInt(data?.page, 10)
      if (page && !isNaN(page)) {
        handlePageChangeRef.current(page)
      }
    }).catch(() => {})

    void ctrl.addScriptMessageHandler("onSeriesNav", (data: any) => {
      if (isStaleDocument(data)) return
      const action = data?.action
      const id = typeof data?.id === "number" ? data.id : parseInt(data?.id, 10)
      if (!id || isNaN(id)) return
      if (action === "series") {
        onCloseRef.current(currentChunkIdRef.current, currentPageRef.current, activeNovelIdRef.current)
        if (onNavigateSeriesRef.current) {
          onNavigateSeriesRef.current(id)
        } else {
          requestPixivRoute(`novelSeries:${id}`)
        }
      } else if (action === "prev" || action === "next") {
        void handleSwitchEpisodeRef.current(id, action)
      }
    }).catch(() => {})

    void ctrl.addScriptMessageHandler("openLink", (data: any) => {
      if (isStaleDocument(data)) return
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

  // 文档代际递增：与正文载入效应同依赖，切章时旧文档立即作废（清理时也会递增，
  // 保证「旧 DOM 迟到进度」不会写到刚切换的新作品上）
  useEffect(() => {
    documentGenerationRef.current += 1
    return () => {
      documentGenerationRef.current += 1
    }
  }, [activeNovelId, displayedChunks, activeTitle, settings.layoutDirection, contentVersion])

  const hasLoadedRef = useRef(false)
  const lastAppliedPaperBgKeyRef = useRef<string>("")

  // 仅在章节变更、文本分块变更、或横竖排方向切换时载入对应引擎的 HTML
  useEffect(() => {
    const generation = ++htmlGenerationRef.current
    readyGenerationRef.current = 0
    const ctrl = controllerRef.current
    if (!ctrl || chunks.length === 0) return

    // 优先使用内存中的当前锚点；否则回落到已保存进度（含旧记录的 page/chunkId）
    const savedProgress = getNovelProgress(activeNovelId)
    const preferredAnchor = currentAnchorRef.current && currentAnchorRef.current.novelId === activeNovelId
      ? currentAnchorRef.current
      : savedProgress
        ? anchorFromProgress(savedProgress)
        : null
    const restoreAnchor = readerJumpPayload(preferredAnchor, displayedChunks, contentVersion)

    // 第 1 页分隔线只属于展示，不加入供翻译和导出复用的正文分块。
    const showFirstDivider = chunks.some((chunk) => chunk.type === "newpage") &&
      (settings.pageDisplayMode === "continuous" || currentPage === 1)
    const renderChunks: NovelChunkItem[] = showFirstDivider
      ? [{ type: "newpage", id: "page-1", page: 1 }, ...displayedChunks]
      : displayedChunks
    const html = buildImmersiveHtml({
      chunks: renderChunks,
      settings,
      initialChunkId: restoreAnchor.chunkId ?? currentChunkIdRef.current,
      initialPage: restoreAnchor.page ?? currentPage,
      initialAnchor: {
        chunkId: restoreAnchor.chunkId,
        page: restoreAnchor.page,
        offset: restoreAnchor.offset,
        quote: restoreAnchor.quote,
      },
      title: activeTitle,
      seriesNav: nav,
      imageCache: imageCacheRef.current,
      ambientActive,
      ambientBgCss,
      ownerGeneration: documentGenerationRef.current,
      allowContentWidth,
    })
    lastAppliedPaperBgKeyRef.current = resolvePaperBgKey(settings)

    const startLoad = () => {
      void (async () => {
        if (!readerAliveRef.current || generation !== htmlGenerationRef.current) return
        const loaded = await ctrl.loadHTML(html)
        // loadHTML 被替代/取消时返回 false；旧代次和卸载后的完成不能开闸。
        if (!loaded || !readerAliveRef.current || generation !== htmlGenerationRef.current) return
        readyGenerationRef.current = generation
        syncAmbient()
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
  }, [activeNovelId, displayedChunks, activeTitle, settings.layoutDirection, contentVersion])

  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || !readyGenerationRef.current || readyGenerationRef.current !== htmlGenerationRef.current) return
    void ctrl.evaluateJavaScript(buildNovelTranslationPatchScript(translation, currentChunkIdRef.current)).catch(() => {})
  }, [translation])

  // 当环境光色板异步就绪、换章或设置变更时，动态平滑热更新 WebKit 内部画布（0 重载、0 滚动跳变）
  useEffect(() => {
    syncAmbient()
  }, [ambientPalette, ambientAlgorithm, isDark, ambientActive])

  // 当系列导航数据异步就绪时，动态更新 HTML 中的系列翻页器状态
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || !seriesID || nav.loading) return
    const navPayload = {
      seriesID: nav.seriesID,
      seriesTitle: nav.seriesTitle,
      episodeNumber: nav.episodeNumber,
      hasPrev: nav.hasPrev,
      prevID: nav.prevID,
      hasNext: nav.hasNext,
      nextID: nav.nextID,
    }
    const script = `if (window.updateSeriesNav) { window.updateSeriesNav(${JSON.stringify(navPayload)}); }`
    void ctrl.evaluateJavaScript(script).catch(() => {})
  }, [nav])

  // 版式变更即时生效（字体、字号、字重、行高、段落、纸面主题与自定义背景图热更新）
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl) return

    const nextBgKey = resolvePaperBgKey(settings)
    const needBgDataUrl = nextBgKey !== lastAppliedPaperBgKeyRef.current
    const payload = buildTypographyPayload(settings, {
      includeCustomBgDataUrl: needBgDataUrl,
      allowContentWidth,
    })
    if (needBgDataUrl) {
      lastAppliedPaperBgKeyRef.current = nextBgKey
    }

    const script = `if (window.applyTypography) { window.applyTypography(${JSON.stringify(payload)}); }`

    void ctrl.evaluateJavaScript(script).catch(() => {})
    syncAmbient()
  }, [settings, allowContentWidth, syncAmbient])

  // 异步加载正文插图
  useEffect(() => {
    let active = true

    for (const chunk of chunks) {
      if (chunk.type !== "uploadedimage" && chunk.type !== "pixivimage") continue

      // 离线书库优先：已落盘的插图直接读本地字节，断网重启后仍显示
      const offlinePath = offlineImagePaths[chunk.id]
      if (offlinePath) {
        const offlineDataUrl = getLocalImageDataUrl(offlinePath)
        if (offlineDataUrl) {
          imageCacheRef.current = { ...imageCacheRef.current, [chunk.id]: { dataUrl: offlineDataUrl } }
          setImageCache((prev) => ({ ...prev, [chunk.id]: { dataUrl: offlineDataUrl } }))
          const ctrl = controllerRef.current
          if (ctrl) {
            const script = `if (window.updateNovelImage) { window.updateNovelImage(${JSON.stringify(chunk.id)}, ${JSON.stringify(offlineDataUrl)}); }`
            void ctrl.evaluateJavaScript(script).catch(() => {})
          }
          continue
        }
      }

      if (chunk.type === "uploadedimage") {
        const url = resolveUploadedImageUrl(chunk, activeImages)
        if (!url || imageCacheRef.current[chunk.id]?.dataUrl) continue

        void (async () => {
          try {
            const path = await loadImage(url, -1000)
            if (!active || !path) return
            const dataUrl = getLocalImageDataUrl(path)
            if (!dataUrl) return
            // 已保存离线的篇章：把这次真实拿到的字节补齐到离线书库
            if (activeNovelId) completePendingOfflineImage(activeNovelId, chunk.id, path)
            imageCacheRef.current = { ...imageCacheRef.current, [chunk.id]: { dataUrl } }
            setImageCache((prev) => ({ ...prev, [chunk.id]: { dataUrl } }))
            const ctrl = controllerRef.current
            if (ctrl) {
              const script = `if (window.updateNovelImage) { window.updateNovelImage(${JSON.stringify(chunk.id)}, ${JSON.stringify(dataUrl)}); }`
              void ctrl.evaluateJavaScript(script).catch(() => {})
            }
          } catch {}
        })()
      } else if (chunk.type === "pixivimage" && chunk.illustId) {
        const illustId = chunk.illustId
        if (imageCacheRef.current[chunk.id]?.dataUrl) continue

        void (async () => {
          try {
            const illust = await session.call((token) => illustrationDetail(illustId, token))
            if (!active || !illust) return
            const pageIdx = Math.max(0, (chunk.page || 1) - 1)
            const url = imageUrlOf(illust, pageIdx, "large")
            if (!url) return
            const path = await loadImage(url, -1000)
            if (!active || !path) return
            const dataUrl = getLocalImageDataUrl(path)
            if (!dataUrl) return
            const illustTitle = illust.title || `Pixiv 插画 #${illustId}`
            const author = illust.user?.name || ""
            if (activeNovelId) completePendingOfflineImage(activeNovelId, chunk.id, path)
            const entry = {
              dataUrl,
              title: illustTitle,
              author,
              illustId,
            }
            imageCacheRef.current = { ...imageCacheRef.current, [chunk.id]: entry }
            setImageCache((prev) => ({
              ...prev,
              [chunk.id]: entry,
            }))
            const ctrl = controllerRef.current
            if (ctrl) {
              const script = `if (window.updateNovelImage) { window.updateNovelImage(${JSON.stringify(chunk.id)}, ${JSON.stringify(dataUrl)}, ${JSON.stringify(illustTitle)}, ${JSON.stringify(author)}, ${illustId}); }`
              void ctrl.evaluateJavaScript(script).catch(() => {})
            }
          } catch {}
        })()
      }
    }

    return () => {
      active = false
    }
  }, [chunks, activeImages])

  const metrics = useLayoutMetrics()
  const topInset = Device.isiPad ? 24 : (metrics.isLandscape ? 16 : 60)
  const bottomInset = metrics.isLandscape ? 18 : (Device.screen.height > 800 ? 32 : 16)
  const horizontalInset = metrics.isLandscape ? 32 : 20

  // 书签页码归属：内部换章后用该作品自己的书签，绝不把新作品页码显示成原作品书签
  const displayedMarkerPage = activeNovelId === novelId ? (markerPage ?? null) : activeMarkerPage

  return (
    <NavigationStack tint={appCustomTint()}>
      <ZStack
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
        background={(paperBackdropHex ?? "systemBackground") as Color}
        preferredColorScheme={paperColorScheme ?? (isDark ? "dark" : "light")}
        environments={{ colorScheme: paperColorScheme ?? (isDark ? "dark" : "light") }}
        navigationBarVisibility="hidden"
        statusBarHidden={!controlsVisible}
        toolbarVisibility={{
          visibility: controlsVisible ? "visible" : "hidden",
          bars: ["statusBar"],
        }}
        ignoresSafeArea={true}
      >
      {/* 0. 沉浸式环境光大画布（与小说正文页同款，整屏铺满；纸面主题时由纸面底色替代） */}
      {paperDisablesAmbient ? (
        <Rectangle fill={(paperBackdropHex ?? "systemBackground") as Color} ignoresSafeArea={true} />
      ) : isVirtualNode(ambientBackground) ? (
        ambientBackground
      ) : (
        <Rectangle fill={ambientBackground ?? "clear"} ignoresSafeArea={true} />
      )}

      {/* 1. 核心 WebView 纯净渲染引擎（横竖双引擎无缝调度） */}
      <WebView controller={controller} frame={{ maxWidth: "infinity", maxHeight: "infinity" }} />

      {/* 2. 顶部自绘悬浮操作栏（完全替代系统 NavigationBar，彻底消除高度推挤震荡） */}
      <VStack
        frame={{ maxWidth: "infinity", maxHeight: "infinity", alignment: "top" }}
        padding={{ top: topInset, horizontal: horizontalInset }}
        opacity={controlsVisible ? 1 : 0}
        animation={{ animation: Animation.smooth({ duration: 0.25 }), value: controlsVisible }}
        allowsHitTesting={controlsVisible}
        accessibilityHidden={!controlsVisible}
      >
        <HStack alignment="center" spacing={8} frame={{ maxWidth: "infinity" }}>
          {/* 左上角：关闭按钮 */}
          <Button buttonStyle="plain" accessibilityLabel="关闭沉浸阅读" action={handleClose}>
            <ZStack
              alignment="center"
              frame={{ width: 44, height: 44 }}
              glassEffect={appInteractiveGlass("circle")}
              contentShape="circle"
              shadow={shadowFloat}
            >
              <Image
                systemName="xmark"
                font="body"
                fontWeight="medium"
                foregroundStyle="label"
              />
            </ZStack>
          </Button>

          <Spacer />

          {translationSession && translation ? (
            <Menu accessibilityLabel="小说翻译" label={
              <ZStack alignment="center" frame={{ width: 44, height: 44 }}
                glassEffect={appInteractiveGlass("circle")} contentShape="circle"
                shadow={shadowFloat}>
                <Image systemName="character.book.closed" font="body" fontWeight="medium" foregroundStyle="label" />
              </ZStack>
            }>
              <Button title={`小说翻译 ${translation.done}/${translation.total}`} disabled action={() => {}} />
              <Button title={translation.mode === "translated" ? "显示原文" : "显示译文"}
                action={() => translationSession.setMode(translation.mode === "translated" ? "original" : "translated")} />
              {translation.running ? (
                <Button title="暂停翻译" action={() => translationSession.pause()} />
              ) : translation.done < translation.total ? (
                <Button title={translation.done ? "继续翻译" : "翻译小说"} action={() => {
                  translationSession.setMode("translated")
                  void translationSession.start()
                }} />
              ) : translation.summaryStatus === "error" || translation.glossaryStatus === "error" ? (
                <Button title="重试译名、摘要与术语" action={() => void translationSession.start([])} />
              ) : null}
              {translation.failed > 0 ? (
                <Button title={`重试失败段落（${translation.failed}）`} action={() => void translationSession.start(
                  Object.values(translation.blocks).filter((b) => b.status === "error").map((b) => b.id),
                  true
                )} />
              ) : null}
              {translation.message ? <Button title={translation.message} disabled action={() => {}} /> : null}
            </Menu>
          ) : null}

          {/* 右上角：版式设置按钮 */}
          <Button
            buttonStyle="plain"
            accessibilityLabel="版式设置"
            action={() => {
              triggerHaptic("light")
              setShowTypography(true)
            }}
          >
            <ZStack
              alignment="center"
              frame={{ width: 44, height: 44 }}
              glassEffect={appInteractiveGlass("circle")}
              contentShape="circle"
              shadow={shadowFloat}
            >
              <Image
                systemName="a.square"
                font="body"
                fontWeight="medium"
                foregroundStyle="label"
              />
            </ZStack>
          </Button>
        </HStack>
      </VStack>


      {/* 2b. 离线阅读标注（断网由离线书库载入的篇章，明确不宣称在线） */}
      {offlineEpisodeNotice ? (
        <VStack
          frame={{ maxWidth: "infinity", maxHeight: "infinity", alignment: "top" }}
          padding={{ top: topInset + 52, horizontal: horizontalInset }}
          allowsHitTesting={false}
        >
          <HStack
            spacing={8}
            padding={{ horizontal: 14, vertical: 8 }}
            glassEffect={appGlass("capsule")}
            contentShape="capsule"
            alignment="center"
          >
            <Image systemName="arrow.down.circle" font="caption" foregroundStyle="secondaryLabel" />
            <Text font="caption" foregroundStyle="secondaryLabel">
              {offlineEpisodeNotice}
            </Text>
          </HStack>
          <VStack frame={{ height: 4 }} />
        </VStack>
      ) : null}

      {/* 与上游一致的底部双球：书签与本篇目录。 */}
      <VStack frame={{ maxWidth: "infinity", maxHeight: "infinity", alignment: "bottom" }}
        allowsHitTesting={controlsVisible} accessibilityHidden={!controlsVisible}>
        <HStack alignment="center" frame={{ maxWidth: "infinity" }}
          padding={{ horizontal: horizontalInset, bottom: bottomInset }}
          opacity={controlsVisible ? 1 : 0}
          animation={{ animation: Animation.smooth({ duration: 0.25 }), value: controlsVisible }}
          allowsHitTesting={controlsVisible}>
          {onToggleMarker || onToggleMarkerAtPage || activeNovelId !== novelId ? (
            <Button buttonStyle="plain" disabled={markerBusy}
              accessibilityLabel={displayedMarkerPage === currentPage ? "移除本页书签" : "标记本页"}
              action={() => void handleToggleActiveMarker()}>
              <ZStack alignment="center" frame={{ width: 46, height: 46 }}
                glassEffect={appInteractiveGlass("circle")} contentShape="circle" shadow={shadowFloat}>
                <Image
                  systemName={displayedMarkerPage === currentPage ? "book.pages.fill" : "book.pages"}
                  font="headline" fontWeight="semibold"
                  foregroundStyle={displayedMarkerPage === currentPage ? "tintColor" : "label"}
                />
              </ZStack>
            </Button>
          ) : null}

          <Spacer />

          {chunks.length > 0 ? (
            <Button buttonStyle="plain" accessibilityLabel="目录与正文检索" action={() => {
              triggerHaptic("light")
              setShowOutlineSearch(true)
            }}>
              <ZStack alignment="center" frame={{ width: 46, height: 46 }}
                glassEffect={appInteractiveGlass("circle")} contentShape="circle" shadow={shadowFloat}>
                <Image systemName="list.bullet" font="headline" fontWeight="semibold" foregroundStyle="label" />
              </ZStack>
            </Button>
          ) : null}
        </HStack>
      </VStack>

      {/* 4. 章节切换中精致毛玻璃胶囊提示 */}
      {switchingEpisode || switchHint ? (
        <VStack
          frame={{ maxWidth: "infinity", maxHeight: "infinity", alignment: "center" }}
        >
          <HStack
            spacing={10}
            padding={{ horizontal: 20, vertical: 14 }}
            glassEffect={appGlass("capsule")}
            contentShape="capsule"
            alignment="center"
            shadow={shadowFloat}
          >
            {switchingEpisode ? (
              <ProgressView progressViewStyle="circular" controlSize="small" />
            ) : null}
            <Text font="subheadline" fontWeight="medium" foregroundStyle="label">
              {switchHint ?? "正在载入新章节..."}
            </Text>
          </HStack>
        </VStack>
      ) : null}

      {/* 5. 版式设置模态 sheet */}
      <VStack
        frame={{ width: 0, height: 0 }}
        sheet={{
          isPresented: showTypography,
          onChanged: setShowTypography,
          content: (
            <NovelTypographySheet
              onClose={() => setShowTypography(false)}
              allowContentWidth={allowContentWidth}
            />
          ),
        }}
      />

      {/* 6. 目录与正文检索（只限本篇；系列目录由系列页负责，不混入本篇） */}
      <VStack
        frame={{ width: 0, height: 0 }}
        sheet={{
          isPresented: showOutlineSearch,
          onChanged: setShowOutlineSearch,
          content: (
            <NovelOutlineSearchSheet
              title={activeTitle}
              chunks={chunks}
              translation={translation}
              currentChunkId={currentChunkIdRef.current}
              currentPage={currentPage}
              markerPage={displayedMarkerPage}
              onPageJump={handlePageChange}
              onJump={handleOutlineSearchJump}
              onReturn={handleReturnToPrevious}
              canReturn={canReturnToPrevious}
              onClose={() => setShowOutlineSearch(false)}
            />
          ),
        }}
      />
      {/* 7. 多任务隐私保护遮罩 */}
      <PrivacyShield />

      {/* 7. 灵动岛区域品牌玻璃胶囊（小说沉浸阅读时始终常驻） */}
      <DynamicIslandBrandCapsule />
    </ZStack>
  </NavigationStack>
)
}
