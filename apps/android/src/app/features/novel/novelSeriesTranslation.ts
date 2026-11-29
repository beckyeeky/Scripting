import { cleanHtmlCaption } from "../../../../../../Pix-Scripting/src/api/aiService"
import { nextNovelSeries, novelSeries, novelViewerData } from "../../../../../../Pix-Scripting/src/api/pixiv"
import { session } from "../../../../../../Pix-Scripting/src/api/session"
import { isCustomAIConfigured } from "../../../../../../Pix-Scripting/src/store/customAI"
import { pixivDataPath, resolveEffectiveUID } from "../../../../../../Pix-Scripting/src/store/dataDirectory"
import { novelTranslationExportIssue } from "../../../../../../Pix-Scripting/src/store/novelExport"
import {
  loadNovelReaderSettings,
  NOVEL_TRANSLATION_TARGETS,
  type NovelTranslationTargetLanguage,
} from "../../../../../../Pix-Scripting/src/store/novelReaderSettings"
import {
  CACHE_WRITE_WARNING,
  getNovelTranslationSession,
  novelTranslationModelIdentity,
  type NovelTranslationSession,
} from "../../../../../../Pix-Scripting/src/store/novelTranslation"
import { recoverFile, writeTextSafely } from "../../../../../../Pix-Scripting/src/store/safeFile"
import type { PixivNovel } from "../../../../../../Pix-Scripting/src/types"
import { extractTranslatableBlocks, parseNovelToChunks } from "./novelHtmlBuilder"

interface EpisodeProgress {
  id: number
  number: number
  title: string
  status: "pending" | "done" | "failed"
  error?: string
}

interface SeriesProgress {
  version: 1
  language: NovelTranslationTargetLanguage
  model: string
  episodes: EpisodeProgress[]
}

export interface SeriesTranslationView {
  progress: SeriesProgress | null
  status: string | null
  running: boolean
}

export function seriesTranslationLanguageLabel(language: NovelTranslationTargetLanguage): string {
  return NOVEL_TRANSLATION_TARGETS.find((target) => target.id === language)?.label ?? language
}

let activeJob: NovelSeriesTranslation | null = null

export function pauseActiveNovelSeriesTranslation(): void {
  activeJob?.pause()
}

export class NovelSeriesTranslation {
  private progress: SeriesProgress | null = null
  private status: string | null = null
  private stopped = false
  private current: NovelTranslationSession | null = null
  private listener: ((view: SeriesTranslationView) => void) | null = null

  constructor(private readonly seriesId: number, private readonly uid: string) {}

  private path(): string {
    return pixivDataPath("NovelSeriesTranslation", "users", this.uid, `${this.seriesId}.json`)
  }

  attach(listener: (view: SeriesTranslationView) => void): () => void {
    this.listener = listener
    try {
      const path = this.path()
      recoverFile(path)
      if (FileManager.existsSync(path)) {
        const saved = JSON.parse(FileManager.readAsStringSync(path, "utf-8")) as SeriesProgress
        if (saved?.version !== 1 || !Array.isArray(saved.episodes) ||
          !NOVEL_TRANSLATION_TARGETS.some((target) => target.id === saved.language)) {
          throw new Error("无效的系列进度")
        }
        this.progress = saved
      }
    } catch {
      this.status = "无法读取系列翻译进度，可重新检查已保存的译文"
    }
    this.publish()
    return () => {
      this.listener = null
      this.pause()
    }
  }

  private publish(): void {
    this.listener?.({ progress: this.progress, status: this.status, running: activeJob === this })
  }

  private save(progress: SeriesProgress): void {
    try {
      writeTextSafely(this.path(), JSON.stringify(progress))
    } catch {
      throw new Error("无法保存系列翻译进度")
    }
    this.progress = progress
    this.publish()
  }

  private isStopped(): boolean {
    return this.stopped || resolveEffectiveUID() !== this.uid
  }

  pause(): void {
    if (activeJob !== this || this.stopped) return
    this.stopped = true
    this.current?.pause()
    this.status = "正在暂停系列翻译…"
    this.publish()
  }

  async run(
    action: "start" | "resume" | "retry",
    confirm: (count: number, language: NovelTranslationTargetLanguage) => Promise<boolean>,
  ): Promise<void> {
    if (activeJob === this || resolveEffectiveUID() !== this.uid) return
    if (activeJob) throw new Error("已有小说系列正在翻译")
    if (!isCustomAIConfigured()) throw new Error("请先在设置中配置文本模型")

    const previous = this.progress
    const language = action === "start" || !previous
      ? loadNovelReaderSettings().translationTargetLanguage
      : previous.language
    const model = novelTranslationModelIdentity(language)
    const continuing = action !== "start" && previous?.model === model
    activeJob = this
    this.stopped = false
    this.status = "正在读取完整目录…"
    this.publish()

    try {
      const novels = new Map<number, PixivNovel>()
      const cursors = new Set<string>()
      let page = await session.call((token) => novelSeries(this.seriesId, token))
      while (!this.isStopped()) {
        if (!Array.isArray(page?.novels)) throw new Error("无法读取完整目录，请重试")
        for (const novel of page.novels) {
          if (!novels.has(novel.id)) novels.set(novel.id, novel)
        }
        const cursor = page.next_url
        if (!cursor) break
        if (cursors.has(cursor)) throw new Error("目录分页重复，请重试")
        cursors.add(cursor)
        page = await session.call((token) => nextNovelSeries(cursor, token))
      }
      if (this.isStopped()) return
      if (novels.size === 0) throw new Error("该系列暂无可翻译的章节")
      const episodeOrder = (novel: PixivNovel) => novel.episode_number ?? novel.series?.series_order
      const ordered = [...novels.values()].sort((a, b) =>
        (episodeOrder(a) ?? a.id) - (episodeOrder(b) ?? b.id),
      )
      const saved = new Map(continuing ? previous.episodes.map((episode) => [episode.id, episode]) : [])
      const episodes: EpisodeProgress[] = ordered.map((novel, index) => ({
        id: novel.id,
        number: episodeOrder(novel) ?? index + 1,
        title: novel.title,
        status: saved.get(novel.id)?.status ?? "pending",
        error: saved.get(novel.id)?.error,
      }))
      const needsConfirmation = !continuing || episodes.some((episode) => !saved.has(episode.id))
      if (needsConfirmation && !await confirm(episodes.length, language)) return
      if (this.isStopped()) return
      this.save({ version: 1, language, model, episodes: [...episodes] })

      for (const [index, episode] of episodes.entries()) {
        if (this.isStopped()) break
        if (episode.status === "done" || (episode.status === "failed" && action !== "retry")) continue
        this.status = `正在处理第 ${episode.number} 话《${episode.title}》`
        this.publish()
        let error: string | undefined
        try {
          const novel = novels.get(episode.id)!
          const viewer = await session.call((token) => novelViewerData(novel.id, token)).catch(() => null)
          if (this.isStopped()) break
          if (!viewer?.text?.trim()) {
            error = "无法获取章节正文，请检查网络和访问权限"
          } else {
            error = await this.translateEpisode(novel, viewer.text, language)
          }
        } catch {
          error = "章节翻译失败，请重试"
        } finally {
          this.current = null
        }
        if (this.isStopped()) break
        episodes[index] = { ...episode, status: error ? "failed" : "done", error }
        this.save({ version: 1, language, model, episodes: [...episodes] })
      }
    } finally {
      activeJob = null
      this.status = this.isStopped() && this.progress ? "系列翻译已暂停" : null
      this.publish()
    }
  }
  private async translateEpisode(
    novel: PixivNovel,
    text: string,
    language: NovelTranslationTargetLanguage,
  ): Promise<string | undefined> {
    const caption = cleanHtmlCaption(novel.caption)
    const translation = getNovelTranslationSession({
      novelId: novel.id,
      title: novel.title,
      caption,
      text,
      seriesId: this.seriesId,
      targetLanguage: language,
      blocks: extractTranslatableBlocks(parseNovelToChunks(text)),
    })
    const before = translation.getSnapshot()
    if (before.running) return "该话正在阅读器中翻译"
    if (!before.total) return "没有可翻译的正文"
    const issue = novelTranslationExportIssue(before, Boolean(caption))
    if (!issue && before.message !== CACHE_WRITE_WARNING) return undefined

    this.current = translation
    translation.setMode("translated")
    await translation.start()
    const after = translation.getSnapshot()
    return after.message === CACHE_WRITE_WARNING
      ? after.message
      : novelTranslationExportIssue(after, Boolean(caption)) ?? undefined
  }
}
