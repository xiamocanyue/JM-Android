import { expect, test, type Page } from "@playwright/test";
import { installTauriMock } from "./support/tauriMock";

const item = (id: string, name: string, author = "A") => ({
  id,
  name,
  author,
  category: { title: "短篇" },
});

test("未开梯子导致首页失败，触发网络恢复后自动恢复且保留失败重试", async ({ page }) => {
  await installTauriMock(page, {
    latestItems: [item("101", "恢复后的作品")],
  });
  await page.addInitScript(() => {
    const w = window as any;
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.offline = true;
    w.resetCalls = 0;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_network_reset") {
        w.resetCalls += 1;
        return orig(cmd, args);
      }
      if (w.offline && cmd === "api_category_search") {
        throw new Error("ROUTE_UNREACHABLE: request failed: connect error");
      }
      return orig(cmd, args);
    };
  });

  await page.goto("/#/home/home");
  await expect(page.getByRole("button", { name: "重试", exact: true })).toBeVisible();

  await page.evaluate(() => {
    const w = window as any;
    w.offline = false;
    w.__jmNetworkChanged?.(1, true);
  });

  await expect(page.getByText("恢复后的作品", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).resetCalls)).toBe(1);
});

test("签到 ROUTE_UNREACHABLE 后不锁死，网络恢复后自动补签", async ({ page }) => {
  await installTauriMock(page, {
    latestItems: [item("102", "正常作品")],
    dailySignedToday: false,
  });
  await page.addInitScript(() => {
    const w = window as any;
    localStorage.setItem("jm_auto_sign", "1");
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.checkAttempts = 0;
    w.blockCheck = true;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_daily_check") {
        w.checkAttempts += 1;
        if (w.blockCheck) {
          throw new Error("ROUTE_UNREACHABLE: request failed: connect timeout");
        }
      }
      return orig(cmd, args);
    };
  });

  await page.goto("/#/home/home");
  await expect.poll(() => page.evaluate(() => (window as any).checkAttempts)).toBe(1);

  await page.evaluate(() => {
    const w = window as any;
    w.blockCheck = false;
    w.__jmNetworkChanged?.(1, true);
  });

  await expect.poll(() => page.evaluate(() => (window as any).checkAttempts)).toBe(2);
  await expect(page.getByText("自动打卡成功")).toBeVisible();
});

test("签到 SUBMIT_UNKNOWN 后核对日历且网络恢复不重复提交", async ({ page }) => {
  await installTauriMock(page, {
    latestItems: [item("103", "正常作品")],
    dailySignedToday: false,
  });
  await page.addInitScript(() => {
    const w = window as any;
    localStorage.setItem("jm_auto_sign", "1");
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.dailyLog = [];
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_daily" || cmd === "api_daily_check") {
        w.dailyLog.push(cmd);
      }
      if (cmd === "api_daily_check") {
        throw new Error("SUBMIT_UNKNOWN: 提交结果未知，请刷新核对后再操作（HTTP 504）");
      }
      return orig(cmd, args);
    };
  });

  await page.goto("/#/home/home");
  await expect
    .poll(() => page.evaluate(() => (window as any).dailyLog as string[]))
    .toEqual(["api_daily", "api_daily_check", "api_daily"]);

  await page.evaluate(() => {
    (window as any).__jmNetworkChanged?.(1, true);
  });

  await expect
    .poll(() => page.evaluate(() => ((window as any).dailyLog as string[]).length))
    .toBeGreaterThanOrEqual(4);
  expect(
    await page.evaluate(
      () => ((window as any).dailyLog as string[]).filter((c) => c === "api_daily_check").length,
    ),
  ).toBe(1);
});

async function startFailedLogin(page: Page, failure = "ROUTE_UNREACHABLE: request failed: connect error", hold = false) {
  await installTauriMock(page, {
    hasSession: false,
    latestItems: [item("104", "补登后可见作品")],
  });
  await page.addInitScript(({ failure, hold }) => {
    const w = window as any;
    localStorage.setItem("jm_save_password", "1");
    localStorage.setItem("jm_auto_login", "1");
    localStorage.setItem("jm_login_username", "e2e-user");
    localStorage.setItem("jm_login_password_b64", btoa("mock-pass"));
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.loginAttempts = 0;
    w.loginOffline = true;
    w.recovered = 0;
    window.addEventListener("jm:network-recovered", () => w.recovered++);
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "login") {
        w.loginAttempts += 1;
        if (w.loginOffline) {
          if (hold && w.loginAttempts === 1) await new Promise<void>(resolve => { w.finishLogin = resolve; });
          throw new Error(failure);
        }
      }
      return orig(cmd, args);
    };
  }, { failure, hold });

  await page.goto("/#/home/home");
  await expect.poll(() => page.evaluate(() => (window as any).loginAttempts)).toBe(1);
  if (!hold) await expect(page.getByRole("tab", { name: "分流" })).toBeVisible();
}

async function exhaustLoginAttempts(page: Page) {
  // Trigger 2 more network-failure login attempts via foreground recovery (spaced or direct event).
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("jm:foreground-recover")));
  await expect.poll(() => page.evaluate(() => (window as any).loginAttempts)).toBe(2);

  await page.evaluate(() => window.dispatchEvent(new CustomEvent("jm:foreground-recover")));
  await expect.poll(() => page.evaluate(() => (window as any).loginAttempts)).toBe(3);

  // At 3 attempts within 2 minutes, another foreground attempt is capped.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("jm:foreground-recover")));
  await page.waitForTimeout(250);
  expect(await page.evaluate(() => (window as any).loginAttempts)).toBe(3);
}

test("自动登录连续失败三次后，网络恢复可以重新补登", async ({ page }) => {
  await startFailedLogin(page);
  await exhaustLoginAttempts(page);

  // Turning on VPN (major network recovery) clears pure-network attempt count and logs in!
  await page.evaluate(() => {
    const w = window as any;
    w.loginOffline = false;
    w.__jmNetworkChanged?.(1, true);
  });

  await expect.poll(() => page.evaluate(() => (window as any).loginAttempts)).toBe(4);
  await expect(page.getByText("补登后可见作品", { exact: true })).toBeVisible();
});

test("首次登录还在等待时切网，旧请求失败后立即补登一次", async ({ page }) => {
  await startFailedLogin(page, undefined, true);
  await page.evaluate(() => (window as any).__jmNetworkChanged(1, true));
  await expect.poll(() => page.evaluate(() => (window as any).recovered)).toBe(1);
  await page.evaluate(() => {
    const w = window as any;
    w.loginOffline = false;
    w.finishLogin();
  });
  await expect(page.getByText("补登后可见作品", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).loginAttempts)).toBe(2);
});

test("切网不会清除登录业务错误的频率限制", async ({ page }) => {
  await startFailedLogin(page, "HTTP_STATUS=200;API_CODE=403;rate limited");
  await exhaustLoginAttempts(page);
  await page.evaluate(() => (window as any).__jmNetworkChanged(1, true));
  await expect.poll(() => page.evaluate(() => (window as any).recovered)).toBe(1);
  expect(await page.evaluate(() => (window as any).loginAttempts)).toBe(3);
});

async function switchWhileHidden(page: Page) {
  await page.evaluate(() => {
    const w = window as any;
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    w.loginOffline = false;
    w.blockCheck = false;
    w.visibleAtRecovery = [];
    window.addEventListener("jm:network-recovered", () => w.visibleAtRecovery.push(!document.hidden));
    w.__jmNetworkChanged(1, true);
  });
  await expect.poll(() => page.evaluate(() =>
    (window as any).__mockInvokeCalls.filter((c: any) => c.cmd === "api_network_reset").length,
  )).toBe(1);
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "hidden");
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
    (window as any).__jmAppResumed();
  });
  expect(await page.evaluate(() => (window as any).visibleAtRecovery)).toEqual([true]);
}

test("后台切网后立即返回，只在前台补登一次", async ({ page }) => {
  await startFailedLogin(page);
  await exhaustLoginAttempts(page);
  await switchWhileHidden(page);
  await expect(page.getByText("补登后可见作品", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).loginAttempts)).toBe(4);
});

test("自动签到重试用尽后，后台切网并立即返回仍会补签", async ({ page }) => {
  await page.clock.install();
  await installTauriMock(page, { dailySignedToday: false });
  await page.addInitScript(() => {
    const w = window as any;
    localStorage.setItem("jm_auto_sign", "1");
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.blockCheck = true;
    w.checkAttempts = 0;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_daily_check") {
        w.checkAttempts++;
        if (w.blockCheck) throw "ROUTE_UNREACHABLE: connect timeout";
      }
      return orig(cmd, args);
    };
  });
  await page.goto("/#/home/home");
  const attempts = () => page.evaluate(() => (window as any).checkAttempts);
  await expect.poll(attempts).toBe(1);
  await page.clock.fastForward(6100);
  await expect.poll(attempts).toBe(2);
  await page.clock.fastForward(30100);
  await expect.poll(attempts).toBe(3);
  await switchWhileHidden(page);
  await expect(page.getByText("自动打卡成功")).toBeVisible();
  expect(await attempts()).toBe(4);
});

test("阅读页失败图片恢复，正常图片不重复加载，普通切回前台不刷新正常内容", async ({ page }) => {
  await installTauriMock(page, {
    albumId: "200",
    albumSeries: [{ id: "2001", sort: 1, name: "第1话", images: ["00001.jpg", "00002.jpg"] }],
  });
  await page.addInitScript(() => {
    const w = window as any;
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.failPage2 = true;
    w.imgCalls = { p1: 0, p2: 0 };
    w.chapterCalls = 0;
    w.resetCalls = 0;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_network_reset") w.resetCalls += 1;
      if (cmd === "api_chapter") w.chapterCalls += 1;
      if (cmd === "api_image_descramble_file") {
        const url = String(args?.url ?? "");
        if (url.includes("00001.jpg")) w.imgCalls.p1 += 1;
        if (url.includes("00002.jpg")) {
          w.imgCalls.p2 += 1;
          if (w.failPage2) throw new Error("request failed: connection reset");
        }
      }
      return orig(cmd, args);
    };
  });

  await page.goto("/#/reading/200/2001");
  await expect(page.getByRole("button", { name: "重试", exact: true })).toBeVisible();
  const before = await page.evaluate(() => ({ ...(window as any).imgCalls as { p1: number; p2: number } }));
  expect(before.p1).toBe(1);
  expect(before.p2).toBeGreaterThanOrEqual(1);

  // Turn on VPN -> only failed page 2 retries, page 1 is NOT re-fetched, chapter is NOT reloaded.
  await page.evaluate(() => {
    const w = window as any;
    w.failPage2 = false;
    w.__jmNetworkChanged?.(1, true);
  });

  await expect(page.getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
  const after = await page.evaluate(() => ({ ...(window as any).imgCalls as { p1: number; p2: number } }));
  expect(after.p1).toBe(1);
  expect(after.p2).toBe(before.p2 + 1);
  expect(await page.evaluate(() => (window as any).chapterCalls)).toBe(1);
  expect(await page.evaluate(() => (window as any).resetCalls)).toBe(1);

  // Normal foreground resume when everything is healthy: NO extra reset, NO chapter/image reload.
  await page.waitForTimeout(1300);
  await page.evaluate(() => {
    (window as any).__jmAppResumed?.();
  });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as any).resetCalls)).toBe(1);
  expect(await page.evaluate(() => (window as any).chapterCalls)).toBe(1);
  expect(await page.evaluate(() => (window as any).imgCalls)).toEqual(after);
});

test("封面连续失败只请求三次，切网后与失败推荐一起恢复", async ({ page }) => {
  await page.clock.install();
  await installTauriMock(page, { latestItems: [item("871", "封面测试")], favorites: [] });
  await page.addInitScript(() => {
    const w = window as any;
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.coverAttempts = 0;
    w.offline = true;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_cover_cache" && args.url.includes("/871_")) {
        w.coverAttempts++;
        if (w.offline) throw "ROUTE_UNREACHABLE: cover offline";
      }
      if (cmd === "api_favorites" && w.offline) throw "ROUTE_UNREACHABLE: recommend offline";
      return orig(cmd, args);
    };
  });
  await page.goto("/#/home/home");
  const attempts = () => page.evaluate(() => (window as any).coverAttempts);
  await expect.poll(attempts).toBe(1);
  await page.clock.fastForward(900);
  await expect.poll(attempts).toBe(2);
  await page.clock.fastForward(1900);
  await expect(page.getByTitle("点击重试封面")).toBeVisible();
  await expect(page.getByText("recommend offline")).toBeVisible();
  await page.clock.runFor(20000);
  expect(await attempts()).toBe(3);
  await page.evaluate(() => {
    const w = window as any;
    w.offline = false;
    w.__jmNetworkChanged(1, true);
  });
  await expect(page.locator("img.jm-cover-img").first()).toBeVisible();
  await expect(page.getByText(/这里会根据收藏标签为你推荐/)).toBeVisible();
  expect(await attempts()).toBe(4);
});

test("离线详情在网络恢复后重新拉取，正常详情不重复加载", async ({ page }) => {
  await installTauriMock(page, { albumId: "302", cachedAlbums: [{ aid: "302", title: "离线作品" }] });
  await page.addInitScript(() => {
    const w = window as any;
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.albumAttempts = 0;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_album" && ++w.albumAttempts === 1) throw "ROUTE_UNREACHABLE: offline";
      return orig(cmd, args);
    };
  });
  await page.goto("/#/detail/302");
  await expect(page.getByText("离线缓存", { exact: true })).toBeVisible();
  const favorite = page.getByRole("button", { name: "收藏", exact: true });
  await expect(favorite).toBeDisabled();
  await page.evaluate(() => (window as any).__jmNetworkChanged(1, true));
  await expect(page.getByText("AID 302", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("离线缓存", { exact: true })).toHaveCount(0);
  await expect(favorite).toBeEnabled();
  await page.evaluate(() => window.dispatchEvent(new Event("jm:foreground-recover")));
  expect(await page.evaluate(() => (window as any).albumAttempts)).toBe(2);
});

test("后端重置失败不通知恢复，也不拦截下次重置", async ({ page }) => {
  await installTauriMock(page, { latestItems: [item("872", "重置测试")] });
  await page.addInitScript(() => {
    const w = window as any;
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.resetAttempts = 0;
    w.recoveredAt = [];
    window.addEventListener("jm:network-recovered", () => w.recoveredAt.push(w.resetAttempts));
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_network_reset" && ++w.resetAttempts === 1) throw "reset failed";
      return orig(cmd, args);
    };
  });
  await page.goto("/#/home/home");
  await expect(page.getByText("重置测试", { exact: true })).toBeVisible();
  await page.evaluate(() => (window as any).__jmNetworkChanged(1, true));
  await expect.poll(() => page.evaluate(() => (window as any).resetAttempts)).toBe(1);
  await page.evaluate(() => (window as any).__jmNetworkChanged(2, true));
  await expect.poll(() => page.evaluate(() => (window as any).recoveredAt)).toEqual([2]);
});

test("多个恢复信号合并只执行一次后端重置，且普通前台恢复不会吞掉重大网络变化", async ({ page }) => {
  await installTauriMock(page, { latestItems: [item("105", "合并测试")] });
  await page.addInitScript(() => {
    const w = window as any;
    w.recoveredCount = 0;
    w.foregroundCount = 0;
    window.addEventListener("jm:network-recovered", () => {
      w.recoveredCount += 1;
    });
    window.addEventListener("jm:foreground-recover", () => {
      w.foregroundCount += 1;
    });
  });

  await page.goto("/#/home/home");
  await expect(page.getByText("合并测试", { exact: true })).toBeVisible();

  // First fire a normal foreground resume, then immediately a major native network change + online + resume.
  await page.evaluate(() => {
    const w = window as any;
    w.__jmAppResumed?.();
    w.__jmNetworkChanged?.(1, true);
    window.dispatchEvent(new Event("online"));
    w.__jmAppResumed?.();
  });

  await expect.poll(() => page.evaluate(() => (window as any).recoveredCount)).toBe(1);
  const resetCalls = await page.evaluate(
    () => ((window as any).__mockInvokeCalls as Array<{ cmd: string; args?: any }>).filter(
      (c) => c.cmd === "api_network_reset",
    ),
  );
  expect(resetCalls).toHaveLength(1);
  expect(resetCalls[0]?.args).toEqual({ major: true });
});

test("代理保存变化时直接派发恢复且不重复调用后端重置，无变化时不触发恢复", async ({ page }) => {
  await installTauriMock(page, { latestItems: [item("106", "代理测试")] });
  await page.addInitScript(() => {
    const w = window as any;
    w.recoveredEvents = [];
    window.addEventListener("jm:network-recovered", (e: Event) => {
      w.recoveredEvents.push((e as CustomEvent).detail?.source ?? "unknown");
    });
  });

  await page.goto("/#/home/settings");
  await page.getByText("存储与网络", { exact: true }).click();
  await page.getByText("网络与代理", { exact: true }).click();

  // Verify old manual route selection & speed-test buttons are gone.
  await expect(page.getByRole("button", { name: "测速", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "恢复自动", exact: true })).toHaveCount(0);
  await expect(page.getByPlaceholder("socks5h://127.0.0.1:1080")).toBeVisible();

  // Save a new proxy -> changed === true -> emits jm:network-recovered without calling api_network_reset.
  await page.getByPlaceholder("socks5h://127.0.0.1:1080").fill("socks5h://127.0.0.1:1080");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("已保存并立即生效")).toBeVisible();

  expect(await page.evaluate(() => (window as any).recoveredEvents)).toEqual(["proxy"]);

  // Save same proxy again -> changed === false -> no new recovery event.
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("代理配置未变化")).toBeVisible();
  expect(await page.evaluate(() => (window as any).recoveredEvents)).toEqual(["proxy"]);

  // Confirm api_network_reset, api_api_base_select, api_api_base_latency were NEVER called.
  const forbidden = await page.evaluate(() =>
    ((window as any).__mockInvokeCalls as Array<{ cmd: string }>)
      .map((c) => c.cmd)
      .filter((cmd) =>
        ["api_network_reset", "api_api_base_select", "api_api_base_latency"].includes(cmd),
      ),
  );
  expect(forbidden).toEqual([]);
});

test("登录页分流 Tab 已清理占位控件并统一自动选线与代理测试", async ({ page }) => {
  await installTauriMock(page, { hasSession: false });
  await page.goto("/#/login");
  await expect(page.getByText(/线路会自动选择/)).toBeVisible();
  await page.getByRole("tab", { name: "分流" }).click();

  await expect(page.getByText("API 线路（自动选择）")).toBeVisible();
  await expect(page.getByPlaceholder("socks5h://127.0.0.1:1080")).toBeVisible();
  await expect(page.getByRole("button", { name: "测试连接", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "测速", exact: true })).toHaveCount(0);
  await expect(page.getByText("使用系统代理")).toHaveCount(0);
  await expect(page.getByText("UA设置:")).toHaveCount(0);
  await expect(page.getByText("图片分流")).toHaveCount(0);
});

test("失败态前台有限延迟重试最多两次后停止", async ({ page }) => {
  await page.clock.install();
  await installTauriMock(page, { latestItems: [item("107", "不会加载到")] });
  await page.addInitScript(() => {
    const w = window as any;
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.feedAttempts = 0;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_category_search") {
        w.feedAttempts += 1;
        throw new Error("ROUTE_UNREACHABLE: request failed: connect error");
      }
      return orig(cmd, args);
    };
  });

  await page.goto("/#/home/home");
  await expect(page.getByRole("button", { name: "重试", exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).feedAttempts)).toBe(1);

  // Delayed retry #1 at 3s.
  await page.clock.runFor(3100);
  await expect.poll(() => page.evaluate(() => (window as any).feedAttempts)).toBe(2);

  // Delayed retry #2 at +10s.
  await page.clock.runFor(10100);
  await expect.poll(() => page.evaluate(() => (window as any).feedAttempts)).toBe(3);

  // Wait another 30s -> must NOT retry a 3rd time!
  await page.clock.runFor(30000);
  expect(await page.evaluate(() => (window as any).feedAttempts)).toBe(3);
});

test("收藏与评论收到 SUBMIT_UNKNOWN 时不重复提交，收藏重新核对状态", async ({ page }) => {
  await installTauriMock(page, { albumId: "300", albumIsFavorite: false });
  await page.addInitScript(() => {
    const w = window as any;
    const orig = w.__TAURI_INTERNALS__.invoke;
    w.favToggleCalls = 0;
    w.commentSendCalls = 0;
    w.albumCalls = 0;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_album") w.albumCalls += 1;
      if (cmd === "api_favorite_toggle") {
        w.favToggleCalls += 1;
        throw new Error("SUBMIT_UNKNOWN: 提交结果未知，请刷新核对后再操作（HTTP 504）");
      }
      if (cmd === "api_comment_send") {
        w.commentSendCalls += 1;
        throw new Error("SUBMIT_UNKNOWN: 提交结果未知，请刷新核对后再操作（HTTP 504）");
      }
      return orig(cmd, args);
    };
  });

  await page.goto("/#/detail/300");
  await expect(page.getByText("AID 300")).toBeVisible();
  const beforeAlbumCalls = await page.evaluate(() => (window as any).albumCalls);

  // Open favorite sheet and save to default folder -> SUBMIT_UNKNOWN triggers album re-verification without retry.
  await page.getByRole("button", { name: /收藏/ }).first().click();
  await page.getByRole("button", { name: "默认收藏夹", exact: true }).click();
  await expect(page.getByText("收藏结果未知，正在刷新核对状态")).toBeVisible();
  expect(await page.evaluate(() => (window as any).favToggleCalls)).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as any).albumCalls)).toBeGreaterThan(beforeAlbumCalls);

  // Send comment -> SUBMIT_UNKNOWN prompts verification without auto-resubmitting.
  await page.getByPlaceholder(/写下评论|评论/).fill("测试评论");
  await page.getByRole("button", { name: /发表评论|发送/ }).click();
  await expect(page.getByText(/评论提交结果未知/).first()).toBeVisible();
  expect(await page.evaluate(() => (window as any).commentSendCalls)).toBe(1);
});
