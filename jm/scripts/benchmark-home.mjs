// Run after npm run build, using a Node version that can import TypeScript.
import { preview } from "vite";
import { chromium } from "@playwright/test";
import { installTauriMock } from "../e2e/support/tauriMock.ts";

const origin = "http://127.0.0.1:42825/";
const server = await preview({preview: {port: 42825, strictPort: true, host: "127.0.0.1"}});
let browser;
try {
  browser = await chromium.launch({channel: "chrome", headless: true});
  for (const mode of ["normal", "directCategory", "slowHistory", "slowFeed", "slowCover"]) {
    const results = [];
    for (let sample = 0; sample < 3; sample++) {
      const page = await browser.newPage({viewport:{width:390, height:844}});
      await page.route("**/*", r => r.request().url().startsWith(origin) ? r.continue() : r.abort());
      await installTauriMock(page, {favorites:[{aid:"87654", title:"fav", author:"Author"}]});
      await page.addInitScript(({mode,filter}) => {
        const original = window.__TAURI_INTERNALS__.invoke;
        const marks = window.marks = {title:0, img:0};
        if (mode === "directCategory") localStorage.setItem("jm_home_filter", filter);
        const obs = new MutationObserver(() => {
          if (!marks.title && document.body?.textContent?.includes("TITLE-")) {
            marks.title = Math.round(performance.now());
          }
        });
        obs.observe(document,{childList:true, subtree:true});
        document.addEventListener("load", e => {
          if (e.target.tagName === "IMG" && !marks.img) marks.img = Math.round(performance.now());
        }, true);
        window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
          if (cmd === "api_category_search") {
            const p = Number(args.page);
            await new Promise(r => setTimeout(r, mode === "slowFeed" ? 800 : 150));
            return {total:100, content:Array.from({length:20},(_,i)=>({
              id:String(p*100+i), name:"TITLE-"+p+"-"+i, author:"A", category:args.category === "doujin" ? filter : "OTHER"
            }))};
          }
          if ((mode === "slowCover" && cmd === "api_cover_cache") ||
              (mode === "slowHistory" && cmd === "api_read_progress_list")) {
            await new Promise(r => setTimeout(r,650));
          }
          return original(cmd,args);
        };
      }, {mode, filter:"同人"});
      await page.goto(origin+"#/home/home");
      for (const pass of ["cold", "warm"]) {
        if (pass === "warm") await page.reload();
        await page.waitForFunction(() => window.marks.title > 0 && window.marks.img > 0, null, {timeout:4500});
        const {title,img} = await page.evaluate(() => window.marks);
        results.push([pass,title,img]);
      }
      await page.close();
    }
    console.log(mode, JSON.stringify(results));
  }
} finally {
  await browser?.close();
  await server.close();
}
