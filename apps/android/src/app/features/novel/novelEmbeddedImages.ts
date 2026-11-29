import type { PixivIllustration, TextEmbeddedImage } from "../../../../../../Pix-Scripting/src/types"

export const PIX_WEBVIEW_LOCAL_IMAGE_URL = "https://appassets.androidplatform.net/__pix_local_img__"

export function buildWebViewLocalImageUrl(filePath: string, retryToken = 0): string {
  if (!filePath) return ""
  if (
    filePath.startsWith("data:") ||
    filePath.startsWith(PIX_WEBVIEW_LOCAL_IMAGE_URL)
  ) {
    return filePath
  }
  const suffix = retryToken > 0 ? `&v=${retryToken}` : ""
  return `${PIX_WEBVIEW_LOCAL_IMAGE_URL}?p=${encodeURIComponent(filePath)}${suffix}`
}

function isPlainRecord(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function mergeEmbeddedMap(
  target: Record<string, TextEmbeddedImage>,
  source: unknown,
): void {
  if (!isPlainRecord(source)) return
  for (const [key, val] of Object.entries(source)) {
    if (val != null) {
      target[key] = val as TextEmbeddedImage
    }
  }
}

/**
 * 合并来自 novelViewerData 与 novelDetail 的内嵌插图字典，忽略空对象或数组。
 */
export function extractTextEmbeddedImages(
  viewer?: { textEmbeddedImages?: Record<string, TextEmbeddedImage> | null } | null,
  detail?: unknown,
): Record<string, TextEmbeddedImage> | undefined {
  const merged: Record<string, TextEmbeddedImage> = {}
  const det = detail as any
  mergeEmbeddedMap(merged, det?.text_embedded_images)
  mergeEmbeddedMap(merged, det?.textEmbeddedImages)
  mergeEmbeddedMap(merged, det?.embedded_images)
  mergeEmbeddedMap(merged, det?.images)
  mergeEmbeddedMap(merged, viewer?.textEmbeddedImages)
  return Object.keys(merged).length > 0 ? merged : undefined
}

export function findEmbeddedImageInfo(
  imageId: string | undefined,
  embeddedImages?: Record<string, TextEmbeddedImage> | null,
): any | null {
  if (!imageId || !isPlainRecord(embeddedImages)) return null
  const direct = embeddedImages[imageId]
  if (direct) return direct
  const numericKey = Number(imageId)
  if (Number.isFinite(numericKey)) {
    const byNum = (embeddedImages as any)[numericKey]
    if (byNum) return byNum
  }
  const target = String(imageId)
  for (const item of Object.values(embeddedImages)) {
    const rec = item as any
    if (!rec) continue
    const candidateId = rec.novelImageId ?? rec.novel_image_id ?? rec.id
    if (candidateId != null && String(candidateId) === target) {
      return rec
    }
  }
  return null
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim())
}

function pushUniqueUrl(list: string[], seen: Set<string>, candidate: unknown): void {
  if (!isHttpUrl(candidate)) return
  const normalized = candidate.trim()
  if (!seen.has(normalized)) {
    seen.add(normalized)
    list.push(normalized)
  }
}

export function collectUploadedImageCandidateUrls(
  chunk: { info?: any; imageId?: string },
  embeddedImages?: Record<string, TextEmbeddedImage> | null,
): string[] {
  const urls: string[] = []
  const seen = new Set<string>()
  const sources = [
    chunk.info,
    findEmbeddedImageInfo(chunk.imageId, embeddedImages),
  ]

  for (const src of sources) {
    if (!src) continue
    if (typeof src === "string") {
      pushUniqueUrl(urls, seen, src)
      continue
    }
    const u = src.urls
    if (u && typeof u === "object") {
      pushUniqueUrl(urls, seen, u["1200x1200"])
      pushUniqueUrl(urls, seen, u.original)
      pushUniqueUrl(urls, seen, u["480mw"])
      pushUniqueUrl(urls, seen, u.large)
      pushUniqueUrl(urls, seen, u.medium)
      pushUniqueUrl(urls, seen, u["240mw"])
      pushUniqueUrl(urls, seen, u["128x128"])
      pushUniqueUrl(urls, seen, u.url)
    }
    pushUniqueUrl(urls, seen, src.url)
    pushUniqueUrl(urls, seen, src.imageUrl)
    pushUniqueUrl(urls, seen, src.image_url)
  }

  return urls
}

export function collectPixivIllustCandidateUrls(
  illust: PixivIllustration | null | undefined,
  pageIdx: number,
  imageUrlOfFn: (
    illust: any,
    pageIndex: number,
    quality: "medium" | "large" | "original",
  ) => string | null,
): string[] {
  if (!illust) return []
  const urls: string[] = []
  const seen = new Set<string>()
  pushUniqueUrl(urls, seen, imageUrlOfFn(illust, pageIdx, "large"))
  pushUniqueUrl(urls, seen, imageUrlOfFn(illust, pageIdx, "medium"))
  pushUniqueUrl(urls, seen, imageUrlOfFn(illust, pageIdx, "original"))
  if (pageIdx === 0) {
    pushUniqueUrl(urls, seen, illust.image_urls?.square_medium)
  } else {
    pushUniqueUrl(urls, seen, illust.meta_pages?.[pageIdx]?.image_urls?.square_medium)
  }
  return urls
}

export interface ResolveNovelImageChunkInput {
  type: "uploadedimage" | "pixivimage"
  id: string
  imageId?: string
  info?: any
  illustId?: number
  page?: number
}

export type ResolveNovelImageResult =
  | {
      ok: true
      filePath: string
      url: string
      candidateUrls: string[]
      title?: string
      author?: string
      illustId?: number
    }
  | {
      ok: false
      code: string
      reason: string
      candidateUrls: string[]
    }

export async function resolveAndDownloadNovelImage(input: {
  chunk: ResolveNovelImageChunkInput
  embeddedImages?: Record<string, TextEmbeddedImage> | null
  ensureEmbeddedImages?: () => Promise<Record<string, TextEmbeddedImage> | null | undefined>
  fetchIllustDetail?: (illustId: number) => Promise<PixivIllustration | null | undefined>
  imageUrlOf: (
    illust: any,
    pageIndex: number,
    quality: "medium" | "large" | "original",
  ) => string | null
  loadImage: (url: string, priority?: number) => Promise<string | null>
  evictCachedUrl?: (url: string) => void
  forceRefresh?: boolean
  priority?: number
}): Promise<ResolveNovelImageResult> {
  const { chunk, loadImage, evictCachedUrl, forceRefresh, priority = -1000 } = input

  if (chunk.type === "uploadedimage") {
    let embedded = input.embeddedImages ?? null
    let candidateUrls = collectUploadedImageCandidateUrls(chunk, embedded)
    if (candidateUrls.length === 0 && input.ensureEmbeddedImages) {
      try {
        const refreshed = await input.ensureEmbeddedImages()
        if (refreshed) {
          embedded = refreshed
          candidateUrls = collectUploadedImageCandidateUrls(chunk, embedded)
        }
      } catch {
        // Keep empty candidateUrls to report explicit failure
      }
    }
    if (candidateUrls.length === 0) {
      return {
        ok: false,
        code: "NOVEL_IMAGE_URL_MISSING",
        reason: "未获取到插图地址，点此重试",
        candidateUrls: [],
      }
    }
    if (forceRefresh && evictCachedUrl) {
      for (const u of candidateUrls) {
        try {
          evictCachedUrl(u)
        } catch {}
      }
    }
    for (const url of candidateUrls) {
      try {
        const filePath = await loadImage(url, priority)
        if (filePath) {
          return { ok: true, filePath, url, candidateUrls }
        }
      } catch {
        // Try next fallback URL
      }
    }
    return {
      ok: false,
      code: "NOVEL_IMAGE_DOWNLOAD_FAILED",
      reason: "插图加载失败，点此重试",
      candidateUrls,
    }
  }

  if (chunk.type === "pixivimage" && chunk.illustId) {
    let illust: PixivIllustration | null | undefined
    try {
      illust = await input.fetchIllustDetail?.(chunk.illustId)
    } catch {
      return {
        ok: false,
        code: "NOVEL_ILLUST_DETAIL_FAILED",
        reason: `插画 #${chunk.illustId} 信息获取失败，点此重试`,
        candidateUrls: [],
      }
    }
    if (!illust) {
      return {
        ok: false,
        code: "NOVEL_ILLUST_DETAIL_FAILED",
        reason: `插画 #${chunk.illustId} 信息不可用，点此重试`,
        candidateUrls: [],
      }
    }
    const pageIdx = Math.max(0, (chunk.page ?? 1) - 1)
    const candidateUrls = collectPixivIllustCandidateUrls(illust, pageIdx, input.imageUrlOf)
    if (candidateUrls.length === 0) {
      return {
        ok: false,
        code: "NOVEL_IMAGE_URL_MISSING",
        reason: `插画 #${chunk.illustId} 无可用地址，点此重试`,
        candidateUrls: [],
      }
    }
    if (forceRefresh && evictCachedUrl) {
      for (const u of candidateUrls) {
        try {
          evictCachedUrl(u)
        } catch {}
      }
    }
    const title = illust.title || `Pixiv 插画 #${chunk.illustId}`
    const author = illust.user?.name || ""
    for (const url of candidateUrls) {
      try {
        const filePath = await loadImage(url, priority)
        if (filePath) {
          return {
            ok: true,
            filePath,
            url,
            candidateUrls,
            title,
            author,
            illustId: chunk.illustId,
          }
        }
      } catch {
        // Try next fallback URL
      }
    }
    return {
      ok: false,
      code: "NOVEL_IMAGE_DOWNLOAD_FAILED",
      reason: `插画 #${chunk.illustId} 加载失败，点此重试`,
      candidateUrls,
    }
  }

  return {
    ok: false,
    code: "NOVEL_IMAGE_UNSUPPORTED",
    reason: "不支持的插图块，点此重试",
    candidateUrls: [],
  }
}
