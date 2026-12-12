import {test,expect} from "@playwright/test";
import {installTauriMock} from "./support/tauriMock";

test("语义版本发布包展示更新检查",async({page})=>{
  await installTauriMock(page,{appVersion:"1.5.2"});
  await page.goto("/#/home/settings");
  await page.getByText("关于与更新",{exact:true}).click();
  await expect(page.getByText("版本：1.5.2（release）")).toBeVisible();
  await expect(page.getByText("检查更新",{exact:true})).toBeVisible();
});

test("主动退出关闭自动登录",async({page})=>{
  await installTauriMock(page);
  await page.goto("/#/home/settings");
  const logout=page.getByText("退出登录",{exact:true});
  await logout.waitFor();
  await page.evaluate(()=>localStorage.setItem("jm_auto_login","1"));
  await logout.click();
  await expect(page).toHaveURL(/login/);
  expect(await page.evaluate(()=>localStorage.getItem("jm_auto_login"))).toBe("0");
});

for(const old of [false,true]) test("恢复进度优先于"+(old?"旧记录":"空记录"),async({page})=>{
  await installTauriMock(page,{nativeProgress:[{aid:"123",updatedAt:200,chapterId:"123",pageIndex:12}],
    readProgress:old?{"123":{updatedAt:100,chapterId:"123",pageIndex:2}}:{}});
  await page.goto("/#/detail/123");
  await expect(page.getByText("继续阅读",{exact:true}).first()).toBeVisible();
  await expect.poll(()=>page.evaluate(()=> (window as any).__mockInvokeCalls.find((r:any)=>r.cmd==="api_read_progress_upsert")?.args.entry.pageIndex)).toBe(12);
});

test("清理别名传原始作品号",async({page})=>{
  await installTauriMock(page,{albumId:"123",albumSeriesId:"123",albumSeries:[{id:"123",sort:1},{id:"456",sort:2}],readProgress:{"456":{updatedAt:100,chapterId:"456",pageIndex:3}}});
  await page.goto("/#/detail/123");
  await expect.poll(()=>page.evaluate(()=> (window as any).__mockInvokeCalls.filter((c:any)=>c.cmd==="api_read_progress_clear").map((c:any)=>c.args.aid))).toContain("456");
});

test("本地已取消但最新线上已收藏",async({page})=>{
  await installTauriMock(page,{albumIsFavorite:true});
  await page.goto("/#/home/settings");
  await page.getByText("退出登录",{exact:true}).waitFor();
  await page.evaluate(()=>{
    localStorage.setItem("jm_favorite_ids_v1:10001",JSON.stringify([["123",{favorited:false,changedAt:100}]]));
    location.hash="/detail/123";
  });
  await expect(page.getByRole("button",{name:/已收藏/}).first()).toBeVisible();
});

test("下载完成再次检查不会重复请求已有的图片",async({page})=>{
  await installTauriMock(page,{chapterImages:{"123":["1.jpg","2.jpg"]}});
  await page.goto("/#/detail/123");
  await page.getByRole("button",{name:"更多操作"}).click();
  await page.getByText("一键缓存",{exact:true}).click();
  await page.evaluate(()=>{location.hash="/home/cached";});
  await page.getByRole("button",{name:/下载任务/}).click();
  const check=page.getByRole("button",{name:"检查并补齐"});
  await check.click();
  await expect(check).toBeVisible();
  expect(await page.evaluate(()=> (window as any).__mockInvokeCalls.filter((r:any)=>r.cmd==="api_image_descramble_file").length)).toBe(2);
});

for (const otherAccount of [true, false]) {
  test(otherAccount ? "备份导入拒绝其他账号" : "备份预览不写入，合并保留较新记录，失败回滚", async ({page}) => {
    await installTauriMock(page,{nativeProgress:[{aid:"123",updatedAt:200,pageIndex:7}]});
    await page.goto("/#/home/settings");
    await page.getByText("存储与网络",{exact:true}).click();
    await page.getByText("数据备份与清理",{exact:true}).click();
    await page.evaluate((other) => {
      const w = window as any;
      w.JMShell = { pickBackup: () => w.__jmFileDone("/mock/test.zip", "") };
      const invoke = w.__TAURI_INTERNALS__.invoke;
      w.writes = [];
      w.__TAURI_INTERNALS__.invoke = async (cmd:string,args:any) => {
        if(cmd==="api_read_progress_import") return {extraJson:JSON.stringify({
          version:2,uid:other?"99999":"10001",progress:[
            {aid:"123",updatedAt:100,pageIndex:1},{aid:"456",updatedAt:150,pageIndex:4}
          ],preferences:{jm_theme_mode:"dark"}
        })};
        if(cmd==="api_read_progress_replace"){
          w.writes.push(args.entries);
          if(w.writes.length===1) throw Error("模拟写入失败");
          return;
        }
        return invoke(cmd,args);
      };
    },otherAccount);
    await page.getByRole("button",{name:"选择备份"}).click();
    await expect(page.getByText(otherAccount?/请切换到备份所属账号/:/导入预览 .*2 条进度/)).toBeVisible();
    expect(await page.evaluate(()=> (window as any).writes)).toEqual([]);
    if(otherAccount) return;
    await page.getByRole("button",{name:"合并恢复"}).click();
    await expect(page.getByText(/模拟写入失败/)).toBeVisible();
    const [merged, restored] = await page.evaluate(()=> (window as any).writes);
    expect(merged.map((row:any)=>row.pageIndex)).toEqual([7,4]);
    expect(restored.map((row:any)=>row.pageIndex)).toEqual([7]);
    expect(await page.evaluate(()=>localStorage.getItem("jm_read_progress_v2:10001"))).not.toContain("456");
  });
}

test("关注页显示收藏的未读新章节，支持批量已读与筛选",async({page})=>{
  await installTauriMock(page,{
    favorites:[{aid:"123",title:"已关注作品",author:"mock"}],
    nativeProgress:[{aid:"123",updatedAt:100,chapterId:"123",pageIndex:1}],
    albumSeries:[{id:"123",sort:1},{id:"456",sort:2}]
  });
  await page.goto("/#/home/following");
  await page.getByRole("button",{name:/最近更新/}).click();
  await expect(page.getByText("1 未读",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"未读",exact:true}).click();
  await page.getByRole("button",{name:"全部标为已读"}).click();
  await expect(page.getByText("暂无未读更新")).toBeVisible();
  await page.getByRole("button",{name:"全部",exact:true}).click();
  await expect(page.getByText("已读",{exact:true})).toBeVisible();
});
