import {
  Button,
  Device,
  Divider,
  DragGesture,
  FlowLayout,
  Group,
  HStack,
  Image,
  LongPressGesture,
  Menu,
  Rectangle,
  ScrollView,
  ScrollViewReader,
  Spacer,
  Text,
  useCallback,
  useEffect,
  useMemo,
  useObservable,
  useRef,
  useState,
  VStack,
  ZStack,
  VirtualNode,
  type ScrollViewProxy,
} from "scripting"
import { appGlass, appInteractiveGlass, appThemeColor } from "./components/glass"
import { shadowFloat } from "./components/shadow"
import {
  addNovelBookmark,
  addNovelMarker,
  deleteNovelMarker,
  followDetail,
  followUser,
  novelBookmarkDetail,
  novelBookmarkTags,
  novelDetail,
  novelViewerData,
  illustrationDetail,
  removeNovelBookmark,
  unfollowUser,
} from "../api/pixiv"
import { session } from "../api/session"
import { triggerHaptic } from "../platform/haptics"
import { exportNovelToEpub, exportNovelToText } from "../downloader"
import {
  useAsyncGuard,
  useLatest,
  useNovelBookmark,
  useNovelMarker,
  useLayoutMetrics,
  useOpenBookmarkDetailListener,
  useOpenRelatedUsersListener,
  waitForNovelLoadingFeedback,
} from "./Hooks"
import { useNovelExperimentalAmbientPalette } from "./ambient"
import { useFloatingCapsuleHeight } from "./bottomAccessory"
import { imageUrlOf, loadImage } from "../image/imageLoader"
import {
  recordNovelHistory,
  updateNovelHistoryBookmark,
} from "../store/history"
import {
  flushNovelProgress,
  getNovelProgress,
  recordNovelProgress,
} from "../store/novelProgress"
import { getSeriesByWorkID, recordWorkSeriesAssociation } from "../store/seriesCache"
import {
  getEffectiveFollowState,
  getUserFollowRestrict,
  isUserFollowed,
  notifyUserFollowChanged,
  onUserFollowChanged,
  recordUserFollowed,
  type FollowRestrict,
} from "../store/userFollow"
import {
  getCachedNovelBookmark,
  getCachedNovelMarker,
  recordNovelMarker,
} from "../store/bookmarkSync"
import { cacheNovel, getCachedNovel } from "../store/novelCache"
import type { PixivIllustration, PixivNovel, PixivNovelDetail, TextEmbeddedImage } from "../types"
import {
  loadSettings,
  onSettingsChanged,
} from "../store/settings"
import {
  getNovelContentBlockReason,
} from "../store/contentFilter"
import {
  AvatarImage,
  BookmarkDetailSheet,
  CachedImage,
  ErrorView,
  ExpandableIntroduction,
  LoadingView,
  RelatedUsersSheet,
  TagChip,
  formatDate,
  formatNumber,
  formatWordCount,
} from "./components"
import { SeriesEpisodePager } from "./SeriesEpisodePager"
import { NovelReaderView, parseNovelToChunks } from "./NovelReader"
import { NovelOutlineSearchSheet, type NovelJumpTarget } from "./NovelOutlineSearchSheet"
import { anchorFromReaderMessage, readerJumpPayload } from "./novelReaderRuntime"
import {
  anchorFromProgress,
  anchorRestoreNotice,
  computeNovelContentVersion,
  createNovelAnchor,
  resolveNovelAnchor,
  type NovelReadingAnchor,
} from "../store/novelAnchor"
import {
  addEpisodeToOfflineSeries,
  buildOfflineViews,
  enforceOfflineLibraryCapacity,
  hasOfflineEpisode,
  markOfflineEpisodeAccessed,
  offlineBadgeText,
  offlineLibraryUsage,
  readOfflineEpisode,
  removeOfflineEpisode,
  saveOfflineEpisode,
  synthesizeOfflineNovelDetail,
  type OfflineImageRecord,
} from "../store/novelOfflineLibrary"
import {
  offlineImageSummaryText,
  persistOfflineImages,
  type OfflineImageTask,
} from "../store/novelOfflineImages"
import { buildOfflineImageTasks } from "./novelOfflineCapture"
import { jumpFeedbackText, type ReaderEngineKind } from "../store/novelSearch"
import { useNovelTranslation } from "./useNovelTranslation"
import { NovelInfoSheet } from "./NovelInfoSheet"
import { NovelTranslationStatus } from "./NovelTranslationStatus"
import { NovelImmersiveReaderView } from "./NovelImmersiveReader"
import {
  PAGE_TOOLBAR_BACKGROUND,
  PAGE_TOOLBAR_BACKGROUND_VISIBILITY,
} from "./components/pageChrome"
import { CommentsSheet } from "./comments"
import { NovelAISheet, type NovelAIMode } from "./aiSheet"
import { NovelTypographySheet } from "./NovelTypographySheet"
import {
  NOVEL_TRANSLATION_TARGETS,
  loadNovelReaderSettings,
  onNovelReaderSettingsChanged,
  type NovelReaderSettings,
} from "../store/novelReaderSettings"
import {
  buildBilingualNovelSource,
  buildNovelPlainTextDocument,
  buildTranslatedNovelSource,
  bilingualExportIssue,
  novelTranslationExportIssue,
} from "../store/novelExport"
import { cleanHtmlCaption } from "../api/aiService"
import { requestPixivRoute } from "../store/routeNavigation"
import { AppNavigationLink, useDualRoute } from "./DualRouteContext"
import { getActiveZoomNamespace } from "./NavigationZoomContext"

const BLOCKED_BY_BLOCKLIST_MESSAGE = "该小说已被屏蔽（标签或作者在黑名单中）"
const BLOCKED_BY_RESTRICTION_MESSAGE = "该小说被内容显示设置过滤，暂时无法显示"

function isNovelChunkId(id: string): boolean {
  return (
    id.startsWith("chunk-") ||
    id.startsWith("chapter-") ||
    id.startsWith("ch-") ||
    id.startsWith("page-") ||
    id.startsWith("jump-") ||
    id.startsWith("up-") ||
    id.startsWith("px-")
  )
}

function historyNovelFromDetail(detail: PixivNovelDetail): PixivNovel {
  return { ...detail, is_muted: false, visible: true }
}

function isVirtualNode(v: unknown): v is VirtualNode {
  return !!v && typeof v === "object" && ("render" in v || "isInternal" in v || "props" in v)
}

export function NovelDetailView(props: { novelID: number }) {
  const { novelID } = props
  const cachedNovel = useMemo(() => getCachedNovel(novelID), [novelID])
  const [novel, setNovel] = useState<PixivNovelDetail | null>(null)
  const [text, setText] = useState("")
  // 在任何 render 期读取之前初始化，避免 TDZ 白屏；hook 顺序保持稳定。
  const offlineSeriesRef = useRef<{ id: number; title: string | null; episodeNumber: number | null } | null>(null)
  const [textEmbeddedImages, setTextEmbeddedImages] = useState<Record<string, TextEmbeddedImage> | undefined>(undefined)
  const [textError, setTextError] = useState<string | null>(null)
  const [readerReady, setReaderReady] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [bookmarked, setBookmarked] = useNovelBookmark(
    novelID,
    cachedNovel?.is_bookmarked ?? false
  )
  const [bookmarkLoading, setBookmarkLoading] = useState(false)
  const [bookmarkLongPressLocked, setBookmarkLongPressLocked] = useState(false)
  const [showBookmarkDetail, setShowBookmarkDetail] = useState(false)
  useOpenBookmarkDetailListener("novel", novelID, () => {
    setShowBookmarkDetail(true)
  })
  const [followed, setFollowed] = useState(() => {
    if (cachedNovel?.user?.id) {
      return getEffectiveFollowState(
        cachedNovel.user.id,
        cachedNovel.user.is_followed ?? false
      ).followed
    }
    return false
  })
  const [followRestrict, setFollowRestrict] = useState<FollowRestrict | null>(() => {
    if (cachedNovel?.user?.id) {
      return getEffectiveFollowState(
        cachedNovel.user.id,
        cachedNovel.user.is_followed ?? false
      ).restrict
    }
    return null
  })
  const [followLoading, setFollowLoading] = useState(false)
  const [showRelatedUsers, setShowRelatedUsers] = useState(false)
  useOpenRelatedUsersListener(novel?.user?.id ?? cachedNovel?.user?.id, () => {
    setShowRelatedUsers(true)
  })
  const [showComments, setShowComments] = useState(false)
  const [showAISheet, setShowAISheet] = useState(false)
  const [showTypographySheet, setShowTypographySheet] = useState(false)
  const [showImmersiveReader, setShowImmersiveReader] = useState(false)
  // 默认先进入包含标题、简介、翻译卡片与阅读入口的概览页，点击「开始阅读/继续阅读」后再挂载正文引擎，
  // 既对齐 Android 版阅读入口流程，又避免打开详情瞬间立即挂载重型正文视图。
  const [readingBody, setReadingBody] = useState(false)
  const [readerSettings, setReaderSettings] = useState<NovelReaderSettings>(() => loadNovelReaderSettings())
  const [aiMode, setAIMode] = useState<NovelAIMode>("caption")
  const [markerPage, setMarkerPage] = useNovelMarker(novelID, null)
  const initialProgress = useMemo(() => getNovelProgress(novelID), [novelID])
  const scrollPos = useObservable<string | null>(initialProgress?.chunkId ?? null)
  const [currentPage, setCurrentPage] = useState<number>(
    () => initialProgress?.page ?? getCachedNovelMarker(novelID) ?? 1
  )
  const [totalPages, setTotalPages] = useState(1)
  const [markerBusy, setMarkerBusy] = useState(false)
  const [quickActionEnabled, setQuickActionEnabled] = useState(
    () => loadSettings().quickActionButtonEnabled
  )
  const [quickActionType, setQuickActionType] = useState(
    () => loadSettings().quickActionButtonAction
  )
  const [quickActionPos, setQuickActionPos] = useState(
    () => loadSettings().quickActionButtonPosition
  )
  const [immersiveReaderEnabled, setImmersiveReaderEnabled] = useState(
    () => loadSettings().novelImmersiveReaderEnabled
  )
  const [pageLayout, setPageLayout] = useState(() => loadSettings().pageLayout)
  const isAppleMusic = pageLayout === "appleMusic"


  // 分栏外壳的右栏：小说标题交给导航栏（左栏 / iPhone 保持空标题，维持原样）
  const layout = useLayoutMetrics()
  const { isDetailPane, isSplitViewActive } = useDualRoute()
  const isFullScreenPad =
    Device.isiPad &&
    !isSplitViewActive &&
    layout.width >= Device.screen.width - 20

  // 底部自绘覆盖层（苹果音乐浮动胶囊）的**实测**高度；未出现为 0。
  // 避让值跟随胶囊内容自适应，不写死常量。
  const capsuleHeight = useFloatingCapsuleHeight()
  const bottomOverlayInset = isAppleMusic ? capsuleHeight : 0

  const guard = useAsyncGuard()
  const novelRef = useLatest(novel)
  const errorRef = useLatest(error)
  const readerSettingsRef = useLatest(readerSettings)
  const currentPageRef = useLatest(currentPage)
  const recordedIDRef = useRef<number | null>(null)

  useEffect(() => {
    setReadingBody(false)
  }, [novelID])

  useEffect(() => {
    const cached = getCachedNovel(novelID)
    if (cached && recordedIDRef.current !== cached.id) {
      recordedIDRef.current = cached.id
      const n: PixivNovel =
        "is_muted" in cached
          ? (cached as PixivNovel)
          : historyNovelFromDetail(cached as PixivNovelDetail)
      recordNovelHistory(n)
    }
  }, [novelID])
  const proxyRef = useRef<ScrollViewProxy | null>(null)
  const initialScrollChunkIdRef = useRef<string | null>(initialProgress?.chunkId ?? null)
  const lastRecordedChunkRef = useRef<string | null>(initialProgress?.chunkId ?? null)
  const chunkPageMapRef = useRef<Record<string, number>>({})
  const isRestoringScrollRef = useRef<boolean>(
    Boolean(
      initialProgress?.chunkId &&
        initialProgress.chunkId !== "novel-top-anchor" &&
        initialProgress.chunkId !== "novel-header-content"
    )
  )
  const hasRestoredScrollRef = useRef(false)
  const isUnmountingRef = useRef(false)
  const isDisappearedRef = useRef(false)
  const lastDeviceLandscapeRef = useRef(Device.isLandscape)
  const lastScreenWidthRef = useRef(Device.screen.width)
  const lastLayoutWidthRef = useRef(layout.width)
  const isLayoutResizingRef = useRef(false)
  const isUserDraggingRef = useRef(false)
  const resizeDebounceTimerRef = useRef<any>(null)

  // 1. Render 阶段同步探测物理转屏与栏宽剧烈突变（不等异步 useEffect，消灭毫秒级真空期）
  const currentLandscape = Device.isLandscape
  const currentScreenWidth = Device.screen.width
  const currentLayoutWidth = layout.width

  const hasOrientationChanged = currentLandscape !== lastDeviceLandscapeRef.current
  const hasScreenWidthChanged = Math.abs(currentScreenWidth - lastScreenWidthRef.current) > 20
  const hasLayoutWidthChanged = Math.abs(currentLayoutWidth - lastLayoutWidthRef.current) > 25

  if (hasOrientationChanged || hasScreenWidthChanged || hasLayoutWidthChanged) {
    isLayoutResizingRef.current = true
    isRestoringScrollRef.current = true
  }

  const rawSeries = novel?.series ?? (novel as any)?.novel_series
  const rawSeriesObj = Array.isArray(rawSeries) ? rawSeries[0] : rawSeries
  const associatedRef = getSeriesByWorkID(novelID, "novel")
  // 离线回退时详情接口不可用，系列归属来自离线记录（由 applyOfflineFallback 写入）
  const offlineSeries = offlineSeriesRef.current
  const resolvedSeriesID = rawSeriesObj?.id ?? associatedRef?.seriesID ?? offlineSeries?.id ?? null
  const resolvedSeriesTitle =
    rawSeriesObj?.title ?? associatedRef?.seriesTitle ?? offlineSeries?.title ?? null
  const resolvedEpisodeNumber =
    novel?.episode_number ?? associatedRef?.episodeNumber ?? offlineSeries?.episodeNumber ?? null
  const cleanedCaption = cleanHtmlCaption(novel?.caption)
  const { session: translationSession, snapshot: translation } = useNovelTranslation(
    novelID, novel?.title ?? "", cleanedCaption, text, resolvedSeriesID
  )

  const coverUrl =
    novel?.image_urls?.large ||
    novel?.image_urls?.medium ||
    (novel?.series as any)?.cover_image_urls?.medium ||
    null
  const {
    ambientBackground,
    ambientPalette,
    ambientAlgorithm,
    ambientEnabled,
  } = useNovelExperimentalAmbientPalette(coverUrl)

  const performScrollRestoration = useCallback(
    (targetChunk?: string, forceDirect = false) => {
      if (!forceDirect && readerSettingsRef.current.layoutDirection === "vertical") {
        isRestoringScrollRef.current = false
        hasRestoredScrollRef.current = true
        scrollPos.setValue("novel-top-anchor")
        try {
          proxyRef.current?.scrollTo("novel-top-anchor", "top")
        } catch {}
        return
      }

      const saved = getNovelProgress(novelID)
      const target =
        targetChunk ??
        saved?.chunkId ??
        (saved?.page && saved.page > 1 ? `page-${saved.page}` : undefined)

      if (
        !target ||
        target === "novel-top-anchor" ||
        target === "novel-header-content"
      ) {
        isRestoringScrollRef.current = false
        hasRestoredScrollRef.current = true
        return
      }

      initialScrollChunkIdRef.current = target
      lastRecordedChunkRef.current = target
      isRestoringScrollRef.current = true
      scrollPos.setValue(target)

      const attempts = [30, 80, 160, 300, 550, 900, 1400]
      attempts.forEach((delay) => {
        setTimeout(() => {
          if (isDisappearedRef.current || isUnmountingRef.current) return
          try {
            scrollPos.setValue(target)
            proxyRef.current?.scrollTo(target, "top")
          } catch {}
        }, delay)
      })

      setTimeout(() => {
        isRestoringScrollRef.current = false
        hasRestoredScrollRef.current = true
      }, 1600)
    },
    [novelID, scrollPos]
  )

  // 监听屏幕旋转与栏宽剧烈变化（尤其是平行视界）：加锁防误报 + 稳定后自动重锚定恢复
  useEffect(() => {
    const orientationChanged = Device.isLandscape !== lastDeviceLandscapeRef.current
    const screenWidthChanged = Math.abs(Device.screen.width - lastScreenWidthRef.current) > 20
    const layoutWidthChanged = Math.abs(layout.width - lastLayoutWidthRef.current) > 25

    lastDeviceLandscapeRef.current = Device.isLandscape
    lastScreenWidthRef.current = Device.screen.width
    lastLayoutWidthRef.current = layout.width

    if (!orientationChanged && !screenWidthChanged && !layoutWidthChanged) {
      return
    }

    isLayoutResizingRef.current = true
    isRestoringScrollRef.current = true

    if (resizeDebounceTimerRef.current) {
      clearTimeout(resizeDebounceTimerRef.current)
    }

    resizeDebounceTimerRef.current = setTimeout(() => {
      if (isDisappearedRef.current || isUnmountingRef.current) return

      // 横排模式下：主动将 ScrollView 精准重新锚定回当前阅读的分块
      if (readerSettingsRef.current.layoutDirection === "horizontal") {
        const saved = getNovelProgress(novelID)
        const target =
          lastRecordedChunkRef.current ??
          saved?.chunkId ??
          (saved?.page && saved.page > 1 ? `page-${saved.page}` : undefined)

        if (
          target &&
          target !== "novel-top-anchor" &&
          target !== "novel-header-content"
        ) {
          performScrollRestoration(target, true)
        } else {
          isRestoringScrollRef.current = false
        }
      }

      // 稍后解开布局重排保护锁
      setTimeout(() => {
        isLayoutResizingRef.current = false
      }, 350)
    }, 200)

    return () => {
      if (resizeDebounceTimerRef.current) {
        clearTimeout(resizeDebounceTimerRef.current)
      }
    }
  }, [layout.width, novelID, performScrollRestoration])

  useEffect(() => {
    return onNovelReaderSettingsChanged((updated) => {
      const prevDirection = readerSettingsRef.current.layoutDirection
      const newDirection = updated.layoutDirection
      const prevPageDisplayMode = readerSettingsRef.current.pageDisplayMode
      readerSettingsRef.current = updated
      setReaderSettings(updated)

      if (prevDirection !== newDirection) {
        flushNovelProgress()
        const saved = getNovelProgress(novelID)
        const targetPage = saved?.page ?? 1
        const targetChunk = saved?.chunkId ?? (targetPage > 1 ? `page-${targetPage}` : undefined)

        if (targetPage !== currentPageRef.current) {
          setCurrentPage(targetPage)
        }

        if (newDirection === "horizontal") {
          // 切换回横排模式：必须立即重置恢复锁，并精确执行目标分块定位
          if (
            targetChunk &&
            targetChunk !== "novel-top-anchor" &&
            targetChunk !== "novel-header-content"
          ) {
            performScrollRestoration(targetChunk, true)
          }
        } else if (newDirection === "vertical") {
          // 切换到竖排模式：重置外层整体 ScrollView 至顶部小说区域，绝不跌落到相关推荐区
          isRestoringScrollRef.current = false
          hasRestoredScrollRef.current = true
          scrollPos.setValue("novel-top-anchor")
          try {
            proxyRef.current?.scrollTo("novel-top-anchor", "top")
          } catch {}
          const delays = [20, 60, 120, 250, 450]
          delays.forEach((d) => {
            setTimeout(() => {
              if (isDisappearedRef.current || isUnmountingRef.current) return
              try {
                scrollPos.setValue("novel-top-anchor")
                proxyRef.current?.scrollTo("novel-top-anchor", "top")
              } catch {}
            }, d)
          })
        }
      } else if (prevPageDisplayMode !== updated.pageDisplayMode && newDirection === "horizontal") {
        flushNovelProgress()
        const saved = getNovelProgress(novelID)
        const target = saved?.chunkId ?? (saved?.page && saved.page > 1 ? `page-${saved.page}` : undefined)
        if (target && target !== "novel-top-anchor" && target !== "novel-header-content") {
          setTimeout(() => performScrollRestoration(target, true), 30)
        }
      }
    })
  }, [novelID, performScrollRestoration])

  /**
   * 网络失败时的离线回退：只读本地磁盘，并把来源明确标注为「离线」。
   *
   * 关键点：详情接口断网时不可用，若不合成作品元数据，详情页会落到「小说不存在」
   * 错误页，磁盘上的正文再完整也读不到 —— 因此这里用地缓存 + 离线记录合成最小元数据。
   */
  function applyOfflineFallback(message?: string): boolean {
    const record = readOfflineEpisode(novelID)
    if (!record) return false
    const synthesized = synthesizeOfflineNovelDetail(record, getCachedNovel(novelID) ?? null)
    offlineSeriesRef.current = record.seriesId
      ? { id: record.seriesId, title: synthesized?.series?.title ?? null, episodeNumber: record.episodeNumber ?? null }
      : null
    if (synthesized) setNovel(synthesized)
    setText(record.text)
    setTextEmbeddedImages(undefined)
    setOfflineReading(true)
    setTextError(message ? `离线阅读（${message}）` : "离线阅读")
    markOfflineEpisodeAccessed(novelID)
    const restored = resolveNovelAnchor(
      anchorFromProgress({
        novelID,
        page: initialProgress?.page ?? 1,
        chunkId: initialProgress?.chunkId,
        contentVersion: initialProgress?.contentVersion,
        offset: initialProgress?.offset,
        quote: initialProgress?.quote,
        chunkIndex: initialProgress?.chunkIndex,
      }),
      (record.text ? parseNovelToChunks(record.text) : []),
      { contentVersion: computeNovelContentVersion(record.text) }
    )
    if (restored.chunkId) {
      initialScrollChunkIdRef.current = restored.chunkId
      lastRecordedChunkRef.current = restored.chunkId
      scrollPos.setValue(restored.chunkId)
      isRestoringScrollRef.current = true
    }
    if (restored.page > 1) setCurrentPage(restored.page)
    const notice = anchorRestoreNotice(restored.matched, restored.contentChanged)
    if (notice) setAnchorNotice(notice)
    return true
  }

  async function load() {
    const g = guard()
    setLoading(true)
    setReaderReady(false)
    setError(null)
    setOfflineReading(false)
    try {
      const [detail, viewer] = await Promise.all([
        session.call((token) => novelDetail(novelID, token)),
        session.call((token) => novelViewerData(novelID, token)),
      ])
      if (!g.isCurrent()) return
      if (detail) {
        cacheNovel(detail)
      }
      if (detail.user?.id) {
        recordUserFollowed(detail.user.id, detail.user.is_followed ?? false)
      }
      const settings = loadSettings()
      const isExempt =
        settings.exemptFilterForPersonal &&
        (detail.user?.is_followed === true ||
          (detail.user?.id != null && isUserFollowed(detail.user.id) === true) ||
          detail.is_bookmarked === true ||
          getCachedNovelBookmark(detail.id) === true ||
          followed ||
          bookmarked)
      const blockReason = getNovelContentBlockReason(detail, settings, undefined, {
        exemptRestrictions: isExempt,
      })
      if (blockReason !== null) {
        setNovel(null)
        setText("")
        setError(
          blockReason === "blocklist"
            ? BLOCKED_BY_BLOCKLIST_MESSAGE
            : BLOCKED_BY_RESTRICTION_MESSAGE
        )
        return
      }

      setNovel(detail)
      setBookmarked(detail.is_bookmarked)
      const effectiveFollow = detail.user?.id
        ? getEffectiveFollowState(detail.user.id, detail.user.is_followed ?? false)
        : { followed: detail.user?.is_followed ?? false, restrict: null }
      setFollowed(effectiveFollow.followed)
      if (effectiveFollow.restrict) {
        setFollowRestrict(effectiveFollow.restrict)
      } else if (!effectiveFollow.followed) {
        setFollowRestrict(null)
      }
      if (effectiveFollow.followed && detail.user?.id) {
        session
          .call((token) => followDetail(detail.user.id, token))
          .then((d) => {
            if (g.isCurrent()) {
              setFollowed(d.is_followed)
              setFollowRestrict(d.is_followed ? (d.restrict ?? "public") : null)
            }
          })
          .catch(() => {})
      }
      if (detail.series?.id) {
        recordWorkSeriesAssociation(
          detail.id,
          "novel",
          detail.series.id,
          detail.series.title,
          detail.episode_number
        )
      }
      const detailMarker = (detail as any)?.novel_marker?.page ?? (detail as any)?.marker?.page ?? null
      const existingCached = getCachedNovelMarker(detail.id)
      const savedProgress = getNovelProgress(detail.id)
      let targetMarker = existingCached
      if (detailMarker !== null && detailMarker > 0) {
        if (existingCached == null || existingCached <= 1 || detailMarker > 1) {
          targetMarker = detailMarker
          setMarkerPage(detailMarker)
          recordNovelMarker(detail.id, detailMarker)
        }
      }
      if (savedProgress?.page && savedProgress.page > 0) {
        setCurrentPage(savedProgress.page)
        if (
          savedProgress.chunkId &&
          savedProgress.chunkId !== "novel-top-anchor" &&
          savedProgress.chunkId !== "novel-header-content"
        ) {
          initialScrollChunkIdRef.current = savedProgress.chunkId
          lastRecordedChunkRef.current = savedProgress.chunkId
          isRestoringScrollRef.current = true
          scrollPos.setValue(savedProgress.chunkId)
        }
      } else if (targetMarker && targetMarker > 1) {
        setCurrentPage(targetMarker)
      }
      if (recordedIDRef.current !== detail.id) {
        recordedIDRef.current = detail.id
        recordNovelHistory(historyNovelFromDetail(detail))
      }
      const resolvedEmbeddedImages =
        viewer.textEmbeddedImages ??
        (detail as any)?.textEmbeddedImages ??
        (detail as any)?.text_embedded_images ??
        undefined
      setText(viewer.text)
      setTextEmbeddedImages(resolvedEmbeddedImages)
      setTextError(null)
      if (!viewer.text) {
        setReaderReady(true)
      }
    } catch (err: any) {
      if (!g.isCurrent()) return
      // 网络失败：优先用离线书库，任何情况下都不静默失败
      if (applyOfflineFallback(err?.message)) {
        setReaderReady(true)
        setLoading(false)
        return
      }
      setError(err?.message ?? "加载失败")
      setReaderReady(true)
    } finally {
      if (g.isCurrent()) setLoading(false)
    }
  }

  useEffect(() => {
    const saved = getNovelProgress(novelID)
    const cachedMarker = getCachedNovelMarker(novelID)
    const targetPage = saved?.page ?? cachedMarker ?? 1
    setCurrentPage(targetPage)
    initialScrollChunkIdRef.current = saved?.chunkId ?? null
    lastRecordedChunkRef.current = saved?.chunkId ?? null
    isRestoringScrollRef.current = Boolean(
      saved?.chunkId &&
        saved.chunkId !== "novel-top-anchor" &&
        saved.chunkId !== "novel-header-content"
    )
    hasRestoredScrollRef.current = false
    if (saved?.chunkId && saved.chunkId !== "novel-top-anchor") {
      scrollPos.setValue(saved.chunkId)
    }
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [novelID])

  useEffect(() => {
    isUnmountingRef.current = false
    return () => {
      isUnmountingRef.current = true
      flushNovelProgress()
    }
  }, [])

  useEffect(() => {
    return onUserFollowChanged((changedUserID, nextFollowed, nextRestrict) => {
      if (changedUserID === novelRef.current?.user?.id) {
        setFollowed(nextFollowed)
        setFollowRestrict(nextFollowed ? (nextRestrict ?? "public") : null)
      }
    })
  }, [])

  // 屏蔽黑名单变化时撤下或恢复已打开的内容，并同步快捷操作设置。
  useEffect(() => {
    return onSettingsChanged(() => {
      const settings = loadSettings()
      setQuickActionEnabled(settings.quickActionButtonEnabled)
      setQuickActionType(settings.quickActionButtonAction)
      setQuickActionPos(settings.quickActionButtonPosition)
      setImmersiveReaderEnabled(settings.novelImmersiveReaderEnabled)
      setPageLayout(settings.pageLayout)
      const current = novelRef.current
      if (current) {
        const isExempt =
          settings.exemptFilterForPersonal &&
          (current.user?.is_followed === true ||
            (current.user?.id != null && isUserFollowed(current.user.id) === true) ||
            current.is_bookmarked === true ||
            getCachedNovelBookmark(current.id) === true ||
            followed ||
            bookmarked)
        const blockReason = getNovelContentBlockReason(current, settings, undefined, {
          exemptRestrictions: isExempt,
        })
        if (blockReason !== null) {
          guard()
          setNovel(null)
          setText("")
          setTextEmbeddedImages(undefined)
          setError(
            blockReason === "blocklist"
              ? BLOCKED_BY_BLOCKLIST_MESSAGE
              : BLOCKED_BY_RESTRICTION_MESSAGE
          )
          setLoading(false)
        }
      } else if (
        !current &&
        (errorRef.current === BLOCKED_BY_BLOCKLIST_MESSAGE ||
          errorRef.current === BLOCKED_BY_RESTRICTION_MESSAGE)
      ) {
        load()
      }
    })
  }, [bookmarked, followed])

  async function toggleBookmark() {
    if (!novel || bookmarkLoading) return
    triggerHaptic("medium")
    setBookmarkLoading(true)
    try {
      if (bookmarked) {
        await session.call((token) => removeNovelBookmark(novel.id, token))
        setBookmarked(false)
      } else {
        await session.call((token) =>
          addNovelBookmark(novel.id, "public", token)
        )
        setBookmarked(true)
      }
      updateNovelHistoryBookmark(novel.id, !bookmarked)
    } catch {
      // ignore
    } finally {
      setBookmarkLoading(false)
    }
  }

  async function bookmarkAndFollow() {
    if (!novel || bookmarkLoading || followLoading) return
    setBookmarkLoading(true)
    try {
      if (!bookmarked) {
        await session.call((token) => addNovelBookmark(novel.id, "public", token))
        setBookmarked(true)
        updateNovelHistoryBookmark(novel.id, true)
      }
      if (!followed) {
        await session.call((token) => followUser(novel.user.id, "public", token))
        setFollowed(true)
        if (loadSettings().showRelatedUsersOnFollow) {
          setShowRelatedUsers(true)
        }
      }
    } catch {
      // ignore
    } finally {
      setBookmarkLoading(false)
    }
  }

  function handleBookmarkLongPress() {
    const action = loadSettings().longPressBookmarkAction
    if (action === "off") return
    triggerHaptic("medium")
    if (action === "follow") {
      void bookmarkAndFollow()
    } else {
      setShowBookmarkDetail(true)
    }
  }

  async function followWithVisibility(restrict: "public" | "private") {
    if (!novel || followLoading) return
    triggerHaptic("medium")
    setFollowLoading(true)
    try {
      await session.call((token) => followUser(novel.user.id, restrict, token))
      setFollowed(true)
      setFollowRestrict(restrict)
      notifyUserFollowChanged(novel.user.id, true, restrict)
      if (loadSettings().showRelatedUsersOnFollow) {
        setShowRelatedUsers(true)
      }
    } catch {
      // ignore
    } finally {
      setFollowLoading(false)
    }
  }

  async function toggleFollow() {
    if (!novel || followLoading) return
    if (!followed) {
      triggerHaptic("light")
      setFollowLoading(true)
      try {
        await session.call((token) => followUser(novel.user.id, "public", token))
        setFollowed(true)
        setFollowRestrict("public")
        notifyUserFollowChanged(novel.user.id, true, "public")
        if (loadSettings().showRelatedUsersOnFollow) {
          setShowRelatedUsers(true)
        }
      } catch {
        // ignore
      } finally {
        setFollowLoading(false)
      }
      return
    }
    triggerHaptic("light")
    setFollowLoading(true)
    try {
      await session.call((token) => unfollowUser(novel.user.id, token))
      setFollowed(false)
      setFollowRestrict(null)
      notifyUserFollowChanged(novel.user.id, false)
    } catch {
      // ignore
    } finally {
      setFollowLoading(false)
    }
  }

  const handlePageChange = useCallback((newPage: number) => {
    if (newPage < 1) return
    setReadingBody(true)
    const continuous = readerSettingsRef.current.layoutDirection === "horizontal" &&
      readerSettingsRef.current.pageDisplayMode === "continuous"
    const target = continuous && newPage > 1 ? `page-${newPage}` : "novel-top-anchor"
    setCurrentPage(newPage)
    initialScrollChunkIdRef.current = null
    lastRecordedChunkRef.current = target === "novel-top-anchor" ? null : target
    isRestoringScrollRef.current = false
    hasRestoredScrollRef.current = true
    scrollPos.setValue(target)
    recordNovelProgress(novelID, newPage, target === "novel-top-anchor" ? undefined : target, true)
    try {
      proxyRef.current?.scrollTo(target, "top")
    } catch {
      // ignore
    }
  }, [novelID, scrollPos])

  const handleReaderReady = useCallback((parsedTotalPages: number, chunkPages: Record<string, number>) => {
    chunkPageMapRef.current = chunkPages
    setTotalPages(parsedTotalPages)
    setReaderReady(true)
    setCurrentPage((prev) => {
      if (prev > parsedTotalPages) return parsedTotalPages
      return prev
    })
    if (readerSettingsRef.current.layoutDirection === "horizontal") {
      const saved = getNovelProgress(novelID)
      const target = saved?.chunkId
      if (target && target !== "novel-top-anchor" && target !== "novel-header-content") {
        performScrollRestoration(target)
      }
    }
  }, [novelID, performScrollRestoration, readerSettingsRef])

  useEffect(() => {
    if (readerReady && !loading) {
      if (readerSettingsRef.current.layoutDirection === "vertical") {
        isRestoringScrollRef.current = false
        hasRestoredScrollRef.current = true
        scrollPos.setValue("novel-top-anchor")
        try {
          proxyRef.current?.scrollTo("novel-top-anchor", "top")
        } catch {}
        return
      }

      const target = initialScrollChunkIdRef.current
      if (
        target &&
        target !== "novel-top-anchor" &&
        target !== "novel-header-content" &&
        !hasRestoredScrollRef.current
      ) {
        hasRestoredScrollRef.current = true
        performScrollRestoration(target)
      } else {
        const t = setTimeout(() => {
          isRestoringScrollRef.current = false
          hasRestoredScrollRef.current = true
        }, 200)
        return () => clearTimeout(t)
      }
    }
  }, [readerReady, loading, performScrollRestoration, readerSettingsRef])

  async function handleToggleSpecificPageMarker(targetPage: number) {
    if (!novel || markerBusy) return
    triggerHaptic("light")
    setMarkerBusy(true)
    try {
      if (markerPage === targetPage) {
        await session.call((token) => deleteNovelMarker(novel.id, token))
        setMarkerPage(null)
      } else {
        await session.call((token) => addNovelMarker(novel.id, targetPage, token))
        setMarkerPage(targetPage)
      }
    } catch (e: any) {
      console.warn("Toggle novel marker failed:", e)
    } finally {
      setMarkerBusy(false)
    }
  }

  async function handleToggleMarker() {
    const target = currentPage || markerPage || 1
    await handleToggleSpecificPageMarker(target)
  }

  const [downloadingEpub, setDownloadingEpub] = useState(false)
  const [savingOffline, setSavingOffline] = useState(false)
  // 阅读器锚点（含正文版本与段内偏移）；解析版本变化时按文本锚点安全回退
  const readerAnchorRef = useRef<NovelReadingAnchor | null>(null)
  const outlineReturnAnchorRef = useRef<NovelReadingAnchor | null>(null)
  const [canReturnToOutline, setCanReturnToOutline] = useState(false)
  const readerControllerRef = useRef<any>(null)
  // 本篇正文块（目录与检索只在本篇范围内；系列目录由系列页负责）
  const chunksForReader = useMemo(() => (text ? parseNovelToChunks(text, textEmbeddedImages) : []), [text, textEmbeddedImages])
  const detailContentVersion = useMemo(() => computeNovelContentVersion(text), [text])
  const detailContentVersionRef = useRef(detailContentVersion)
  detailContentVersionRef.current = detailContentVersion
  const chunkIndexOf = useCallback(
    (chunkId?: string | null): number => {
      if (!chunkId) return -1
      return chunksForReader.findIndex((chunk) => chunk.id === chunkId)
    },
    [chunksForReader]
  )
  const chunkSourceTextOf = useCallback(
    (chunkId?: string | null): string => {
      const index = chunkIndexOf(chunkId)
      if (index < 0) return ""
      const chunk = chunksForReader[index]
      return chunk.type === "chapter" ? chunk.title ?? "" : chunk.text ?? ""
    },
    [chunkIndexOf, chunksForReader]
  )
  const visibleChunkIndex = useCallback((chunkId: string) => chunkIndexOf(chunkId), [chunkIndexOf])
  const visibleChunkQuote = useCallback(
    (chunkId: string) => {
      const sourceText = chunkSourceTextOf(chunkId)
      if (!sourceText) return undefined
      return sourceText.slice(0, 24).replace(/\s+/g, " ").trim() || undefined
    },
    [chunkSourceTextOf]
  )
  const [offlineReading, setOfflineReading] = useState(false)
  const [showOutlineSearch, setShowOutlineSearch] = useState(false)
  const [showInfo, setShowInfo] = useState(false)
  /** 续读/目录检索恢复的说明文案（精确命中不打扰用户） */
  const [anchorNotice, setAnchorNotice] = useState<string | null>(null)
  /**
   * 正文渲染引擎：竖向排版走 WebView（支持命中片段高亮），
   * 其余为原生 SwiftUI 节点树（只能滚动到段落，不能高亮片段）。
   */
  const readerEngine: ReaderEngineKind = readerSettings.layoutDirection === "vertical" ? "webview" : "native"
  const highlightSupported = readerEngine === "webview"

  /** 离线保存 / 系列离线保存共用的插图地址解析（只取地址，不落凭据） */
  const resolveOfflineIllustUrl = useCallback(
    async (illustId: number, pageIndex: number): Promise<string | null> => {
      try {
        const illust = await session.call((token) => illustrationDetail(illustId, token))
        if (!illust) return null
        return imageUrlOf(illust as PixivIllustration, Math.max(0, pageIndex), "large") ?? null
      } catch {
        return null
      }
    },
    []
  )

  async function resolveNovelExportSource() {
    let fullText = text
    const imagesMap: Record<string, string> = {}
    const collectImages = (images?: Record<string, TextEmbeddedImage>) => {
      if (!images) return
      Object.entries(images).forEach(([key, imgObj]) => {
        const url =
          imgObj?.urls?.original ||
          imgObj?.urls?.["1200x1200"] ||
          imgObj?.urls?.["480mw"] ||
          (imgObj as any)?.urls?.large ||
          (imgObj as any)?.urls?.medium ||
          (imgObj as any)?.url
        if (url) {
          imagesMap[key] = url
          if (imgObj.novelImageId && imgObj.novelImageId !== key) {
            imagesMap[imgObj.novelImageId] = url
          }
        }
      })
    }

    collectImages(textEmbeddedImages)
    let cover = current.image_urls?.large || current.image_urls?.medium
    if (!fullText) {
      const viewer = await session.call((token) => novelViewerData(current.id, token))
      if (viewer?.text) {
        fullText = viewer.text
        if (viewer.coverUrl) cover = viewer.coverUrl
        collectImages(viewer.textEmbeddedImages)
      }
    }
    return { fullText, imagesMap, cover }
  }

  function resolveTranslatedExport(fullText: string) {
    const issue = novelTranslationExportIssue(translation, Boolean(cleanedCaption))
    if (issue) return { issue, data: null }
    const translatedText = buildTranslatedNovelSource(parseNovelToChunks(fullText), translation)
    if (!translatedText || !translation?.translatedTitle) {
      return { issue: "译文缓存不完整，请重试未完成段落后导出", data: null }
    }
    return {
      issue: null,
      data: {
        title: translation.translatedTitle,
        caption: cleanedCaption ? translation.translatedCaption ?? "" : "",
        text: translatedText,
      },
    }
  }

  /** 双语（按块对照）导出：任一段落缺译文即拒绝，绝不输出半双语文档 */
  function resolveBilingualExport(fullText: string) {
    const issue = bilingualExportIssue(translation, false)
    if (issue) return { issue, data: null }
    const chunks = parseNovelToChunks(fullText)
    const bilingualText = buildBilingualNovelSource(chunks, translation)
    if (!bilingualText || !translation?.translatedTitle) {
      return { issue: "译文缓存不完整，请重试未完成段落后导出", data: null }
    }
    return {
      issue: null,
      data: {
        title: `${translation.translatedTitle}（双语）`,
        caption: cleanedCaption ? translation.translatedCaption ?? "" : "",
        text: bilingualText,
      },
    }
  }

  async function handleExportNovelEpub(mode: "original" | "translated" | "bilingual") {
    if (downloadingEpub) return
    triggerHaptic("light")
    setDownloadingEpub(true)
    try {
      const { fullText, imagesMap, cover } = await resolveNovelExportSource()
      if (!fullText) {
        await Dialog.alert({ title: "无法导出", message: "没有获取到小说正文，请稍后重试" })
        return
      }

      let exportTitle = current.title
      let exportCaption = current.caption
      let exportText = fullText
      let customFileName: string | undefined
      if (mode === "translated" || mode === "bilingual") {
        const translated = mode === "bilingual"
          ? resolveBilingualExport(fullText)
          : resolveTranslatedExport(fullText)
        if (!translated.data) {
          await Dialog.alert({ title: "译文尚未完成", message: translated.issue ?? "请完成翻译后重试" })
          return
        }
        exportTitle = translated.data.title
        exportCaption = translated.data.caption
        exportText = translated.data.text
        customFileName = `${exportTitle}_${current.user?.name || "Unknown"}_${translation?.targetLanguage ?? "translated"}${mode === "bilingual" ? "双语" : "译文"}`
      }

      const isR18 = (current.x_restrict ?? 0) > 0 || current.tags?.some((t) => /r-?18/i.test(t.name))
      const filePath = await exportNovelToEpub({
        id: current.id,
        title: exportTitle,
        author: current.user?.name || "Unknown",
        authorId: current.user?.id,
        seriesTitle: resolvedSeriesTitle ?? undefined,
        description: exportCaption,
        tags: current.tags?.map((t) => t.name),
        createdDate: current.create_date,
        isR18,
        coverUrl: cover,
        customFileName,
        chapters: [
          {
            id: current.id,
            title: exportTitle,
            text: exportText,
            images: imagesMap,
            caption: exportCaption,
          },
        ],
      })

      if (filePath) {
        triggerHaptic("success")
        await ShareSheet.present([filePath])
      }
    } catch (e: any) {
      console.log("handleExportNovelEpub error:", e?.message ?? e)
    } finally {
      setDownloadingEpub(false)
    }
  }

  async function handleCopyNovelText(mode: "original" | "translated") {
    const { fullText } = await resolveNovelExportSource()
    if (!fullText) {
      await Dialog.alert({ title: "无法复制", message: "没有获取到小说正文，请稍后重试" })
      return
    }
    let title = current.title
    let caption = cleanedCaption
    let exportText = fullText
    if (mode === "translated") {
      const translated = resolveTranslatedExport(fullText)
      if (!translated.data) {
        await Dialog.alert({ title: "译文尚未完成", message: translated.issue ?? "请完成翻译后重试" })
        return
      }
      title = translated.data.title
      caption = translated.data.caption
      exportText = translated.data.text
    }
    const document = buildNovelPlainTextDocument({
      title,
      author: current.user?.name || "Unknown",
      caption,
      sourceUrl: `https://www.pixiv.net/novel/show.php?id=${current.id}`,
      text: exportText,
    })
    await Pasteboard.setString(document)
    triggerHaptic("success")
    await Dialog.alert({ title: "已复制全文", message: `${mode === "translated" ? "译文" : "原文"}已复制到剪贴板` })
  }

  async function handleExportNovelText(mode: "original" | "translated") {
    const { fullText } = await resolveNovelExportSource()
    if (!fullText) {
      await Dialog.alert({ title: "无法导出", message: "没有获取到小说正文，请稍后重试" })
      return
    }
    let title = current.title
    let caption = cleanedCaption
    let exportText = fullText
    let customFileName: string | undefined
    if (mode === "translated") {
      const translated = resolveTranslatedExport(fullText)
      if (!translated.data) {
        await Dialog.alert({ title: "译文尚未完成", message: translated.issue ?? "请完成翻译后重试" })
        return
      }
      title = translated.data.title
      caption = translated.data.caption
      exportText = translated.data.text
      customFileName = `${title}_${current.user?.name || "Unknown"}_${translation?.targetLanguage ?? "translated"}译文`
    }
    const content = buildNovelPlainTextDocument({
      title,
      author: current.user?.name || "Unknown",
      caption,
      sourceUrl: `https://www.pixiv.net/novel/show.php?id=${current.id}`,
      text: exportText,
    })
    const filePath = exportNovelToText({
      title,
      author: current.user?.name || "Unknown",
      content,
      customFileName,
    })
    if (!filePath) {
      await Dialog.alert({ title: "导出失败", message: "无法写入 TXT 文件，请检查下载目录后重试" })
      return
    }
    triggerHaptic("success")
    await ShareSheet.present([filePath])
  }

  /** 保存本篇到离线书库（正文 + 元数据 + 图片完整性状态），并执行容量管理 */
  /** 目录 / 检索命中 → 跳转（页内阅读器：定位到块并记录锚点；竖向引擎同时高亮命中片段） */
  const handleOutlineSearchJump = useCallback((target: NovelJumpTarget) => {
    setReadingBody(true)
    const previous = readerAnchorRef.current
    if (previous) {
      outlineReturnAnchorRef.current = previous
    } else if (lastRecordedChunkRef.current) {
      outlineReturnAnchorRef.current = createNovelAnchor({
        novelId: novelID,
        page: currentPageRef.current,
        chunkId: lastRecordedChunkRef.current,
        chunkIndex: chunkIndexOf(lastRecordedChunkRef.current),
        chunkText: chunkSourceTextOf(lastRecordedChunkRef.current),
        contentVersion: detailContentVersionRef.current,
      })
    }
    setCanReturnToOutline(Boolean(outlineReturnAnchorRef.current))

    lastRecordedChunkRef.current = target.chunkId
    initialScrollChunkIdRef.current = target.chunkId
    isRestoringScrollRef.current = true
    hasRestoredScrollRef.current = true
    scrollPos.setValue(target.chunkId)
    try {
      proxyRef.current?.scrollTo(target.chunkId, "top")
    } catch {
      // 原生横向阅读器不支持逐块定位时静默忽略，位置仍以进度记录为准
    }
    const anchor = createNovelAnchor({
      novelId: novelID,
      page: target.page,
      chunkId: target.chunkId,
      chunkIndex: chunkIndexOf(target.chunkId),
      chunkText: chunkSourceTextOf(target.chunkId),
      contentVersion: detailContentVersionRef.current,
      offset: target.offset,
    })
    if (target.quote) anchor.quote = target.quote
    readerAnchorRef.current = anchor
    if (target.page && target.page !== currentPageRef.current) setCurrentPage(target.page)
    recordNovelProgress(novelID, target.page, target.chunkId, false, {
      contentVersion: anchor.contentVersion,
      offset: anchor.offset,
      quote: anchor.quote,
      chunkIndex: anchor.chunkIndex,
    })

    // 竖向（WebView）引擎：下发滚动 + 命中高亮
    const payload = readerJumpPayload(anchor, chunksForReader, detailContentVersionRef.current)
    const controller = readerControllerRef.current
    if (controller) {
      const script = `if (window.jumpToReaderAnchor) { window.jumpToReaderAnchor(${JSON.stringify({
        chunkId: payload.chunkId,
        page: payload.page,
        offset: payload.offset,
        quote: payload.quote ?? "",
      })}); }`
      void controller.evaluateJavaScript(script).catch(() => {})
    }
  }, [chunkIndexOf, chunkSourceTextOf, chunksForReader, novelID, scrollPos])

  /** 返回目录/检索跳转前的位置 */
  const handleReturnToOutline = useCallback(() => {
    const anchor = outlineReturnAnchorRef.current
    if (!anchor) return
    const payload = readerJumpPayload(anchor, chunksForReader, detailContentVersionRef.current)
    if (payload.chunkId) {
      lastRecordedChunkRef.current = payload.chunkId
      initialScrollChunkIdRef.current = payload.chunkId
      isRestoringScrollRef.current = true
      hasRestoredScrollRef.current = true
      scrollPos.setValue(payload.chunkId)
      try {
        proxyRef.current?.scrollTo(payload.chunkId, "top")
      } catch {}
    }
    if (payload.page && payload.page !== currentPageRef.current) setCurrentPage(payload.page)
    const controller = readerControllerRef.current
    if (controller) {
      const script = `if (window.jumpToReaderAnchor) { window.jumpToReaderAnchor(${JSON.stringify({
        chunkId: payload.chunkId,
        page: payload.page,
        offset: payload.offset,
        quote: payload.quote ?? "",
      })}); }`
      void controller.evaluateJavaScript(script).catch(() => {})
    }
    outlineReturnAnchorRef.current = null
    setCanReturnToOutline(false)
  }, [chunksForReader, scrollPos])

  async function handleSaveOffline() {
    if (savingOffline) return
    triggerHaptic("light")
    setSavingOffline(true)
    try {
      const { fullText, imagesMap, cover } = await resolveNovelExportSource()
      if (!fullText) {
        await Dialog.alert({ title: "无法保存", message: "没有获取到正文，请连网后重试" })
        return
      }
      // 1) 先列出正文里出现的插图任务（拿不到地址的如实标注，不谎称完整）
      const captureChunks = parseNovelToChunks(fullText, textEmbeddedImages)
      const tasks = await buildOfflineImageTasks({
        chunks: captureChunks,
        embeddedImages: textEmbeddedImages,
        imageUrls: imagesMap,
        resolveIllustUrl: resolveOfflineIllustUrl,
      })
      const pendingImages: OfflineImageRecord[] = tasks.map((task) => ({
        chunkId: task.chunkId,
        status: task.url ? "pending" : task.deferred ? "pending" : "missing",
        note: task.url
          ? undefined
          : task.deferred
            ? "超出本次保存上限，阅读时可继续补全"
            : "未解析到插图地址",
      }))
      // 2) 正文与元数据落盘（图片先记为待补）
      const record = saveOfflineEpisode({
        novelId: current.id,
        title: current.title,
        text: fullText,
        author: current.user?.name,
        seriesId: resolvedSeriesID,
        episodeNumber: resolvedEpisodeNumber,
        caption: cleanedCaption,
        coverUrl: cover ?? null,
        tags: current.tags?.map((tag) => tag.name),
        images: pendingImages,
      })
      if (!record) {
        await Dialog.alert({ title: "保存失败", message: "无法写入离线书库，请检查可用空间后重试" })
        return
      }
      // 3) 把插图字节真实复制进离线书库：断网重启后仍按账号可读，而不是只记缓存路径
      let imageText = "本篇没有正文插图"
      if (tasks.length > 0) {
        const summary = await persistOfflineImages({
          novelId: current.id,
          tasks,
          loadBytes: (url) => loadImage(url, -1000),
        })
        imageText = offlineImageSummaryText(summary)
      }
      // 容量管理：超限时按最近访问淘汰旧正文缓存；阅读进度与批注在其它目录，不会被删除
      enforceOfflineLibraryCapacity()
      triggerHaptic("success")
      await Dialog.alert({
        title: "已保存离线",
        message: `《${record.title}》已可离线阅读（${record.pageCount} 页）。\n${imageText}\n\n阅读进度与批注不受缓存清理影响；离线缓存不会常驻系统后台。`,
      })
    } catch (e: any) {
      await Dialog.alert({ title: "保存失败", message: e?.message ?? "未知错误" })
    } finally {
      setSavingOffline(false)
    }
  }

  /** 移除本篇离线缓存（阅读进度与批注保留） */
  async function handleRemoveOffline() {
    if (!hasOfflineEpisode(current.id)) {
      await Dialog.alert({ title: "未保存离线", message: "本篇尚未保存到离线书库" })
      return
    }
    const usage = offlineLibraryUsage()
    let confirmed = true
    if (typeof Dialog !== "undefined" && typeof Dialog.confirm === "function") {
      confirmed = await Dialog.confirm({
        title: "移除离线缓存？",
        message: `将删除《${current.title}》的离线正文（当前书库共 ${usage.count} 篇）。阅读进度与批注会保留。`,
        confirmLabel: "移除",
        cancelLabel: "取消",
      })
    }
    if (!confirmed) return
    removeOfflineEpisode(current.id)
    triggerHaptic("success")
    await Dialog.alert({ title: "已移除", message: "离线正文已删除，阅读进度与批注保留。" })
  }

  async function handleNovelExportMenu() {
    if (downloadingEpub) return
    const targetLabel = NOVEL_TRANSLATION_TARGETS.find(
      (target) => target.id === loadNovelReaderSettings().translationTargetLanguage
    )?.label ?? "目标语言"
    const choice = await Dialog.actionSheet({
      title: `导出《${current.title}》`,
      message: `译文目标语言：${targetLabel}`,
      actions: [
        { label: "原文 EPUB" },
        { label: `译文 EPUB（${targetLabel}）` },
        { label: `双语 EPUB（原文 + ${targetLabel} 译文，按块对照）` },
        { label: "复制原文全文" },
        { label: `复制译文全文（${targetLabel}）` },
        { label: "导出原文 TXT" },
        { label: `导出译文 TXT（${targetLabel}）` },
      ],
    })
    if (choice === 0) await handleExportNovelEpub("original")
    else if (choice === 1) await handleExportNovelEpub("translated")
    else if (choice === 2) await handleExportNovelEpub("bilingual")
    else if (choice === 3) await handleCopyNovelText("original")
    else if (choice === 4) await handleCopyNovelText("translated")
    else if (choice === 5) await handleExportNovelText("original")
    else if (choice === 6) await handleExportNovelText("translated")
  }

  async function shareNovel() {
    if (!novel) return
    triggerHaptic("selection")
    await ShareSheet.present([`https://www.pixiv.net/novel/show.php?id=${novel.id}`])
  }

  if (loading) {
    return (
      <ZStack>
        {isVirtualNode(ambientBackground) ? (
          ambientBackground
        ) : (
          <Rectangle fill={ambientBackground ?? "clear"} ignoresSafeArea={true} />
        )}
        <ScrollView
          navigationTitle=""
          navigationBarTitleDisplayMode="inline"
          toolbarBackground={PAGE_TOOLBAR_BACKGROUND}
          toolbarBackgroundVisibility={PAGE_TOOLBAR_BACKGROUND_VISIBILITY}
          scrollContentBackground="hidden"
        >
          <LoadingView />
        </ScrollView>
      </ZStack>
    )
  }
  if (error || !novel) {
    return (
      <ZStack>
        {isVirtualNode(ambientBackground) ? (
          ambientBackground
        ) : (
          <Rectangle fill={ambientBackground ?? "clear"} ignoresSafeArea={true} />
        )}
        <ScrollView
          navigationTitle=""
          navigationBarTitleDisplayMode="inline"
          toolbarBackground={PAGE_TOOLBAR_BACKGROUND}
          toolbarBackgroundVisibility={PAGE_TOOLBAR_BACKGROUND_VISIBILITY}
          scrollContentBackground="hidden"
        >
          <ErrorView message={error ?? "小说不存在"} onRetry={load} />
        </ScrollView>
      </ZStack>
    )
  }

  const current = novel
  const translatedMode = translation?.mode === "translated"
  const displayedTitle = translatedMode && translation?.translatedTitle
    ? translation.translatedTitle
    : current.title
  const displayedCaption = translatedMode && translation?.translatedCaption
    ? translation.translatedCaption
    : current.caption

  if (resolvedSeriesID) {
    recordWorkSeriesAssociation(current.id, "novel", resolvedSeriesID, resolvedSeriesTitle, resolvedEpisodeNumber)
  }

  function renderQuickButton() {
    if (isAppleMusic || !quickActionEnabled || !current) return null

    let iconName = "heart"
    let iconColor: any = "label"
    let disabled = false
    let action = () => {}
    let contextMenu: any = undefined
    let gesture: any = undefined

    if (quickActionType === "bookmark") {
      iconName = bookmarked ? "heart.fill" : "heart"
      iconColor = bookmarked ? "systemPink" : "label"
      disabled = bookmarkLoading || bookmarkLongPressLocked
      action = toggleBookmark
      gesture = LongPressGesture({ minDuration: 500 }).onEnded(() => {
        setBookmarkLongPressLocked(true)
        handleBookmarkLongPress()
        setTimeout(() => setBookmarkLongPressLocked(false), 1500)
      })
    } else if (quickActionType === "follow") {
      iconName = followed
        ? followRestrict === "private"
          ? "person.badge.shield.checkmark"
          : "person.fill.checkmark"
        : "person.badge.plus"
      iconColor = followed ? "tintColor" : "label"
      disabled = followLoading
      action = () => void toggleFollow()
      contextMenu = {
        menuItems: (
          <Group>
            {current.user?.id ? (
              <Button
                title="查看主页"
                systemImage="person.crop.circle"
                action={() => void requestPixivRoute(`user:${current.user?.id}`)}
              />
            ) : null}
            {followed ? (
              followRestrict === "private" ? (
                <Button
                  title="设为公开关注"
                  systemImage="globe"
                  disabled={followLoading}
                  action={() => void followWithVisibility("public")}
                />
              ) : (
                <Button
                  title="设为私密关注"
                  systemImage="lock"
                  disabled={followLoading}
                  action={() => void followWithVisibility("private")}
                />
              )
            ) : (
              <Button
                title="私密关注"
                systemImage="lock"
                disabled={followLoading}
                action={() => void followWithVisibility("private")}
              />
            )}
          </Group>
        ),
      }
    } else if (quickActionType === "download") {
      iconName = downloadingEpub ? "square.and.arrow.down.fill" : "square.and.arrow.down"
      iconColor = downloadingEpub ? "secondaryLabel" : "label"
      disabled = downloadingEpub
      action = () => {
        void handleNovelExportMenu()
      }
    }

    return (
      <Button
        buttonStyle="plain"
        disabled={disabled}
        action={action}
        contextMenu={contextMenu}
        simultaneousGesture={gesture}
      >
        <ZStack
          alignment="center"
          frame={{ width: 46, height: 46 }}
          glassEffect={appInteractiveGlass("circle")}
          contentShape="circle"
          shadow={shadowFloat}
        >
          <Image
            systemName={iconName}
            font="title2"
            fontWeight="medium"
            foregroundStyle={iconColor}
          />
        </ZStack>
      </Button>
    )
  }

  function renderFloatingActionLayer() {
    const quickButton = renderQuickButton()
    const outlineButton = text ? (
      <Button buttonStyle="plain" accessibilityLabel="目录与正文检索" action={() => {
        triggerHaptic("light")
        setShowOutlineSearch(true)
      }}>
        <ZStack frame={{ width: 46, height: 46 }} alignment="center"
          glassEffect={appInteractiveGlass("circle")} contentShape="circle" shadow={shadowFloat}>
          <Image systemName="list.bullet" font="headline" fontWeight="semibold" />
        </ZStack>
      </Button>
    ) : null
    const infoButton = (
      <Button buttonStyle="plain" accessibilityLabel="作品信息" action={() => {
        triggerHaptic("light")
        setShowInfo(true)
      }}>
        <ZStack frame={{ width: 46, height: 46 }} alignment="center"
          glassEffect={appInteractiveGlass("circle")} contentShape="circle" shadow={shadowFloat}>
          <Image systemName="text.book.closed" font="headline" fontWeight="semibold" />
        </ZStack>
      </Button>
    )
    const leading = quickActionPos === "leading" ? quickButton : outlineButton
    const trailing = quickActionPos === "trailing" ? quickButton : outlineButton

    return (
      <HStack alignment="center" frame={{ maxWidth: "infinity" }}
        padding={{ bottom: 20 + bottomOverlayInset, horizontal: 30 }}>
        {leading ?? infoButton}
        <Spacer />
        {leading && trailing ? <Group>{infoButton}<Spacer /></Group> : null}
        {trailing ?? (leading ? infoButton : null)}
      </HStack>
    )
  }


  return (
    <ZStack
      alignment="bottom"
      toolbarBackground={PAGE_TOOLBAR_BACKGROUND}
      toolbarBackgroundVisibility={PAGE_TOOLBAR_BACKGROUND_VISIBILITY}
    >
      {isVirtualNode(ambientBackground) ? (
        ambientBackground
      ) : (
        <Rectangle fill={ambientBackground ?? "clear"} ignoresSafeArea={true} />
      )}
      <ScrollViewReader>
        {(proxy) => {
          proxyRef.current = proxy
          return (
            <ScrollView
              scrollContentBackground="hidden"
              navigationTitle={isDetailPane ? displayedTitle : ""}
              navigationBarTitleDisplayMode="inline"
            onAppear={() => {
              isDisappearedRef.current = false
              const saved = getNovelProgress(novelID)
              if (saved?.page && saved.page !== currentPageRef.current) {
                setCurrentPage(saved.page)
              }
              if (readerSettingsRef.current.layoutDirection === "horizontal") {
                const target = saved?.chunkId
                if (target && target !== "novel-top-anchor" && target !== "novel-header-content") {
                  performScrollRestoration(target)
                }
              }
            }}
            onDisappear={() => {
              isDisappearedRef.current = true
              flushNovelProgress()
            }}
            onScrollTargetVisibilityChange={{
              idType: "string",
              threshold: 0.15,
              onChanged: (rawIds) => {
                if (
                  !readingBody ||
                  isUnmountingRef.current ||
                  isDisappearedRef.current ||
                  isLayoutResizingRef.current ||
                  loading ||
                  !readerReady ||
                  isRestoringScrollRef.current ||
                  !hasRestoredScrollRef.current
                ) {
                  return
                }
                // 竖排模式下，正文阅读进度由 WebView 内部直书引擎独立上报
                if (readerSettingsRef.current.layoutDirection === "vertical") {
                  return
                }
                const ids = (rawIds as string[]).filter(Boolean)
                if (!ids || ids.length === 0) return

                // 优先查找正文分块
                const visibleChunkId = ids.find((id) => isNovelChunkId(id))
                const isHeaderVisible =
                  ids.includes("novel-header-content") || ids.includes("novel-top-anchor")

                if (isHeaderVisible && !visibleChunkId) {
                  // 保护性门禁：
                  // 1. 若当前页 > 1，绝不覆写为顶部 undefined；
                  // 2. 若当前已读到正文分块且用户未主动拖拽（非手势交互），绝不抹杀已记录的 chunk。
                  if (currentPageRef.current > 1 && readerSettingsRef.current.pageDisplayMode === "paged") {
                    return
                  }
                  if (lastRecordedChunkRef.current && !isUserDraggingRef.current) {
                    return
                  }
                  lastRecordedChunkRef.current = null
                  if (readerSettingsRef.current.pageDisplayMode === "continuous" && currentPageRef.current !== 1) {
                    setCurrentPage(1)
                  }
                  recordNovelProgress(novelID,
                    readerSettingsRef.current.pageDisplayMode === "continuous" ? 1 : currentPageRef.current,
                    undefined)
                  return
                }

                if (visibleChunkId) {
                  const visiblePage = chunkPageMapRef.current[visibleChunkId] ?? currentPageRef.current
                  // 单调防倒退保护：如果用户已读到后面的正文 chunk（如 chunk-10 以上），
                  // 而新进入的 visibleChunkId 是最开头的分块（如 chunk-0/chunk-1），
                  // 坚决判定为尺寸突变排版重流的瞬态露顶，拒绝写入！
                  const prevChunk = lastRecordedChunkRef.current
                  if (
                    prevChunk &&
                    !isUserDraggingRef.current &&
                    (visibleChunkId === "chunk-0" || visibleChunkId === "chunk-1") &&
                    prevChunk !== "chunk-0" &&
                    prevChunk !== "chunk-1"
                  ) {
                    return
                  }

                  lastRecordedChunkRef.current = visibleChunkId
                  if (visiblePage !== currentPageRef.current) setCurrentPage(visiblePage)
                  recordNovelProgress(novelID, visiblePage, visibleChunkId, false, {
                    contentVersion: detailContentVersionRef.current,
                    offset: 0,
                    quote: visibleChunkQuote(visibleChunkId),
                    chunkIndex: visibleChunkIndex(visibleChunkId),
                  })
                }
              },
            }}
            simultaneousGesture={DragGesture({ minDistance: 20, coordinateSpace: "global" })
              .onChanged(() => { isUserDraggingRef.current = true })
              .onEnded(() => { setTimeout(() => { isUserDraggingRef.current = false }, 200) })}
            toolbar={(() => {
              const hideToolbarBookmark = !isAppleMusic && quickActionEnabled && quickActionType === "bookmark"
              const hideToolbarFollow = !isAppleMusic && quickActionEnabled && quickActionType === "follow"
              const hasFreedSlot = hideToolbarBookmark || hideToolbarFollow

              return {
                topBarTrailing: [
                  ...(isAppleMusic
                    ? [
                        <Button
                          action={() => setShowComments(true)}
                        >
                          <Image systemName="bubble.left" />
                        </Button>,
                      ]
                    : [
                        ...(!hideToolbarBookmark
                          ? [
                              <Button
                                disabled={bookmarkLoading || bookmarkLongPressLocked}
                                action={toggleBookmark}
                                simultaneousGesture={
                                  LongPressGesture({ minDuration: 500 }).onEnded(() => {
                                    setBookmarkLongPressLocked(true)
                                    handleBookmarkLongPress()
                                    setTimeout(() => setBookmarkLongPressLocked(false), 1500)
                                  })
                                }
                              >
                                <Image
                                  systemName={bookmarked ? "heart.fill" : "heart"}
                                  foregroundStyle={bookmarked ? "systemPink" : undefined}
                                />
                              </Button>,
                            ]
                          : []),
                        ...(!hideToolbarFollow
                          ? [
                              <Button
                                disabled={followLoading}
                                action={toggleFollow}
                                contextMenu={{
                                  menuItems: (
                                    <Group>
                                      {followed ? (
                                        followRestrict === "private" ? (
                                          <Button
                                            title="设为公开关注"
                                            systemImage="globe"
                                            disabled={followLoading}
                                            action={() => void followWithVisibility("public")}
                                          />
                                        ) : (
                                          <Button
                                            title="设为私密关注"
                                            systemImage="lock"
                                            disabled={followLoading}
                                            action={() => void followWithVisibility("private")}
                                          />
                                        )
                                      ) : (
                                        <Button
                                          title="私密关注"
                                          systemImage="lock"
                                          disabled={followLoading}
                                          action={() => void followWithVisibility("private")}
                                        />
                                      )}
                                    </Group>
                                  ),
                                }}
                              >
                                <Image
                                  systemName={
                                    followed
                                      ? (followRestrict === "private"
                                          ? "person.badge.shield.checkmark"
                                          : "person.fill.checkmark")
                                      : "person.badge.plus"
                                  }
                                />
                              </Button>,
                            ]
                          : []),
                      ]),
                  <Menu label={<Image systemName="ellipsis.circle" />}>
                    {immersiveReaderEnabled || isSplitViewActive ? (
                      <Button
                        title="沉浸阅读"
                        systemImage="arrow.up.left.and.arrow.down.right"
                        disabled={!text}
                        action={() => setShowImmersiveReader(true)}
                      />
                    ) : null}
                    {immersiveReaderEnabled || isSplitViewActive ? <Divider /> : null}
                    {!isAppleMusic && isFullScreenPad && !hasFreedSlot ? (
                      <Button
                        title="主页"
                        systemImage="person.crop.circle"
                        action={() => {
                          if (current.user?.id) {
                            void requestPixivRoute(`user:${current.user.id}`)
                          }
                        }}
                      />
                    ) : null}
                  {!isAppleMusic ? (
                    <Button
                      title="评论"
                      systemImage="bubble.left"
                      action={() => setShowComments(true)}
                    />
                  ) : null}
                  <Button
                    title="版式"
                    systemImage="a.square"
                    action={() => setShowTypographySheet(true)}
                  />
                  <Menu title="助手" systemImage="sparkles">
                    {Boolean(current?.caption && cleanHtmlCaption(current.caption)) && (
                      <Button
                        title="翻译简介"
                        systemImage="text.quote"
                        action={() => {
                          setAIMode("caption")
                          setShowAISheet(true)
                        }}
                      />
                    )}
                    <Button
                      title="总结全文"
                      systemImage="doc.text.magnifyingglass"
                      action={() => {
                        setAIMode("summary")
                        setShowAISheet(true)
                      }}
                    />
                    <Button
                      title="续写小说"
                      systemImage="wand.and.stars"
                      action={() => {
                        setAIMode("continue")
                        setShowAISheet(true)
                      }}
                    />
                  </Menu>
                  {translationSession && translation ? (
                    <Menu title={`小说翻译 ${translation.done}/${translation.total}`} systemImage="character.book.closed">
                      <Button
                        title={translation.mode === "translated" ? "显示原文" : "显示译文"}
                        systemImage="arrow.left.arrow.right"
                        action={() => translationSession.setMode(translation.mode === "translated" ? "original" : "translated")}
                      />
                      {translation.running ? (
                        <Button title="暂停翻译" systemImage="pause.fill" action={() => translationSession.pause()} />
                      ) : translation.done < translation.total ? (
                        <Button
                          title={translation.done ? "继续翻译" : "翻译小说"}
                          systemImage="play.fill"
                          action={() => {
                            translationSession.setMode("translated")
                            void translationSession.start()
                          }}
                        />
                      ) : translation.summaryStatus === "error" || translation.glossaryStatus === "error" ? (
                        <Button
                          title="重试译名、摘要与术语"
                          systemImage="arrow.clockwise"
                          action={() => void translationSession.start([])}
                        />
                      ) : null}
                      {translation.failed > 0 ? (
                        <Menu title={`重试失败段落（${translation.failed}）`} systemImage="arrow.clockwise">
                          <Button
                            title="重试全部失败段落"
                            action={() => void translationSession.start(
                              Object.values(translation.blocks).filter((b) => b.status === "error").map((b) => b.id)
                            )}
                          />
                          {Object.values(translation.blocks).filter((b) => b.status === "error").slice(0, 20).map((block) => (
                            <Button key={block.id} title={`重试 ${block.id}`} action={() => void translationSession.retry(block.id)} />
                          ))}
                        </Menu>
                      ) : null}
                      {translation.message ? <Button title={translation.message} disabled action={() => {}} /> : null}
                    </Menu>
                  ) : null}
                  <Button
                    title="书签"
                    systemImage={markerPage !== null ? "book.pages.fill" : "book.pages"}
                    disabled={markerBusy}
                    action={handleToggleMarker}
                  />
            {Boolean(resolvedSeriesID) && (
              <Button
                title="系列"
                systemImage="books.vertical"
                action={() => requestPixivRoute(`novelSeries:${resolvedSeriesID}`)}
              />
            )}
            <Button
              title="分享"
              systemImage="square.and.arrow.up"
              action={shareNovel}
            />
            <Button
              title={downloadingEpub ? "导出中…" : "导出"}
              systemImage={downloadingEpub ? "square.and.arrow.down.fill" : "square.and.arrow.down"}
              disabled={downloadingEpub}
              action={handleNovelExportMenu}
            />
            <Divider />
            <Menu title="离线与目录" systemImage="arrow.down.circle">
              <Button
                title={hasOfflineEpisode(current.id) ? "更新离线缓存" : "保存到离线书库"}
                systemImage="arrow.down.circle"
                action={() => void handleSaveOffline()}
              />
              <Button
                title="移除离线缓存"
                systemImage="trash"
                role="destructive"
                action={() => void handleRemoveOffline()}
              />
              <Button
                title="目录与正文检索"
                systemImage="list.bullet.indent"
                action={() => {
                  triggerHaptic("light")
                  setShowOutlineSearch(true)
                }}
              />
            </Menu>
            <Button title="作品信息" systemImage="text.book.closed" action={() => setShowInfo(true)} />
            <Menu title="信息" systemImage="info.circle">
              <Button
                title={`作者：${current.user.name}`}
                action={() => Pasteboard.setString(current.user.name)}
              />
              <Button
                title={`UID：${current.user.id}`}
                action={() => Pasteboard.setString(String(current.user.id))}
              />
              <Button
                title={`标题：${current.title}`}
                action={() => Pasteboard.setString(current.title)}
              />
              <Button
                title={`NID：${current.id}`}
                action={() => Pasteboard.setString(String(current.id))}
              />
              {Boolean(resolvedSeriesID) && (
                <Button
                  title={`系列：${resolvedSeriesTitle || "未命名系列"}`}
                  action={() => Pasteboard.setString(resolvedSeriesTitle ?? "")}
                />
              )}
              {Boolean(resolvedSeriesID) && (
                <Button
                  title={`SID：${resolvedSeriesID}`}
                  action={() => Pasteboard.setString(String(resolvedSeriesID))}
                />
              )}
              {Boolean(current.page_count && current.page_count > 1) && (
                <Button
                  title={`页数：${current.page_count}页`}
                  action={() => Pasteboard.setString(`页数：${current.page_count}页`)}
                />
              )}
              {Boolean(current.text_length || text.length) && (
                <Button
                  title={`字数：${current.text_length || text.length}字`}
                  action={() => Pasteboard.setString(`字数：${current.text_length || text.length}字`)}
                />
              )}
            </Menu>
          </Menu>,
          ...(isFullScreenPad && !isAppleMusic && !hasFreedSlot
            ? []
            : [
                <AppNavigationLink value={`user:${current.user.id}`}>
                  <ZStack
                    matchedTransitionSource={
                      current.user?.id && getActiveZoomNamespace()
                        ? { id: `user:${current.user.id}`, namespace: getActiveZoomNamespace()! }
                        : undefined
                    }
                  >
                    <AvatarImage
                      url={current.user.profile_image_urls?.medium ?? null}
                      size={28}
                    />
                  </ZStack>
                </AppNavigationLink>,
              ]),
        ],
      }
    })()}
    >
      <VStack
        alignment="leading"
        spacing={12}
        frame={{ maxWidth: "infinity" }}
        scrollTargetLayout={true}
      >
        <VStack key="novel-header-content" frame={{ height: 1 }} />

        {offlineReading ? (
          <HStack
            key="novel-offline-banner"
            spacing={6}
            alignment="center"
            padding={{ horizontal: 12, vertical: 6 }}
            background="secondarySystemFill"
            clipShape={{ type: "capsule", style: "continuous" }}
          >
            <Image systemName="wifi.slash" font="caption2" foregroundStyle="systemOrange" />
            <Text font="caption2" foregroundStyle="secondaryLabel">
              离线阅读中（使用本地缓存正文，不含网络图片）
            </Text>
          </HStack>
        ) : null}
        {!readingBody ? (
          <VStack
            key="novel-overview-card"
            alignment="leading"
            spacing={12}
            padding={{ horizontal: 12, top: 8 }}
            frame={{ maxWidth: "infinity" }}
          >
            {/* 顶部封面、标题、作者与核心统计卡片 */}
            <VStack
              alignment="leading"
              spacing={10}
              padding={14}
              glassEffect={appGlass({ type: "rect", cornerRadius: 16 })}
              frame={{ maxWidth: "infinity" }}
            >
              <HStack alignment="top" spacing={12} frame={{ maxWidth: "infinity" }}>
                {coverUrl ? (
                  <CachedImage
                    url={coverUrl}
                    aspectRatioValue={0.72}
                    cornerRadius={10}
                    contentMode="fill"
                    frame={{ width: 88, height: 122 }}
                  />
                ) : null}
                <VStack alignment="leading" spacing={6} frame={{ maxWidth: "infinity" }}>
                  <Text font="title3" fontWeight="bold">
                    {displayedTitle}
                  </Text>
                  {translatedMode && translation?.translatedTitle && translation.translatedTitle !== current.title ? (
                    <Text font="caption" foregroundStyle="secondaryLabel" lineLimit={2}>
                      {current.title}
                    </Text>
                  ) : null}
                  {current.user?.id ? (
                    <AppNavigationLink value={`user:${current.user.id}`}>
                      <HStack spacing={6} alignment="center">
                        <AvatarImage
                          url={current.user.profile_image_urls?.medium ?? null}
                          size={22}
                        />
                        <Text font="subheadline" foregroundStyle="secondaryLabel" lineLimit={1}>
                          {current.user.name}
                        </Text>
                      </HStack>
                    </AppNavigationLink>
                  ) : null}
                  {Boolean(resolvedSeriesID) ? (
                    <Button
                      buttonStyle="plain"
                      action={() => {
                        triggerHaptic("light")
                        void requestPixivRoute(`novelSeries:${resolvedSeriesID}`)
                      }}
                    >
                      <HStack
                        spacing={5}
                        alignment="center"
                        padding={{ horizontal: 8, vertical: 4 }}
                        background="secondarySystemFill"
                        clipShape={{ type: "capsule", style: "continuous" }}
                      >
                        <Image systemName="books.vertical" font="caption2" foregroundStyle={appThemeColor("systemBlue")} />
                        <Text font="caption" foregroundStyle={appThemeColor("systemBlue")} lineLimit={1}>
                          {`${resolvedSeriesTitle || "查看系列"}${resolvedEpisodeNumber ? ` · 第 ${resolvedEpisodeNumber} 话` : ""}`}
                        </Text>
                      </HStack>
                    </Button>
                  ) : null}
                </VStack>
              </HStack>

              <HStack spacing={10} alignment="center" frame={{ maxWidth: "infinity" }}>
                {Boolean(current.text_length || text.length) ? (
                  <HStack spacing={3}>
                    <Image systemName="character.cursor.ibeam" font="caption" foregroundStyle="secondaryLabel" />
                    <Text font="caption" foregroundStyle="secondaryLabel">
                      {formatWordCount(current.text_length || text.length)}
                    </Text>
                  </HStack>
                ) : null}
                {Boolean(current.page_count && current.page_count > 1) ? (
                  <Text font="caption" foregroundStyle="secondaryLabel">
                    {`${current.page_count} 页`}
                  </Text>
                ) : null}
                <HStack spacing={3}>
                  <Image systemName="eye" font="caption" foregroundStyle="secondaryLabel" />
                  <Text font="caption" foregroundStyle="secondaryLabel">
                    {formatNumber(current.total_view)}
                  </Text>
                </HStack>
                <HStack spacing={3}>
                  <Image systemName="heart" font="caption" foregroundStyle="secondaryLabel" />
                  <Text font="caption" foregroundStyle="secondaryLabel">
                    {formatNumber(current.total_bookmarks)}
                  </Text>
                </HStack>
                <Spacer />
                {current.create_date ? (
                  <Text font="caption" foregroundStyle="secondaryLabel">
                    {formatDate(current.create_date)}
                  </Text>
                ) : null}
              </HStack>

              {/* 显著阅读与翻译快捷入口 */}
              <HStack spacing={8} frame={{ maxWidth: "infinity" }}>
                <Button
                  title={
                    lastRecordedChunkRef.current || currentPage > 1 || (markerPage != null && markerPage > 1)
                      ? `继续阅读${currentPage > 1 ? ` · 第 ${currentPage} 页` : ""}`
                      : "开始阅读"
                  }
                  systemImage="book.fill"
                  buttonStyle="borderedProminent"
                  disabled={!text}
                  action={() => {
                    triggerHaptic("light")
                    setReadingBody(true)
                  }}
                />
                {immersiveReaderEnabled || isSplitViewActive ? (
                  <Button
                    title="沉浸阅读"
                    systemImage="arrow.up.left.and.arrow.down.right"
                    buttonStyle="bordered"
                    disabled={!text}
                    action={() => {
                      triggerHaptic("light")
                      setShowImmersiveReader(true)
                    }}
                  />
                ) : null}
                {text && translationSession && translation ? (
                  translation.running ? (
                    <Button
                      title="暂停翻译"
                      systemImage="pause.fill"
                      buttonStyle="bordered"
                      action={() => {
                        triggerHaptic("light")
                        translationSession.pause()
                      }}
                    />
                  ) : translation.done < translation.total ? (
                    <Button
                      title={translation.done > 0 ? "继续翻译" : "翻译小说"}
                      systemImage="character.book.closed"
                      buttonStyle="bordered"
                      action={() => {
                        triggerHaptic("light")
                        translationSession.setMode("translated")
                        void translationSession.start()
                      }}
                    />
                  ) : (
                    <Button
                      title={translation.mode === "translated" ? "看原文" : "看译文"}
                      systemImage="arrow.left.arrow.right"
                      buttonStyle="bordered"
                      action={() => {
                        triggerHaptic("light")
                        translationSession.setMode(translation.mode === "translated" ? "original" : "translated")
                      }}
                    />
                  )
                ) : null}
              </HStack>
            </VStack>

            {/* 显著翻译状态、译名/摘要/术语与一键翻译面板 */}
            {text && translationSession && translation ? (
              <NovelTranslationStatus session={translationSession} snapshot={translation} />
            ) : null}

            {/* 简介卡片 */}
            <VStack
              alignment="leading"
              spacing={8}
              padding={14}
              glassEffect={appGlass({ type: "rect", cornerRadius: 16 })}
              frame={{ maxWidth: "infinity" }}
            >
              <HStack spacing={6} alignment="center" frame={{ maxWidth: "infinity" }}>
                <Text font="subheadline" fontWeight="semibold" foregroundStyle="secondaryLabel">
                  简介
                </Text>
                {translatedMode && translation?.translatedCaption ? (
                  <Text
                    font="caption2"
                    foregroundStyle="tintColor"
                    padding={{ horizontal: 6, vertical: 2 }}
                    background="secondarySystemFill"
                    clipShape={{ type: "capsule", style: "continuous" }}
                  >
                    已翻译
                  </Text>
                ) : null}
                <Spacer />
                {Boolean(cleanedCaption) ? (
                  <Button
                    title="AI 翻译简介"
                    systemImage="sparkles"
                    buttonStyle="plain"
                    action={() => {
                      triggerHaptic("light")
                      setAIMode("caption")
                      setShowAISheet(true)
                    }}
                  />
                ) : null}
              </HStack>
              {displayedCaption ? (
                <ExpandableIntroduction text={displayedCaption} />
              ) : (
                <Text font="footnote" foregroundStyle="secondaryLabel">
                  （暂无简介）
                </Text>
              )}
            </VStack>

            {/* 标签与完整作品信息入口 */}
            {Array.isArray(current.tags) && current.tags.length > 0 ? (
              <FlowLayout spacing={6}>
                {current.tags.map((tag) => (
                  <TagChip
                    key={tag.name}
                    tag={tag}
                    onTap={() => void requestPixivRoute(`tag:${tag.name}:novel`)}
                  />
                ))}
              </FlowLayout>
            ) : null}

            {!text ? (
              <VStack key="novel-text-empty" padding={{ horizontal: 4 }}>
                <Text font="footnote" foregroundStyle="secondaryLabel">
                  {textError ?? "（正文为空）"}
                </Text>
              </VStack>
            ) : null}

            <Button
              buttonStyle="plain"
              action={() => {
                triggerHaptic("light")
                setShowInfo(true)
              }}
            >
              <HStack
                spacing={6}
                alignment="center"
                padding={{ horizontal: 14, vertical: 10 }}
                glassEffect={appGlass({ type: "rect", cornerRadius: 14 })}
                frame={{ maxWidth: "infinity" }}
              >
                <Image systemName="text.book.closed" font="subheadline" foregroundStyle="secondaryLabel" />
                <Text font="subheadline" foregroundStyle="secondaryLabel">
                  查看完整作品信息、作者作品与相关推荐
                </Text>
                <Spacer />
                <Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" />
              </HStack>
            </Button>
          </VStack>
        ) : (
          <VStack key="novel-reader-body-section" alignment="leading" spacing={8} frame={{ maxWidth: "infinity" }}>
            <HStack
              spacing={8}
              alignment="center"
              padding={{ horizontal: 12, vertical: 6 }}
              frame={{ maxWidth: "infinity" }}
            >
              <Button
                title="返回简介与翻译"
                systemImage="chevron.left"
                buttonStyle="bordered"
                action={() => {
                  triggerHaptic("light")
                  setReadingBody(false)
                }}
              />
              <Spacer />
              {translationSession && translation ? (
                <Button
                  title={
                    translation.running
                      ? `翻译中 ${translation.done}/${translation.total}`
                      : translation.mode === "translated"
                        ? "译文 · 切原文"
                        : translation.done > 0
                          ? "原文 · 切译文"
                          : "翻译小说"
                  }
                  systemImage="character.book.closed"
                  buttonStyle="bordered"
                  action={() => {
                    triggerHaptic("light")
                    if (translation.running) {
                      translationSession.pause()
                    } else if (translation.mode === "translated") {
                      translationSession.setMode("original")
                    } else if (translation.done > 0) {
                      translationSession.setMode("translated")
                    } else {
                      translationSession.setMode("translated")
                      void translationSession.start()
                    }
                  }}
                />
              ) : null}
            </HStack>
            {text ? (
              <NovelReaderView
                novelId={current.id}
                text={text}
                readingAnchor={readerAnchorRef.current ?? (initialProgress ? anchorFromProgress(initialProgress) : null)}
                controllerSink={readerControllerRef}
                translation={translation}
                title={current.title}
                markerPage={markerPage}
                currentPage={currentPage}
                textEmbeddedImages={textEmbeddedImages}
                ambientEnabled={ambientEnabled}
                ambientPalette={ambientPalette}
                ambientAlgorithm={ambientAlgorithm}
                onJumpToPage={handlePageChange}
                onReady={handleReaderReady}
                onProgressChange={(page, chunkId, detail) => {
                  if (page && page !== currentPageRef.current) {
                    setCurrentPage(page)
                  }
                  if (chunkId) {
                    lastRecordedChunkRef.current = chunkId
                    const index = chunkIndexOf(chunkId)
                    const sourceText = index >= 0
                      ? (chunksForReader[index].type === "chapter"
                          ? chunksForReader[index].title ?? ""
                          : chunksForReader[index].text ?? "")
                      : ""
                    // 段内偏移与文本锚点：正文或排版变化后仍能回到同一处
                    const anchor = anchorFromReaderMessage(
                      { novelId: novelID, page, chunkId, offset: detail?.offset, quote: detail?.quote,
                        chunkIndex: index >= 0 ? index : undefined },
                      sourceText,
                      detailContentVersionRef.current,
                      novelID
                    )
                    if (anchor) {
                      readerAnchorRef.current = anchor
                      recordNovelProgress(novelID, page, chunkId, false, {
                        contentVersion: anchor.contentVersion,
                        offset: anchor.offset,
                        quote: anchor.quote,
                        chunkIndex: anchor.chunkIndex,
                      })
                    }
                  }
                }}
              />
            ) : (
              <VStack key="novel-text-empty" padding={{ horizontal: 8 }}>
                <Text font="footnote" foregroundStyle="secondaryLabel">
                  {textError ?? "（正文为空）"}
                </Text>
              </VStack>
            )}
          </VStack>
        )}

        {/* 话数翻页器 */}
        <VStack key="novel-series-pager">
          <SeriesEpisodePager
            workID={current.id}
            seriesID={resolvedSeriesID}
            seriesTitle={resolvedSeriesTitle}
            kind="novel"
            seriesPrev={current.series_prev}
            seriesNext={current.series_next}
            episodeNumber={resolvedEpisodeNumber}
          />
        </VStack>

        <VStack frame={{ height: 64 + bottomOverlayInset }} />
      </VStack>

      <VStack
        sheet={{
          isPresented: showInfo,
          onChanged: setShowInfo,
          content: showInfo ? (
            <NovelInfoSheet
              novel={current}
              displayedTitle={displayedTitle}
              displayedCaption={displayedCaption}
              textLength={current.text_length ?? text?.length ?? 0}
              seriesID={resolvedSeriesID}
              seriesTitle={resolvedSeriesTitle}
              coverUrl={coverUrl}
              readerReady={readerReady}
              translationStatus={text && translationSession && translation
                ? <NovelTranslationStatus session={translationSession} snapshot={translation} />
                : undefined}
              onClose={() => setShowInfo(false)}
              onNavigateAway={() => setShowInfo(false)}
              onOpenComments={() => {
                setShowInfo(false)
                setTimeout(() => setShowComments(true), 320)
              }}
              onFollowSuccess={() => {
                if (!loadSettings().showRelatedUsersOnFollow) return
                setShowInfo(false)
                setTimeout(() => setShowRelatedUsers(true), 320)
              }}
            />
          ) : <VStack />,
        }}
      />
      <VStack
        sheet={{
          content: (
            <NovelTypographySheet onClose={() => setShowTypographySheet(false)} />
          ),
          isPresented: showTypographySheet,
          onChanged: setShowTypographySheet,
        }}
      />
      <VStack
        sheet={{
          content: (
            <CommentsSheet
              novelID={current.id}
              totalComments={current.total_comments}
              onClose={() => setShowComments(false)}
              onCommentAdded={() => {
                setNovel((prev) =>
                  prev ? { ...prev, total_comments: (prev.total_comments ?? 0) + 1 } : prev
                )
              }}
            />
          ),
          isPresented: showComments,
          onChanged: setShowComments,
        }}
      />
      <VStack
        sheet={{
          content: (
            <NovelAISheet
              key={current.id}
              novel={current}
              fullText={text}
              currentPage={currentPage}
              totalPages={totalPages}
              mode={aiMode}
              isPresented={showAISheet}
              onChanged={setShowAISheet}
            />
          ),
          isPresented: showAISheet,
          onChanged: setShowAISheet,
        }}
      />
      <VStack
        sheet={{
          content: (
            <BookmarkDetailSheet
              item={current}
              bookmarked={bookmarked}
              loadDetail={(token) => novelBookmarkDetail(current.id, token)}
              loadTags={(restrict, token) =>
                novelBookmarkTags(restrict, token)
              }
              save={(restrict, tags, token) =>
                addNovelBookmark(current.id, restrict, token, tags)
              }
              onSaved={() => {
                setBookmarked(true)
                updateNovelHistoryBookmark(current.id, true)
              }}
              onClose={() => setShowBookmarkDetail(false)}
            />
          ),
          isPresented: showBookmarkDetail,
          onChanged: setShowBookmarkDetail,
        }}
      />
      <VStack
        sheet={{
          content: (
            <RelatedUsersSheet
              seedUserID={current.user.id}
              seedUserName={current.user.name}
              onClose={() => setShowRelatedUsers(false)}
            />
          ),
          isPresented: showRelatedUsers,
          onChanged: setShowRelatedUsers,
        }}
      />
      <VStack
        sheet={{
          content: (
            <NovelOutlineSearchSheet
              title={current.title}
              chunks={chunksForReader}
              translation={translation}
              currentChunkId={lastRecordedChunkRef.current}
              currentPage={currentPage}
              markerPage={markerPage}
              onPageJump={handlePageChange}
              onJump={handleOutlineSearchJump}
              onReturn={handleReturnToOutline}
              canReturn={canReturnToOutline}
              onClose={() => setShowOutlineSearch(false)}
            />
          ),
          isPresented: showOutlineSearch,
          onChanged: setShowOutlineSearch,
        }}
      />
      <VStack
        fullScreenCover={{
          content: (
            <NovelImmersiveReaderView
              novelId={current.id}
              title={current.title}
              caption={cleanedCaption}
              coverUrl={coverUrl}
              text={text ?? ""}
              textEmbeddedImages={textEmbeddedImages}
              markerPage={markerPage}
              currentPage={currentPage}
              initialChunkId={lastRecordedChunkRef.current ?? undefined}
              initialAnchor={
                readerAnchorRef.current
                  ? {
                      chunkId: readerAnchorRef.current.chunkId ?? null,
                      page: readerAnchorRef.current.page,
                      offset: readerAnchorRef.current.offset,
                      quote: readerAnchorRef.current.quote,
                    }
                  : initialProgress
                    ? (() => {
                        const anchor = anchorFromProgress(initialProgress)
                        return {
                          chunkId: anchor.chunkId ?? null,
                          page: anchor.page,
                          offset: anchor.offset,
                          quote: anchor.quote,
                        }
                      })()
                    : null
              }
              seriesID={resolvedSeriesID}
              seriesTitle={resolvedSeriesTitle}
              seriesPrev={current.series_prev}
              seriesNext={current.series_next}
              episodeNumber={resolvedEpisodeNumber}
              onClose={(lastChunkId, page, finalNovelId) => {
                setShowImmersiveReader(false)
                if (finalNovelId && finalNovelId !== current.id) {
                  requestPixivRoute(`novel:${finalNovelId}`)
                  return
                }
                if (page && page !== currentPageRef.current) {
                  setCurrentPage(page)
                }
                if (lastChunkId) {
                  lastRecordedChunkRef.current = lastChunkId
                  performScrollRestoration(lastChunkId, true)
                }
              }}
              onToggleMarker={handleToggleMarker}
              onToggleMarkerAtPage={handleToggleSpecificPageMarker}
              onJumpToPage={handlePageChange}
              onNavigateNovel={(nextId) => {
                setShowImmersiveReader(false)
                requestPixivRoute(`novel:${nextId}`)
              }}
              onNavigateSeries={(seriesId) => {
                setShowImmersiveReader(false)
                requestPixivRoute(`novelSeries:${seriesId}`)
              }}
            />
          ),
          isPresented:
            (immersiveReaderEnabled || isSplitViewActive) && showImmersiveReader && Boolean(text),
          onChanged: setShowImmersiveReader,
        }}
      />
    </ScrollView>
          )
        }}
      </ScrollViewReader>
      {renderFloatingActionLayer()}
    </ZStack>
  )
}
