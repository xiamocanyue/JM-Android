import {test, expect} from "@playwright/test";
import {installTauriMock} from "./support/tauriMock";

const home = "/#/home/home";
const item = (id:string,name:string,category:string,author="A") => ({id,name,author,category:{title:category}});
test("日漫迁移到短篇，三个分类走官方接口，切到榜单恢复全部",async({page})=>{
  await installTauriMock(page, {
    latestItems:[item("1","综合作品","韓漫")],
    categorySearchItemsBySlug:{
      short:[item("2","短篇作品","短篇")],
      single:[item("3","单本作品","單本")],
      doujin:[item("4","同人作品","同人")],
    }
  });
  await page.addInitScript(()=>localStorage.jm_home_filter="日漫");
  await page.goto(home);
  await expect(page.getByText("短篇作品",{exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"短篇",exact:true})).toHaveAttribute("aria-pressed","true");
  for (const [label,title] of [["单行本","单本作品"],["同人","同人作品"],["日榜","综合作品"]]) {
    await page.getByRole("button",{name:label,exact:true}).click();
    await expect(page.getByText(title,{exact:true})).toBeVisible();
  }
  expect(await page.evaluate(()=>(window as any).__mockInvokeCalls.filter((c:any)=>c.cmd==="api_category_search").map((c:any)=>c.args.category))).toEqual(["short","single","doujin","0"]);
});

test("单行本 500 自动补试一次，后续仍失败保留重试入口",async({page})=>{
  await installTauriMock(page,{categorySearchItemsBySlug:{single:[item("1","已恢复","單本")]}});
  await page.addInitScript(()=>{
    localStorage.jm_home_filter="单行本";
    const w=window as any, invoke=w.__TAURI_INTERNALS__.invoke;
    w.attempts=0;
    w.__TAURI_INTERNALS__.invoke=async(cmd:string,args:any)=>{
      if(cmd==="api_category_search" && ++w.attempts<=2)throw Error("HTTP 500（服务暂时不可用）");
      return invoke(cmd,args);
    };
  });
  await page.goto(home);
  const retry=page.getByRole("button",{name:"重试",exact:true});
  await expect(retry).toBeVisible();
  expect(await page.evaluate(()=>(window as any).attempts)).toBe(2);
  await retry.click();
  await expect(page.getByText("已恢复",{exact:true})).toBeVisible();
});

test("优先标签用于检索，屏蔽标题、作者、对象标签与无法核验的作品",async({page})=>{
  await installTauriMock(page,{searchItems:[
    item("101","合格作品","短篇"),
    item("102","旅行记","短篇"),
    item("103","作者需屏蔽","短篇","其他、Alice"),
    item("104","标签需屏蔽","短篇"),
    item("105","标签格式异常","短篇")
  ]});
  await page.addInitScript(()=>{
    const w=window as any,invoke=w.__TAURI_INTERNALS__.invoke;
    localStorage.jm_recommend_priority_tags_v1=JSON.stringify({"10001":["自然"]});
    localStorage.jm_recommend_muted_tags_v1=JSON.stringify({"10001":["旅行","ＡＬＩＣＥ"]});
    w.__TAURI_INTERNALS__.invoke=async(cmd:string,args:any)=>{
      if(cmd==="api_album")return {tags:args.id==="104"?[{name:"旅行"}]:args.id==="105"?[{}]:["风景"]};
      return invoke(cmd,args);
    };
  });
  await page.goto(home);
  await expect(page.getByText("合格作品",{exact:true})).toBeVisible();
  for(const name of ["旅行记","作者需屏蔽","标签需屏蔽","标签格式异常"])await expect(page.getByText(name,{exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>(window as any).__mockInvokeCalls.find((c:any)=>c.cmd==="api_search").args.searchQuery)).toBe("自然");
});

test("缓存推荐先核验屏蔽词，进度同步后移除已读",async({page})=>{
  await installTauriMock(page,{nativeProgress:[{aid:"201",updatedAt:50,pageIndex:2}]});
  await page.addInitScript(()=>{
    const w=window as any,invoke=w.__TAURI_INTERNALS__.invoke;
    const now=Date.now();
    localStorage.jm_recommend_muted_tags_v1=JSON.stringify({"10001":["旅行"]});
    localStorage.jm_album_tags_cache_v1=JSON.stringify({
      "201":{tags:["自然"],savedAt:now},"202":{tags:["旅行"],savedAt:now},"204":{tags:["自然"],savedAt:now}
    });
    localStorage["jm_home_recommend_v1:10001"]=JSON.stringify({savedAt:now,prefKey:'[["旅行"],[]]',
      items:["201","202","203","204"].map(aid=>({aid,title:"缓存"+aid,author:"A",cover:"https://example.invalid/"+aid}))});
    w.__TAURI_INTERNALS__.invoke=async(cmd:string,args:any)=>{
      if(cmd==="api_read_progress_list")await new Promise(resolve=>w.release=resolve);
      if(cmd==="api_favorites")throw Error("offline");
      return invoke(cmd,args);
    };
  });
  await page.goto(home);
  await expect(page.getByText("缓存201",{exact:true})).toBeVisible();
  for(const id of [202,203]) await expect(page.getByText("缓存"+id,{exact:true})).toHaveCount(0);
  await page.evaluate(()=>(window as any).release());
  await expect(page.getByText("缓存201",{exact:true})).toHaveCount(0);
  await expect(page.getByText("缓存204",{exact:true})).toBeVisible();
});

test("批量屏蔽去重、移除优先冲突并隔离账号",async({page})=>{
  await installTauriMock(page,{});
  await page.addInitScript(()=>{
    localStorage.jm_recommend_priority_tags_v1=JSON.stringify({"10001":["旅行","自然"]});
    localStorage.jm_recommend_muted_tags_v1=JSON.stringify({"20002":["保留"]});
  });
  await page.goto("/#/home/settings");
  await page.getByText("偏好设置",{exact:true}).click();
  await page.getByText("推荐偏好",{exact:true}).click();
  await page.getByLabel("手动输入推荐标签").fill("旅行，夜景、ＡＢＣ,abc");
  await page.getByRole("button",{name:"屏蔽",exact:true}).click();
  expect(await page.evaluate(()=>JSON.parse(localStorage.jm_recommend_muted_tags_v1))).toEqual({"10001":["旅行","夜景","ABC"],"20002":["保留"]});
  expect(await page.evaluate(()=>JSON.parse(localStorage.jm_recommend_priority_tags_v1))).toEqual({"10001":["自然"]});
});
