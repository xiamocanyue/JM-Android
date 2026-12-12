import {test,expect,type Page} from "@playwright/test";
import {installTauriMock} from "./support/tauriMock";

async function daily(page: Page,scenario:string) {
  await installTauriMock(page,{latestItems:[{id:"321",name:"正常作品",author:"A"}]});
  await page.addInitScript((mode)=>{
    const w=window as any;
    for(const [k,v] of Object.entries({jm_auto_login:"1",jm_login_username:"e2e-user",
      jm_save_password:"1",jm_login_password_b64:btoa("mock"),jm_auto_sign:"1"})) localStorage.setItem(k,v);
    const invoke=w.__TAURI_INTERNALS__.invoke;
    w.dailyCalls=[];
    w.__TAURI_INTERNALS__.invoke=async(cmd:string,args:any)=>{
      if(["api_daily","api_daily_check","login"].includes(cmd)) w.dailyCalls.push([cmd,args?.cookies?.AVS]);
      const log=w.dailyCalls;
      if(mode==="expired" && cmd==="api_daily" && args.cookies.AVS==="e2e") throw Error("HTTP_STATUS=401");
      if(mode==="timeout" && cmd==="api_daily_check") {
        await invoke(cmd,args);
        throw Error("timeout");
      }
      if(mode==="offline" && cmd==="api_daily" && log.length===1) throw Error("network offline");
      if(mode==="zero" && cmd==="api_daily") return {daily_id:"72",record:[[{date:new Date().getDate(),signed:"0"}]]};
      if(mode==="unknown" && cmd==="api_daily_check") return {msg:"服务暂不可用"};
      return invoke(cmd,args);
    };
  },scenario);
  await page.goto("/#/home/home");
}
const calls=(page:Page)=>page.evaluate(()=> (window as any).dailyCalls as string[][]);
test("启动时过期会话只补登一次，签到使用新 Cookie",async({page})=>{
  await daily(page,"expired");
  await expect.poll(async()=> (await calls(page)).filter(x=>x[0]==="api_daily_check")).toEqual([["api_daily_check","e2e-relogin"]]);
  expect((await calls(page)).filter(x=>x[0]==="login")).toHaveLength(1);
});
test("签到提交超时后先核对日历，不重复写入",async({page})=>{
  await daily(page,"timeout");
  await expect.poll(async()=> (await calls(page)).map(x=>x[0])).toEqual(["api_daily","api_daily_check","api_daily"]);
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  expect((await calls(page)).filter(x=>x[0]==="api_daily_check")).toHaveLength(1);
});
test("断网后恢复连接，不用重启就重试签到",async({page})=>{
  await daily(page,"offline");
  await expect.poll(async()=> (await calls(page)).length).toBe(1);
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await expect.poll(async()=> (await calls(page)).map(x=>x[0])).toContain("api_daily_check");
});
test("签到日历字符串 0 表示未签",async({page})=>{
  await daily(page,"zero");
  await expect.poll(async()=> (await calls(page)).map(x=>x[0])).toContain("api_daily_check");
});
test("提交状态未知时不误报成功，恢复网络也不重复提交",async({page})=>{
  await daily(page,"unknown");
  await expect(page.getByText(/签到结果未确认/)).toBeVisible();
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await expect.poll(async()=> (await calls(page)).length).toBeGreaterThanOrEqual(4);
  expect((await calls(page)).filter(x=>x[0]==="api_daily_check")).toHaveLength(1);
});

test("首页排除非法编号与空白占位，保留名称包含 zq 的作品",async({page})=>{
  await installTauriMock(page,{latestItems:[
    {id:"zq",name:"无效编号",author:""},
    {id:"0",name:"空白作品",author:""},
    {id:"12",name:"zq",author:""},
    {id:"321",name:"zq 正常作品",author:"A"}
  ]});
  await page.goto("/#/home/home");
  await expect(page.getByText("zq 正常作品",{exact:true}).first()).toBeVisible();
  for(const title of ["无效编号","空白作品","zq"]) await expect(page.getByText(title,{exact:true})).toHaveCount(0);
});

test("下载管理可从菜单和多选删除本地文件，进度保留",async({page})=>{
  await installTauriMock(page,{
    cachedAlbums:[{aid:"123",title:"缓存一",author:"A",bytes:2000},{aid:"456",title:"缓存二",author:"B",bytes:3000}],
    nativeProgress:[{aid:"123",pageIndex:4,updatedAt:200}]
  });
  await page.goto("/#/home/cached");
  await page.getByRole("button",{name:"管理 缓存一"}).click();
  await page.getByText("删除本地文件",{exact:true}).click();
  await expect(page.getByText(/预计释放/)).toBeVisible();
  await page.getByRole("button",{name:"确认删除"}).click();
  await expect(page.getByRole("button",{name:"管理 缓存一"})).toHaveCount(0);
  await page.getByRole("button",{name:"管理",exact:true}).click();
  await page.getByText("全选当前").click();
  await page.getByText("删除所选").click();
  await page.getByRole("button",{name:"确认删除"}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__mockInvokeCalls.filter((c:any)=>c.cmd==="api_read_cache_remove").map((c:any)=>c.args.aid))).toEqual(["123","456"]);
  expect(await page.evaluate(()=>localStorage.getItem("jm_read_progress_v2:10001"))).toContain("jm:123");
});

test("选择预览作品后另存 ZIP 只包含选中项，不改原有数据",async({page})=>{
  await installTauriMock(page,{nativeProgress:[{aid:"123",pageIndex:2,updatedAt:500}]});
  await page.goto("/#/home/settings");
  await page.getByText("存储与网络",{exact:true}).click();
  await page.getByText("数据备份与清理",{exact:true}).click();
  await page.evaluate(()=>{
    const w=window as any;
    w.JMShell={pickBackup:(path:string)=>w.__jmFileDone(path?"ok":"mock.zip","")};
    const invoke=w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke=async(cmd:string,args:any)=>{
      if(cmd==="api_read_progress_import")return {extraJson:JSON.stringify({uid:"10001",version:2,progress:[
        {aid:"123",title:"旧记录",pageIndex:1,updatedAt:100},
        {aid:"456",title:"未读作品",pageIndex:8,updatedAt:400}
      ]})};
      if(cmd==="api_read_progress_export"){
        w.snapshot=JSON.parse(args.extraJson);return {path:"another.zip"};
      }
      return invoke(cmd,args);
    };
  });
  await page.getByText("选择备份",{exact:true}).click();
  const preview=page.getByRole("dialog",{name:"备份恢复"});
  await expect(preview.getByText("未读作品",{exact:true})).toBeVisible();
  await expect(preview.getByText(/第 8 页/)).toBeVisible();
  await preview.getByLabel("恢复 旧记录").uncheck();
  await preview.getByText("另存 ZIP").click();
  await expect(preview.getByText("备份已保存")).toBeVisible();
  expect(await page.evaluate(()=> (window as any).snapshot.progress.map((r:any)=>r.aid))).toEqual(["456"]);
  await preview.getByText(/移除所选/).click();
  await preview.getByText("确认移除").click();
  await expect(preview.getByText("未读作品",{exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>localStorage.getItem("jm_read_progress_v2:10001"))).not.toContain("jm:456");
});

test("手动签到与后台检查共享一次提交，签到状态及时同步",async({page})=>{
  await installTauriMock(page,{dailySignedToday:false});
  await page.goto("/#/home/daily");
  await page.getByRole("button",{name:"立即签到"}).click();
  await expect(page.locator("[data-daily-status]")).toHaveAttribute("data-daily-status","signed");
  await expect(page.locator('[data-daily-reward="coin"]')).toContainText("40");
  expect(await page.evaluate(()=> (window as any).__mockInvokeCalls.filter((c:any)=>c.cmd==="api_daily_check").length)).toBe(1);
});

test("冷启动暂时读不到系统密钥时会重新读取会话",async({page})=>{
  await installTauriMock(page,{latestItems:[{id:"999",name:"正常启动",author:"A"}]});
  await page.addInitScript(()=>{
    const value=localStorage.getItem("jm_session_v1");
    let count=0;
    localStorage.setItem("jm_session_v1","vault:mock");
    (window as any).JMShell={unseal:()=>++count>1?value:""};
  });
  await page.goto("/#/home/home");
  await expect(page.getByText("正常启动",{exact:true}).first()).toBeVisible();
});

test("覆盖仅替换选中的作品，未选中的作品和本地独有记录保留",async({page})=>{
  await installTauriMock(page,{nativeProgress:["123","456","789"].map(aid=>({aid,pageIndex:8,updatedAt:500}))});
  await page.goto("/#/home/settings");
  await page.getByText("存储与网络",{exact:true}).click();
  await page.getByText("数据备份与清理",{exact:true}).click();
  await page.evaluate(()=>{
    const w=window as any;
    w.JMShell={pickBackup:()=>w.__jmFileDone("mock.zip","")};
    const original=w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke=async(cmd:string,args:any)=>{
      if(cmd==="api_read_progress_import")return {extraJson:JSON.stringify({uid:"10001",version:2,progress:[
        {aid:"123",title:"甲",pageIndex:1,updatedAt:100},
        {aid:"456",title:"乙",pageIndex:3,updatedAt:400}
      ]})};
      if(cmd==="api_read_progress_replace"){
        sessionStorage.setItem("applied",JSON.stringify(Object.fromEntries(args.entries.map((r:any)=>[r.aid,r.pageIndex]))));
        return;
      }
      return original(cmd,args);
    };
  });
  await page.getByText("选择备份",{exact:true}).click();
  await page.getByLabel("恢复 甲").uncheck();
  await page.getByText("覆盖恢复").click();
  await page.getByText("确认覆盖").click();
  await expect.poll(()=>page.evaluate(()=>JSON.parse(sessionStorage.getItem("applied")||"{}"))).toEqual({"123":8,"456":3,"789":8});
});

test("关注页默认显示作者，检查更新后直接打开未读章节",async({page})=>{
  await installTauriMock(page,{favorites:[{aid:"123",title:"连载中",author:"mock"}],
    nativeProgress:[{aid:"123",pageIndex:2,updatedAt:500,chapterId:"123"}],
    albumSeries:[{id:"123",sort:1},{id:"456",sort:2}]});
  await page.goto("/#/home/following");
  await expect(page.getByRole("button",{name:"关注作者",exact:true})).toHaveAttribute("aria-pressed","true");
  await page.getByRole("button",{name:/最近更新/}).click();
  await page.getByRole("button",{name:"阅读新章节"}).click();
  await expect(page).toHaveURL(/reading\/123\/456/);
});
