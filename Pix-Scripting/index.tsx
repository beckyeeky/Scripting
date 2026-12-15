import { AppEvents, Navigation, Script, type ScenePhase } from "scripting"
import { RootView } from "./src/ui/appRoot"
import { PermissionGuidePresenter } from "./src/ui/components/PermissionGuideSheet"
import {
  bootstrapStorage,
  cleanupAppResources,
  flushAllCaches,
  seedIfRoute,
  startBackgroundServices,
} from "./src/bootstrap"
import { triggerFullResumeSync } from "./src/store/crossDeviceSync"
import {
  hasCompletedPermissionGuide,
  markPermissionGuideCompleted,
  requestAllScriptPermissions,
} from "./src/platform/permissions"
import { requestPixivRoute } from "./src/store/routeNavigation"
import { DownloadTaskManager } from "./src/downloader/downloadTaskManager"
import { discardNovelTranslationSessions, pauseAllNovelTranslations, resumeMinimizedNovelTranslations } from "./src/store/novelTranslation"
import { session } from "./src/api/session"
import { resolveEffectiveUID } from "./src/store/dataDirectory"
import { onCustomAIConfigChanged } from "./src/store/customAI"

async function main() {
  let appStarted = false
  let stopAuth: (() => void) | undefined
  let stopAI: (() => void) | undefined
  let sceneListener: ((phase: ScenePhase) => void) | undefined
  try {
    const completedGuide = hasCompletedPermissionGuide()
    console.log("[Boot] hasCompletedPermissionGuide:", completedGuide)
    if (!completedGuide) {
      const agreed = await Navigation.present<boolean>({
        element: <PermissionGuidePresenter />,
        modalPresentationStyle: "fullScreen",
        modalTransitionStyle: "crossDissolve",
      })
      console.log("[Boot] permission guide result:", agreed)
      if (agreed !== true) {
        return
      }

      const granted = await requestAllScriptPermissions()
      if (granted.includes("fileSystem")) {
        markPermissionGuideCompleted()
      } else {
        try {
          await Dialog.alert({
            title: "文件权限未开启",
            message:
              "未获取到文件读写权限（若此前选择过「拒绝」，系统不会再次弹窗）。请前往 Scripting「设置 → 脚本权限 → Pix-Scripting」手动开启后重试。",
          })
        } catch {}
        return
      }
    }

    let translationUID = resolveEffectiveUID()
    stopAuth = session.onAuthChanged(() => {
      const nextUID = resolveEffectiveUID()
      if (nextUID !== translationUID) {
        translationUID = nextUID
        discardNovelTranslationSessions()
      }
    })
    stopAI = onCustomAIConfigChanged(() => discardNovelTranslationSessions())
    sceneListener = (phase: ScenePhase) => {
      if (phase === "background") pauseAllNovelTranslations()
      else if (phase === "active" && !Script.isMinimized()) {
        resumeMinimizedNovelTranslations()
        triggerFullResumeSync()
      }
    }
    AppEvents.scenePhase.addListener(sceneListener)
    const startupRoute =
      (Script.queryParameters?.route as string | undefined) ||
      (Script.widgetParameter
        ? (Script.widgetParameter.includes(":") ? Script.widgetParameter : `illust:${Script.widgetParameter}`)
        : null)

    Script.onResume((details) => {
      if (details.resumeFromMinimized) resumeMinimizedNovelTranslations()
      const resumeRoute =
        (details.queryParameters?.route as string | undefined) ||
        (details.widgetParameter
          ? (details.widgetParameter.includes(":") ? details.widgetParameter : `illust:${details.widgetParameter}`)
          : null)
      if (resumeRoute && typeof resumeRoute === "string") {
        seedIfRoute(resumeRoute)
        requestPixivRoute(resumeRoute)
      }
      try {
        DownloadTaskManager.checkPendingSignals()
      } catch {}
      triggerFullResumeSync()
    })
    Script.onMinimize(() => {
      pauseAllNovelTranslations()
      flushAllCaches()
    })

    if (startupRoute && typeof startupRoute === "string") {
      seedIfRoute(startupRoute)
      requestPixivRoute(startupRoute)
    }
    await bootstrapStorage()
    startBackgroundServices()
    appStarted = true

    Script.enableMinimize()

    await Navigation.present({
      element: <RootView />,
      modalPresentationStyle: "fullScreen",
    })
  } catch (e: any) {
    console.error("Main app runtime error:", e)
    try {
      await console.present()
    } catch {}
  } finally {
    stopAuth?.()
    stopAI?.()
    if (sceneListener) AppEvents.scenePhase.removeListener(sceneListener)
    if (appStarted) {
      cleanupAppResources()
    }
    Script.exit()
  }
}

main()
