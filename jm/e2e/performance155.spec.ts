import { test, expect, type Page } from "@playwright/test";
import { installTauriMock } from "./support/tauriMock";

const home = "/#/home/home";
const latestItems = [{ id: "321", name: "首页作品", author: "A" }];
const count = (page: Page, cmd: string) => page.evaluate(name =>
  (window as any).__mockInvokeCalls.filter((row: any) => row.cmd === name).length, cmd);

test("离线重启保留上次结果，隔离账号、分类与榜单，恢复后可重试", async ({ page }) => {
  await installTauriMock(page, { latestItems });
  await page.addInitScript(() => {
    const w = window as any;
    if (sessionStorage.other) {
      const session = JSON.parse(localStorage.jm_session_v1);
      session.user.uid = "20002";
      localStorage.jm_session_v1 = JSON.stringify(session);
    }
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "api_category_search") {
        if (sessionStorage.offline) throw Error("network offline");
        if (sessionStorage.other) return { total: 1, content: [{id:"322", name:"新账号作品", author:"B"}] };
      }
      return invoke(cmd, args);
    };
  });
  await page.goto(home);
  const title = page.getByText("首页作品", { exact:true });
  await expect(title).toBeVisible();
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some(k=>k.startsWith("jm_home_feed_v1:")))).toBe(true);
  await page.evaluate(() => sessionStorage.offline = "1");
  await page.reload();
  const retry = page.getByRole("button", {name:"重试", exact:true});
  await expect(retry).toBeVisible();
  await expect(title).toBeVisible();
  for (const name of ["同人","日榜"]) {
    await page.getByText(name,{ exact:true }).first().click();
    await expect(retry).toBeVisible();
    await expect(title).toHaveCount(0);
  }
  await page.evaluate(() => { sessionStorage.other = "1"; localStorage.jm_home_filter = "全部"; });
  await page.reload();
  await expect(retry).toBeVisible();
  await expect(title).toHaveCount(0);
  await page.evaluate(() => sessionStorage.removeItem("offline"));
  await retry.click();
  await expect(page.getByText("新账号作品",{exact:true})).toBeVisible();
});

test("进度查询慢时首页先显示，点进详情须等进度合并", async ({ page }) => {
  await installTauriMock(page, { latestItems, nativeProgress:[{aid:"321",pageIndex:7,updatedAt:500}] });
  await page.addInitScript(() => {
    const w = window as any;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (cmd:string, args:any) => {
      if (cmd === "api_read_progress_list") await new Promise(resolve => w.releaseProgress = resolve);
      return invoke(cmd,args);
    };
  });
  await page.goto(home);
  await page.getByText("首页作品",{exact:true}).click();
  await expect(page).toHaveURL(/detail\/321/);
  expect(await count(page,"api_album")).toBe(0);
  await page.evaluate(() => (window as any).releaseProgress());
  await expect.poll(() => count(page,"api_album")).toBeGreaterThan(0);
  expect(await page.evaluate(() => JSON.parse(localStorage["jm_read_progress_v2:10001"])["jm:321"].pageIndex)).toBe(7);
});

test("分类首屏只取需要的页，滚动后再取下一页", async ({ page }) => {
  await page.setViewportSize({width:390,height:660});
  await installTauriMock(page, {
    categorySearchItemsBySlug: {doujin: Array.from({length:40},(_,i)=>({
      id:String(501+i),name:"分类项"+i,author:"A",category:{title:"同人"}
    }))}, categoryPageSize:20
  });
  await page.addInitScript(() => localStorage.jm_home_filter="同人");
  await page.goto(home);
  await expect(page.getByText("分类项0",{exact:true})).toBeVisible();
  await page.waitForTimeout(400);
  expect(await count(page,"api_category_search")).toBe(1);
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(()=>count(page,"api_category_search")).toBe(2);
  await expect(page.getByText("分类项20",{exact:true})).toBeVisible();
});

test("过期推荐先展示，推荐核验与自动签到错峰", async ({ page }) => {
  await installTauriMock(page, {latestItems});
  await page.addInitScript(() => {
    const w = window as any;
    localStorage.jm_auto_sign="1";
    localStorage["jm_home_recommend_v1:10001"] = JSON.stringify({
      savedAt:Date.now()-7*3600000, prefKey:"[[],[]]",
      items:[{aid:"852",title:"旧推荐",author:"A",cover:"https://example.invalid/852.jpg"}]
    });
    const invoke=w.__TAURI_INTERNALS__.invoke;
    w.times={};
    w.__TAURI_INTERNALS__.invoke=(cmd:string,args:any)=>{
      w.times[cmd] ??= performance.now();
      return invoke(cmd,args);
    };
  });
  await page.goto(home);
  await expect(page.getByText("旧推荐",{exact:true})).toBeVisible();
  await expect.poll(()=>count(page,"api_daily_check")).toBe(1);
  const t = await page.evaluate(()=> (window as any).times);
  expect(t.api_favorites - t.api_category_search).toBeGreaterThan(650);
  expect(t.api_daily - t.api_category_search).toBeGreaterThan(1500);
});

test("相同封面合并请求，切换榜单回到首页复用封面", async ({page}) => {
  const cover = "https://example.invalid/shared.jpg";
  const items = ["作品甲","作品乙"].map((name,i)=>({id:String(i+101),name,author:"A",cover}));
  await installTauriMock(page, { latestItems:items });
  await page.goto(home);
  await expect(page.locator("img.jm-cover-img")).toHaveCount(2);
  expect(await count(page,"api_cover_cache")).toBe(1);
  await page.getByRole("button",{name:"日榜",exact:true}).click();
  await expect.poll(()=>count(page,"api_category_search")).toBe(2);
  await page.getByRole("button",{name:"最新",exact:true}).click();
  await expect(page.locator("img.jm-cover-img")).toHaveCount(2);
  expect(await count(page,"api_cover_cache")).toBe(1);
});

test("稀疏分类首条匹配立即显示，无需等下一页返回", async ({page}) => {
  await installTauriMock(page,{ categorySearchItemsBySlug:{doujin:[
    {id:"301",name:"首条匹配",author:"A",category:{title:"同人"}},
    {id:"302",name:"第二条匹配",author:"B",category:{title:"同人"}}
  ]}, categoryPageSize:1 });
  await page.addInitScript(() => {
    localStorage.jm_home_filter="同人";
    const w=window as any;
    const invoke=w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke=async(cmd:string,args:any)=>{
      if (cmd==="api_category_search" && args.page==="2") await new Promise(resolve=>w.resume=resolve);
      return invoke(cmd,args);
    };
  });
  await page.goto(home);
  await expect(page.getByText("首条匹配",{exact:true})).toBeVisible();
  await page.evaluate(()=>(window as any).resume());
  await expect(page.getByText("第二条匹配",{exact:true})).toBeVisible();
});
