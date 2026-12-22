import { pauseDownloads } from "./cache/DownloadQueue";
import { checkIn, completed, dayKey, failureReason, readDaily, recordEvent } from "./auth/daily";
import { isRouteUnreachableError, stripTransportPrefix } from "./auth/errors";
import { clearHomeFeeds } from "./cache/homeFeed";
import { initializeProgress } from "./reading/progress";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  HashRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";

import type { LoginResult, Session } from "./auth/session";
import { clearSession, isAccountSession, loadSession, saveSession } from "./auth/session";
import { clearFavoriteIds } from "./cache/favoriteIds";
import Loading from "./components/Loading";
import SideNav from "./components/SideNav";
import StartupSplash from "./components/StartupSplash";
import { ToastProvider, useToast } from "./components/Toast";
import type { OpenHomeComic } from "./components/HomeSearchPanel";
import { favoriteFeedRevision } from "./hooks/useAlbumFeed";
import HomePage from "./pages/HomePage";
import {
  createReadingWorkFromChapters,
  normalizeReadingWork,
} from "./reading/navigation";
import type { ChapterNavItem, ReadingSource, ReadingTarget, ReadingWork } from "./reading/navigation";
import { clearFavoriteRecommendationProfile } from "./recommend/favoriteRecommend";
import { readStorage, writeStorage } from "./utils/storage";
import { savedPassword } from "./auth/secrets";
import {
  FOREGROUND_RECOVER_EVENT,
  installNetworkRecoveryScheduler,
  NETWORK_RECOVERED_EVENT,
} from "./platform/networkRecovery";

const ComicDetailPage = lazy(() => import("./pages/ComicDetailPage"));
const ReadingPage = lazy(() => import("./pages/ReadingPage"));
const LoginPage = lazy(() => import("./pages/LoginPage"));
const FavoritesPage = lazy(() => import("./pages/FavoritesPage"));
const FollowingPage = lazy(() => import("./pages/FollowingPage"));
const CachedPage = lazy(() => import("./pages/CachedPage"));
const DailyPage = lazy(() => import("./pages/DailyPage"));
const ReadingHeatmapPage = lazy(() => import("./pages/ReadingHeatmapPage"));
const HistoryPage = lazy(() => import("./pages/HistoryPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));
const SharedListsPage = lazy(() => import("./pages/SharedListsPage"));

type HomeSub =
  | "home"
  | "favorites"
  | "following"
  | "cached"
  | "daily"
  | "heatmap"
  | "history"
  | "shared"
  | "settings";

type ReadingState = {
  work?: ReadingWork;
  chapterTitle?: string;
  chapters?: ChapterNavItem[];
  startPage?: number;
  homeSub?: HomeSub;
  fromPath?: string;
  returnTo?: {
    path: string;
    fromPath?: string;
    historyBack?: boolean;
  };
  source?: ReadingSource;
};

function buildReadingPath(aid: string, chapterId: string, chapterTitle?: string) {
  const params = new URLSearchParams();
  if (chapterTitle) params.set("ct", chapterTitle);
  const qs = params.toString();
  return qs ? `/reading/${aid}/${chapterId}?${qs}` : `/reading/${aid}/${chapterId}`;
}

function normalizeHomeSub(value?: string): HomeSub {
  switch (value) {
    case "favorites":
    case "following":
    case "cached":
    case "daily":
    case "heatmap":
    case "history":
    case "shared":
    case "settings":
    case "home":
      return value;
    default:
      return "home";
  }
}

function homeTitle(sub: HomeSub) {
  switch (sub) {
    case "favorites":
      return "在线收藏";
    case "following":
      return "作者关注";
    case "cached":
      return "下载管理";
    case "daily":
      return "签到";
    case "heatmap":
      return "阅读热力图";
    case "history":
      return "浏览记录";
    case "shared":
      return "他人分享";
    case "settings":
      return "设置";
    default:
      return "首页";
  }
}

const MAX_SILENT_LOGIN = 3;
const SILENT_LOGIN_COOLDOWN_MS = 30_000;
const SILENT_LOGIN_WINDOW_MS = 2 * 60 * 1000;
const AUTH_EXPIRED_TOAST_INTERVAL_MS = 15_000;
/**
 * 单次自动登录的等待上限。
 *
 * 这里必须比原生侧更宽：`login` 会按 `api_base_candidates()` 逐个试域名，
 * 每个域名都可能等到连接超时（原生侧整体预算 20 秒，见 lib.rs）。以前只等
 * 10 秒，超时又被当成「账号失效」清掉凭据，表现就是「开机进不去、要手动登」。
 */
const SILENT_LOGIN_TIMEOUT_MS = 25_000;

const SILENT_LOGIN_TIMEOUT_MESSAGE = "自动登录超时，请手动登录";

function credentialsRejected(message: string): boolean {
  if (/^(?:(?:ROUTE_UNREACHABLE|SUBMIT_UNKNOWN):\s*)?(?:request failed:|invalid json response|HTTP(?:_STATUS=| )5\d\d\b)/i.test(message)) return false;
  return /(?:用户名|用戶名|使用者名稱|[帳账帐][號号]|帳戶|密码|密碼|帳密).{0,16}(?:错误|錯誤|不正确|不正確|不符|不存在|无效|無效)/.test(message)
    || /(?:invalid|incorrect|wrong)\s+(?:username|user name|password|credentials)|(?:username|user name|password|credentials)\s+(?:(?:is|are)\s+)?(?:invalid|incorrect|wrong)|(?:user|account)\s+(?:not found|does not exist)/i.test(message);
}

function withTimeout<T>(task: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    task.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function autoSignEnabled(): boolean {
  return readStorage("jm_auto_sign") === "1";
}

/**
 * Android draws the WebView under a transparent status bar, and the safe-area
 * padding on each page only pushes the *start* of the page down — scrolling
 * still runs the content through the bar icons. This strip is the missing
 * backdrop. Its height is the top inset itself, so it is 0px on desktop, and it
 * collapses on its own while the immersive reader hides the bars. The reader is
 * excluded because it is deliberately full-bleed.
 */
function StatusBarScrim() {
  const location = useLocation();
  if (location.pathname.startsWith("/reading/")) return null;
  return <div className="jm-status-scrim" aria-hidden="true" />;
}

function RequireSession(props: { session: Session | null; children: React.ReactElement }) {
  const location = useLocation();
  if (!props.session) {
    return <Navigate to="/login" replace state={{ from: location }} />;
  }
  return props.children;
}

function LoginRoute(props: { session: Session | null; onLoggedIn: (s: Session) => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  if (props.session) return <Navigate to="/home/home" replace />;

  const from = (
    location.state as
      | { from?: { pathname?: string; search?: string; hash?: string } }
      | null
  )?.from;
  const fromPath = from?.pathname
    ? `${from.pathname}${from.search ?? ""}${from.hash ?? ""}`
    : "";
  const target = fromPath && fromPath !== "/login" ? fromPath : "/home/home";

  return (
    <LoginPage
      onLoggedIn={(s) => {
        props.onLoggedIn(s);
        navigate(target, { replace: true });
      }}
    />
  );
}

function clearBackendSession(): void {
  void (async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("api_session_clear");
    } catch {
      // ignore
    }
  })();
}

function HomeLayout(props: {
  session: Session;
  onLogout: () => void;
  onAuthExpired: () => Promise<boolean>;
  ensureLogin: () => Promise<boolean>;
}) {
  const location = useLocation();
  const activeSub = normalizeHomeSub(location.pathname.split("/")[2]);
  const user = props.session.user;

  return (
    <div className="safe-area-top home-mobile-safe-bottom min-h-screen bg-zinc-100 p-4 text-zinc-900 sm:p-6">
      <div className="mx-auto flex w-full min-w-0 max-w-[900px] flex-col gap-4">
        <div className="hidden items-center justify-between rounded-lg border border-zinc-200 bg-white px-4 py-3 shadow-sm md:flex">
          <div className="flex flex-col">
            <div className="text-base font-semibold text-zinc-900">{homeTitle(activeSub)}</div>
            <div className="text-sm text-zinc-600">
              {user.username} · LV{user.level}
            </div>
          </div>
          <div className="rounded-pill bg-zinc-50 px-3 py-1.5 font-mono text-xs text-zinc-600">
            {Number(user.coin).toLocaleString()} coin
          </div>
        </div>

        <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-[220px_minmax(0,1fr)]">
          <div className="hidden md:block">
            <div className="sticky top-6">
              <SideNav
                variant="sidebar"
                user={{
                  username: user.username,
                  uid: user.uid,
                  level: user.level,
                  levelName: user.level_name,
                }}
              />
            </div>
          </div>

          <div className="min-w-0">
            <Suspense fallback={<Loading className="min-h-[45vh]" label="正在打开页面" />}>
              <Routes>
                <Route
                  path="home"
                  element={<HomeRoute session={props.session} onAuthExpired={props.onAuthExpired} onRequireLogin={props.onLogout} />}
                />
                <Route
                  path="favorites"
                  element={<FavoritesRoute session={props.session} onAuthExpired={props.onAuthExpired} />}
                />
                <Route path="following" element={<FollowingRoute session={props.session} onAuthExpired={props.onAuthExpired} />} />
                <Route
                  path="cached"
                  element={<CachedRoute session={props.session} />}
                />
                <Route
                  path="daily"
                  element={
                    <DailyPage
                      session={props.session}
                      onAuthExpired={props.onAuthExpired}
                      ensureLogin={props.ensureLogin}
                    />
                  }
                />
                <Route path="heatmap" element={<ReadingHeatmapPage />} />
                <Route path="shared" element={<SharedListsPage session={props.session} />} />
                <Route path="category_rank" element={<Navigate to="/home/home" replace />} />
                <Route
                  path="history"
                  element={<HistoryRoute session={props.session} onAuthExpired={props.onAuthExpired} />}
                />
                <Route path="stats" element={<Navigate to="/home/home" replace />} />
                <Route path="search" element={<LegacySearchRedirect />} />
                <Route
                  path="settings"
                  element={<SettingsPage session={props.session} onLogout={props.onLogout} />}
                />
                <Route path="" element={<Navigate to="home" replace />} />
              </Routes>
            </Suspense>
          </div>
        </div>
      </div>

      <div className="md:hidden">
        <SideNav variant="bottom" />
      </div>
    </div>
  );
}

function HomeRoute(props: { session: Session; onAuthExpired: () => Promise<boolean>; onRequireLogin: () => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const fromPath = `${location.pathname}${location.search}`;
  const fromSearch = new URLSearchParams(location.search).get("search") === "1";
  const openComic = useCallback<OpenHomeComic>(
    (aid, options) => navigate(`/detail/${aid}`, {
      replace: options?.replace,
      state: { fromPath: options?.fromPath ?? fromPath, historyBack: fromSearch && !options?.replace },
    }),
    [fromPath, fromSearch, navigate],
  );

  return <HomePage session={props.session} onAuthExpired={props.onAuthExpired} onRequireLogin={props.onRequireLogin} onOpenComic={openComic} />;
}

function FavoritesRoute(props: { session: Session; onAuthExpired: () => Promise<boolean> }) {
  const navigate = useNavigate();
  const location = useLocation();
  const fromPath = `${location.pathname}${location.search}`;
  const openComic = useCallback(
    (aid: string) => navigate(`/detail/${aid}`, { state: { fromPath } }),
    [fromPath, navigate],
  );
  const openReader = useCallback(
    (aid: string, chapterId: string, chapterTitle: string, chapters: ChapterNavItem[], startPage?: number) =>
      navigate(buildReadingPath(aid, chapterId, chapterTitle), {
        state: {
          work: createReadingWorkFromChapters(aid, chapters, "jm"),
          chapterTitle,
          chapters,
          startPage,
          homeSub: "favorites",
          fromPath,
          returnTo: { path: fromPath },
        } satisfies ReadingState,
      }),
    [fromPath, navigate],
  );

  return (
    <FavoritesPage
      session={props.session}
      onAuthExpired={props.onAuthExpired}
      onOpenComic={openComic}
      onOpenReader={openReader}
    />
  );
}

function FollowingRoute(props: { session: Session; onAuthExpired: () => Promise<boolean> }) {
  const navigate = useNavigate();
  const openComic = (aid: string) => navigate("/detail/" + aid, { state: { fromPath: "/home/following", historyBack: true } });
  return <FollowingPage {...props} onOpenComic={openComic} />;
}

function CachedRoute(props: { session: Session }) {
  const navigate = useNavigate();
  const location = useLocation();
  const fromPath = `${location.pathname}${location.search}`;
  const openComic = useCallback(
    (aid: string) => navigate(`/detail/${aid}`, { state: { fromPath } }),
    [fromPath, navigate],
  );
  const openReader = useCallback(
    (aid: string, chapterId: string, chapterTitle: string, chapters: ChapterNavItem[], startPage?: number) =>
      navigate(buildReadingPath(aid, chapterId, chapterTitle), {
        state: {
          work: createReadingWorkFromChapters(aid, chapters, "jm"),
          chapterTitle,
          chapters,
          startPage,
          homeSub: "cached",
          fromPath,
          returnTo: { path: fromPath },
        } satisfies ReadingState,
      }),
    [fromPath, navigate],
  );

  return <CachedPage session={props.session} onOpenComic={openComic} onOpenReader={openReader} />;
}

function HistoryRoute(props: { session: Session; onAuthExpired: () => Promise<boolean> }) {
  const navigate = useNavigate();
  const location = useLocation();
  const fromPath = `${location.pathname}${location.search}`;
  const openComic = useCallback(
    (aid: string) => navigate(`/detail/${aid}`, { state: { fromPath } }),
    [fromPath, navigate],
  );
  const openReader = useCallback(
    (aid: string, chapterId: string, chapterTitle: string, chapters: ChapterNavItem[], startPage?: number) =>
      navigate(buildReadingPath(aid, chapterId, chapterTitle), {
        state: {
          work: createReadingWorkFromChapters(aid, chapters, "jm"),
          chapterTitle,
          chapters,
          startPage,
          homeSub: "history",
          fromPath,
          returnTo: { path: fromPath },
        } satisfies ReadingState,
      }),
    [fromPath, navigate],
  );
  return (
    <HistoryPage
      session={props.session}
      onAuthExpired={props.onAuthExpired}
      onOpenComic={openComic}
      onOpenReader={openReader}
    />
  );
}

function LegacySearchRedirect() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  params.set("search", "1");
  return <Navigate to={`/home/home?${params}`} replace />;
}

function DetailRoute(props: { session: Session; onAuthExpired: () => Promise<boolean> }) {
  const { aid } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { fromPath, historyBack } = (location.state ?? {}) as { fromPath?: string; historyBack?: boolean };
  if (!aid) return <Navigate to="/home/home" replace />;

  return (
    <ComicDetailPage
      session={props.session}
      aid={aid}
      onBack={() => {
        if (historyBack || !fromPath) navigate(-1);
        else navigate(fromPath, { replace: true });
      }}
      onAuthExpired={props.onAuthExpired}
      onOpenSearch={(query) => {
        writeStorage("jm_search_prefill", query);
        navigate("/home/home?search=1");
      }}
      onOpenReader={(target: ReadingTarget, startPage) =>
        navigate(buildReadingPath(target.work.workId, target.chapterId, target.chapterTitle), {
          state: {
            work: target.work,
            chapterTitle: target.chapterTitle,
            chapters: target.work.chapters,
            startPage,
            fromPath: fromPath ?? `/detail/${aid}`,
            returnTo: {
              path: `/detail/${aid}`,
              fromPath,
              historyBack: true,
            },
          } satisfies ReadingState,
        })
      }
    />
  );
}

function ReadingRoute(props: { session: Session; onAuthExpired: () => Promise<boolean> }) {
  const { aid, chapterId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const state = (location.state ?? {}) as ReadingState;
  const searchParams = new URLSearchParams(location.search);

  if (!aid || !chapterId) return <Navigate to="/home/home" replace />;

  const fallbackChapters = Array.isArray(state.chapters) ? state.chapters : [];
  const source = state.source ?? "jm";
  const work = normalizeReadingWork(state.work, aid, fallbackChapters, source);
  const workId = work.workId || aid;
  const chapters = work.chapters;
  const chapterTitle = state.chapterTitle ?? searchParams.get("ct") ?? "";
  const startPage = typeof state.startPage === "number" ? state.startPage : undefined;
  const homeSub = normalizeHomeSub(state.homeSub);
  const legacyFromPath = state.fromPath ?? `/detail/${work.requestedAid || workId}`;
  const returnTo =
    state.returnTo && typeof state.returnTo.path === "string" && state.returnTo.path
      ? state.returnTo
      : { path: legacyFromPath };

  return (
    <ReadingPage
      session={props.session}
      onAuthExpired={props.onAuthExpired}
      aid={workId}
      chapterId={chapterId}
      chapterTitle={chapterTitle}
      chapters={chapters}
      startPage={startPage}
      backLabel={returnTo.path.startsWith("/detail/") ? "返回详情" : "返回列表"}
      onBack={() => {
        if (returnTo.historyBack) {
          navigate(-1);
          return;
        }
        navigate(returnTo.path, {
          replace: true,
          state: returnTo.fromPath ? { fromPath: returnTo.fromPath } : undefined,
        });
      }}
      onGoHome={() => navigate(`/home/${homeSub}`)}
      onOpenChapter={(nextId, nextTitle) =>
        navigate(buildReadingPath(workId, nextId, nextTitle), {
          replace: true,
          state: {
            work,
            chapterTitle: nextTitle,
            chapters,
            homeSub,
            fromPath: legacyFromPath,
            returnTo,
          } satisfies ReadingState,
        })
      }
    />
  );
}

function AppRoutes() {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const navigate = useNavigate();
  const { showToast } = useToast();
  const uid = session ? String(session.user.uid ?? "guest").trim() || "guest" : "";
  const {pathname} = useLocation();
  const [selectedUid, setSelectedUid] = useState("");
  const [readyUid, setReadyUid] = useState("");
  useEffect(() => {
    let disposed = false;
    setReadyUid("");
    if (!uid) { setSelectedUid(""); return; }
    // initializeProgress selects the local namespace synchronously, before its first await.
    const sync = initializeProgress(uid);
    setSelectedUid(uid);
    void sync.catch(() => {
      if (!disposed) showToast({ ok: false, text: "原生进度暂不可用，使用本地记录" });
    }).finally(() => { if (!disposed) setReadyUid(uid); });
    return () => { disposed = true; };
  }, [uid, showToast]);
  const retryLogin = useRef(false);
  const waitingForVault = useRef(false);
  const startupLoginTriedRef = useRef(false);
  const startupRecovery = useRef<"network" | "foreground" | null>(null);
  const silentLoginAttemptsRef = useRef<Array<{ time: number; network: boolean }>>([]);
  const lastSilentLoginSuccessRef = useRef<number | null>(null);
  const lastAuthExpiredToastRef = useRef<number | null>(null);
  const silentLoginInFlightRef = useRef<Promise<boolean> | null>(null);
  const [startupCheckDone, setStartupCheckDone] = useState(
    () => isAccountSession(session),
  );

  useEffect(() => installNetworkRecoveryScheduler(), []);

  const onLoggedIn = useCallback((s: Session) => {
    const previous = sessionRef.current;
    if (isAccountSession(previous) && String(previous.user.uid).trim() !== String(s.user.uid).trim()) {
      clearFavoriteRecommendationProfile(String(previous.user.uid).trim());
    }
    silentLoginAttemptsRef.current = [];
    lastSilentLoginSuccessRef.current = null;
    lastAuthExpiredToastRef.current = null;
    // A fresh manual login gets one fresh automatic check-in attempt.
    retryLogin.current = false;
    sessionRef.current = s;
    setSession(s);
  }, []);

  const onLogout = useCallback(() => {
    const current = sessionRef.current;
    if (isAccountSession(current)) {
      const uid = String(current.user.uid).trim();
      clearFavoriteIds(uid);
      clearFavoriteRecommendationProfile(uid);
      favoriteFeedRevision.current += 1;
    }
    retryLogin.current = false;
    sessionRef.current = null;
    writeStorage("jm_auto_login", "0");
    pauseDownloads();
    clearSession();
    clearHomeFeeds();
    clearBackendSession();
    setSession(null);
  }, []);

  // Concurrent 401s can await the same login and retry with its persisted cookies.
  const silentReLogin = useCallback(async (onUnavailable?: () => void): Promise<boolean> => {
    const inflight = silentLoginInFlightRef.current;
    if (inflight) return inflight;

    const now = Date.now();
    const lastSuccess = lastSilentLoginSuccessRef.current;
    const attempts = silentLoginAttemptsRef.current.filter((entry) => now - entry.time < SILENT_LOGIN_WINDOW_MS);
    silentLoginAttemptsRef.current = attempts;
    if ((lastSuccess !== null && now - lastSuccess < SILENT_LOGIN_COOLDOWN_MS) || attempts.length >= MAX_SILENT_LOGIN) {
      onUnavailable?.();
      return false;
    }

    let username = "";
    let password = "";
    try {
      if (readStorage("jm_save_password") === "1" && readStorage("jm_auto_login") === "1") {
        username = readStorage("jm_login_username") ?? "";
        password = savedPassword();
      }
    } catch {
      // Unreadable saved credentials are unavailable.
    }
    const current = sessionRef.current;
    if (!username.trim() || !password) {
      if (username.trim() && readStorage("jm_login_password_b64")?.startsWith("vault:")) {
        retryLogin.current = true;
        recordEvent("暂时无法读取本机登录凭据");
      }
      onUnavailable?.();
      return false;
    }
    const attemptEntry = { time: now, network: false };
    attempts.push(attemptEntry);

    const pending = (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const result = await withTimeout(
          invoke<LoginResult>("login", { username, password }),
          SILENT_LOGIN_TIMEOUT_MS,
          SILENT_LOGIN_TIMEOUT_MESSAGE,
        );
        if (sessionRef.current !== current) return false;
        const nextSession: Session = { ...result, savedAt: Date.now() };
        if (!isAccountSession(nextSession)) throw new Error("未收到有效的账号会话");
        if (isAccountSession(current) && String(current.user.uid) !== String(nextSession.user.uid)) {
          throw new Error("保存的登录账号与当前会话不一致");
        }
        retryLogin.current = false;
        recordEvent("自动登录成功");
        saveSession(nextSession);
        lastSilentLoginSuccessRef.current = nextSession.savedAt;
        sessionRef.current = nextSession;
        setSession(nextSession);
        showToast({ ok: true, text: "登录态已自动刷新" });
        return true;
      } catch (e) {
        if (sessionRef.current !== current) return false;
        const msg = e instanceof Error ? e.message : String(e);
        if (credentialsRejected(msg)) {
          recordEvent("账号或密码无效");
          showToast({ ok: false, text: `自动登录失败：${msg}` });
          onLogout();
        } else {
          // Login can exhaust its routes on HTTP errors too. Keep those in the rate limit.
          attemptEntry.network = isRouteUnreachableError(msg) &&
            /^(?:request failed:|request timed out|failed reading response body:)/i.test(stripTransportPrefix(msg));
          retryLogin.current = true;
          recordEvent("自动登录暂时失败");
          showToast({ok:false,text:"自动登录未完成 · "+failureReason(e)});
        }
        return false;
      } finally {
        silentLoginInFlightRef.current = null;
      }
    })();

    silentLoginInFlightRef.current = pending;
    return pending;
  }, [onLogout, showToast]);

  /**
   * 确保当前是「能拉数据」的会话：已经有就直接返回 true，否则尝试静默补登。
   * 供需要真实账号的页面（如签到）在进入时调用。
   */
  const ensureLogin = useCallback((): Promise<boolean> => {
    // 只有「真实账号」会话才算已登录；游客会话同样要触发补登
    if (isAccountSession(sessionRef.current)) return Promise.resolve(true);
    return silentReLogin();
  }, [silentReLogin]);

  const onAuthExpired = useCallback((): Promise<boolean> => (
    silentReLogin(() => {
      const now = Date.now();
      const lastToast = lastAuthExpiredToastRef.current;
      if (lastToast !== null && now - lastToast < AUTH_EXPIRED_TOAST_INTERVAL_MS) return;
      lastAuthExpiredToastRef.current = now;
      showToast({ ok: false, text: "登录已过期，请前往「我的」重新登录" });
    })
  ), [showToast, silentReLogin]);

  useEffect(() => {
    if (startupLoginTriedRef.current) return;
    startupLoginTriedRef.current = true;

    // 已有真实账号会话时直接进入；游客或无效会话才在启动阶段自动登录。
    if (isAccountSession(session)) {
      setStartupCheckDone(true);
      return;
    }
    // 注意：这里必须等补登出结果再放行（游客态也一样）。曾经试过「先放人进
    // 书架、后台再补登」，但首页会拿着游客会话先发一轮请求，数据是空的；
    // e2e「启动时自动登录」那条用例就是钉这个行为的。慢的原因在超时判定，
    // 已经在 silentReLogin 里修掉。
    void (async ()=>{
      // Android Keystore may be temporarily unavailable during cold start.
      if (!session && readStorage("jm_session_v1")?.startsWith("vault:")) {
        waitingForVault.current = true;
        for (const ms of [250,750,1500]) {
          await new Promise(resolve=>setTimeout(resolve,ms));
          if (!waitingForVault.current || sessionRef.current) return;
          const restored=loadSession();
          if (restored) {
            sessionRef.current=restored;
            setSession(restored);
            recordEvent("本机会话已恢复");
            return;
          }
        }
        recordEvent("本机会话暂时无法读取");
      }
      await silentReLogin();
    })().finally(() => setStartupCheckDone(true));
  }, [session, silentReLogin]);

  // A cached session is usable offline. Validate it without blocking local reading.
  useEffect(() => {
    if (!startupCheckDone) {
      // A switch during the first login must survive until its result is known.
      const network = () => { startupRecovery.current = "network"; };
      const foreground = () => { startupRecovery.current ??= "foreground"; };
      window.addEventListener(NETWORK_RECOVERED_EVENT, network);
      window.addEventListener(FOREGROUND_RECOVER_EVENT, foreground);
      return () => {
        window.removeEventListener(NETWORK_RECOVERED_EVENT, network);
        window.removeEventListener(FOREGROUND_RECOVER_EVENT, foreground);
      };
    }
    let stopped = false, running = false, retries = 0;
    let pendingProbe = true;
    let pendingRecovery: "network" | "foreground" | null = null;
    let lastDay = dayKey();
    let timer = 0;
    const run = async (probe=false) => {
      if (running || stopped || document.hidden || sessionRef.current !== session) return;
      running = true;
      if (probe) pendingProbe = false;
      let retry = false;
      try {
        if (retryLogin.current && !probe) {
          if (await silentReLogin()) return;
          retry = retryLogin.current;
          return;
        }
        if (!isAccountSession(session)) { retry=retryLogin.current; return; }
        const key = uid+":"+dayKey();
        if (autoSignEnabled() && !completed.has(key)) {
          const result = await checkIn(uid,onAuthExpired);
          if (!stopped && sessionRef.current===session) showToast({ok:true,text:result.already?"今日已打卡":"自动打卡成功"});
        } else if (probe && !autoSignEnabled() && readStorage("jm_auto_login")==="1") {
          await readDaily(uid,onAuthExpired);
          if (!stopped) recordEvent("启动会话检查完成");
        }
        retries = 0;
      } catch (err) {
        if (stopped) return;
        retry = true;
        if (!retries && autoSignEnabled()) showToast({ok:false,text:"自动签到未完成 · "+failureReason(err)});
      } finally {
        running = false;
        if (retry && probe) pendingProbe = true;
        if (pendingRecovery && !stopped && !document.hidden && sessionRef.current === session) {
          const next = pendingRecovery;
          pendingRecovery = null;
          if (next === "network") {
            silentLoginAttemptsRef.current = silentLoginAttemptsRef.current.filter((entry) => !entry.network);
          }
          clearTimeout(timer);
          retries = 0;
          timer = window.setTimeout(() => void run(pendingProbe && !retryLogin.current), 0);
        } else if (retry && !stopped && retries < 2) {
          clearTimeout(timer);
          timer = window.setTimeout(()=>void run(probe),[6000,30000][retries++]);
        }
      }
    };
    const wake = (kind: "network" | "foreground") => {
      if (document.hidden) return;
      if (kind === "network") {
        silentLoginAttemptsRef.current = silentLoginAttemptsRef.current.filter((entry) => !entry.network);
      }
      if (running) {
        pendingRecovery = kind === "network" || pendingRecovery === "network" ? "network" : "foreground";
        return;
      }
      clearTimeout(timer);
      retries = 0;
      void run(pendingProbe && !retryLogin.current);
    };
    const onNetworkRecovered = () => wake("network");
    const onForegroundRecover = () => wake("foreground");
    const onAutoSignToggle = () => wake("foreground");
    const dateTimer = window.setInterval(()=>{
      if (dayKey() !== lastDay) { lastDay = dayKey(); wake("foreground"); }
    },30000);
    window.addEventListener(NETWORK_RECOVERED_EVENT, onNetworkRecovered);
    window.addEventListener(FOREGROUND_RECOVER_EVENT, onForegroundRecover);
    window.addEventListener("jm:auto-sign", onAutoSignToggle);
    const missed = startupRecovery.current;
    startupRecovery.current = null;
    if (missed && retryLogin.current) {
      wake(missed);
    } else {
      // Let the first feed and its visible covers start before the daily check.
      timer = window.setTimeout(()=>void run(true), 1800);
    }
    return ()=>{
      stopped = true;
      clearTimeout(timer);
      clearInterval(dateTimer);
      window.removeEventListener(NETWORK_RECOVERED_EVENT, onNetworkRecovered);
      window.removeEventListener(FOREGROUND_RECOVER_EVENT, onForegroundRecover);
      window.removeEventListener("jm:auto-sign", onAutoSignToggle);
    };
  }, [uid, session, startupCheckDone, showToast, silentReLogin, onAuthExpired]);

  const homeLayout = useMemo(
    () =>
      session ? (
        <HomeLayout
          session={session}
          onLogout={onLogout}
          onAuthExpired={onAuthExpired}
          ensureLogin={ensureLogin}
        />
      ) : null,
    [ensureLogin, onAuthExpired, onLogout, session],
  );

  const landing = pathname === "/" || pathname === "/home" || pathname === "/home/home";
  if (startupCheckDone && uid && (selectedUid !== uid || (!landing && readyUid !== uid))) return <Loading />;
  if (!startupCheckDone) {
    return (
      <StartupSplash
        onManualLogin={() => {
          waitingForVault.current=false;
          retryLogin.current=false;
          setStartupCheckDone(true);
          navigate("/login", { replace: true });
        }}
      />
    );
  }

  return (
    <Routes>
      <Route path="/login" element={<LoginRoute session={session} onLoggedIn={onLoggedIn} />} />
      <Route
        path="/home/*"
        element={<RequireSession session={session}>{homeLayout as React.ReactElement}</RequireSession>}
      />
      <Route
        path="/detail/:aid"
        element={
          <RequireSession session={session}>
            <DetailRoute session={session!} onAuthExpired={onAuthExpired} />
          </RequireSession>
        }
      />
      <Route
        path="/reading/:aid/:chapterId"
        element={
          <RequireSession session={session}>
            <ReadingRoute session={session!} onAuthExpired={onAuthExpired} />
          </RequireSession>
        }
      />
      <Route path="*" element={<Navigate to={session ? "/home/home" : "/login"} replace />} />
    </Routes>
  );
}

export default function App() {
  return (
    <HashRouter>
      <ToastProvider>
        <StatusBarScrim />
        <AppRoutes />
      </ToastProvider>
    </HashRouter>
  );
}
