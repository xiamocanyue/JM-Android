# 09 · 开机自动登录失效（冷启动被误判成「账号失效」）

## 现象

真机反馈：**打开 App 不能自动登录了**，每次都停在登录页。

设备上装的是 `redesign7`（`jm-0.1.25-redesign7-universal.apk`），对应仓库 `c7ed67a`
「refactor: 全面优化启动流程、交互体验与页面容错」。也就是说这条链路是那个提交新写的：

- 启动时如果本地会话不是「真实账号会话」，就先做一次**静默补登**（用保存的账密重新
  `invoke("login")`），结果出来之前不放人进主界面；
- 补登有前端超时，`SILENT_LOGIN_TIMEOUT_MS = 10_000`；
- 补登**任何**失败（包括超时、断网）都会 `clearSession()` + `setSession(null)`，也就是
  「当作登录态失效」。

## 根因

三层叠加，最后落在「把超时当成密码错」上：

1. **原生侧没有请求超时。** `http_client()` 只 build 了一个 `reqwest::Client`，没有任何
   `connect_timeout` / `timeout`。`login` 又会按 `api_base_candidates()` 把所有候选域名
   **逐个**试一遍，一个死域名（TCP 被丢包、DNS 黑洞）就能挂到系统自己放弃为止——几十秒
   起步，比前端那 10 秒长得多。
2. **前端等不住。** 10 秒一到 `withTimeout` 抛 `自动登录超时，请手动登录`。
3. **超时被当成凭据失效。** `catch` 里不分类型，一律 `clearSession()`。于是
   「网络慢」被记成「登录态失效」，用户被踢回登录页；下次启动会话已空，再补登、再超时、
   再被清 —— 稳定复现「每次都要手动登」。

顺带还发现一条同类路径：`login` 里 `serde_json::from_slice` 直接 `map_err(...)?` 返回，
只要某个域名返回的是 HTML（被劫持、运营商拦截页、假域名），整个登录就立刻失败，同样会被
前端判成凭据失效并清会话。

## 修复

### 原生侧（`jm/src-tauri/src/lib.rs`）

| 位置 | 改动 |
| --- | --- |
| `http_client()` | 加 `.connect_timeout(5s)` + `.timeout(12s)`：任何请求都不再无限等 |
| `login()` | 域名扫描加**整体预算 20 秒**（`Deadline`），超预算就停手，把已有错误抛回前端 |
| `login()` | 响应不是 JSON 时改成**换下一个域名重试**（还有候选才重试），不再直接失败 |

这样最坏情况「所有域名都死」也能在 20 秒内出结果，且错误串是
`request failed: …` / `http status 502` / `invalid json response: …` 这类**明确的网络类**
错误，前端据此分类。

### 前端（`jm/src/App.tsx`）

- `SILENT_LOGIN_TIMEOUT_MS`：10s → **25s**（比原生 20 秒预算略宽，留出 IPC 抖动余量），
  文案抽成 `SILENT_LOGIN_TIMEOUT_MESSAGE`。
- 新增 `isTransientLoginError(msg)`：把「网络/域名问题」和「账号密码问题」分开。命中
  `超时 / timeout / timed out / request failed / connect / http status / network / dns /
  offline / failed to fetch / invalid domain / invalid json response /
  failed reading response body`。
- `silentReLogin()` 的 `catch` 分两支：
  - **网络类**：只提示 `自动登录未完成：…`，**不**清会话、**不**清凭据，并且把
    `silentLoginCountRef` 回退一格（这一趟不算一次尝试），手里的旧会话继续用；
  - **账号密码类**：仍然 `clearSession()` + `clearBackendSession()` + `setSession(null)`，
    回登录页等用户改密码。

`jm_auto_login` / `jm_save_password` / 用户名 / 密码（base64）在任何分支都不会被删——
只有「真失效」才清会话本身。

### 顺带修的一个交互竞态

`ReadingPage` 的键盘监听（Esc 开菜单、Backspace 返回、方向键切话）原来是 `useEffect`，
要等首帧之后的被动 effect 才挂上。首帧刚画完就按键（慢机、连按、自动化测试并发时）
会**丢键**：菜单怎么按都不出来。改成 `useLayoutEffect`——DOM 提交后、绘制前就绑定，
观察得到界面的人一定按得动。

## 错误分类表

| 原生返回 | 含义 | 前端动作 |
| --- | --- | --- |
| `request failed: …`（连接/DNS/超时） | 网络问题 | 保留凭据与旧会话，提示后继续用 |
| `http status 5xx` | 服务端/网关问题 | 同上 |
| `body indicates invalid domain` | 试到了假域名 | 同上 |
| `invalid json response: …` | 被拦截页/劫持 | 同上 |
| `账号或密码错误`（后端 `code != 200` + `error_msg`） | 真失效 | 清会话回登录页 |

## 验证

```powershell
cd jm-tauri-main/jm
pnpm exec tsc --noEmit
pnpm exec playwright test          # 56 passed
cd src-tauri; cargo check          # Finished dev profile
```

三条回归用例（`e2e/app-ui.spec.ts`，配套 mock 新增 `loginFailKind` / `loginFailMessage`）：

1. `自动登录遇到网络失败时保留凭据，不把用户踢回登录页`——断言
   `jm_auto_login` / `jm_save_password` / 用户名 / 密码四项都还在；
2. `自动登录因账号密码错误失败时才清掉登录态`——断言会话被清、登录表单出现；
3. `自动登录遇到拦截页（非 JSON 响应）时同样保留凭据`——覆盖 `invalid json response`。

另外把两条老的阅读器用例（`app-ui.spec.ts` 「desktop reader shortcuts…」、
`android-shell.spec.ts` 「阅读器进沉浸模式…」）里「按完立刻断言」的地方改成
`expect.poll`，因为它们的失败全部来自上面那个丢键竞态与「卸载发生在路由切换之后」。

## 产物

**`out/jm-0.1.25-redesign8a-arm64.apk`**（装这个）

| 项 | 值 |
| --- | --- |
| 包名 / 版本 | `com.aa.jm` · `0.1.25+redesign8a`（versionCode `1784900015`） |
| ABI | `arm64-v8a` |
| 大小 | 20.17 MB |
| sha256 | `186083a370c986a3c8789ea44b54a95c1bf3e54528c0742a985b4f4151eec285` |
| 签名 | v2 校验通过，证书 SHA-256 `cfadb4b5…4621b`（与原 APK 一致，可直接覆盖安装） |

内含：批次 8 的全部前端改动 + 本批自动登录修复 + 编译通过的 Kotlin
（`MainActivity.kt` 里 `event.repeat` 那个编译错误已修，见 [`08-android-device.md`](./08-android-device.md)）。
`.so` 里能查到 `sweep budget exhausted` / `invalid json response` 等本次新增的 Rust 分支字符串。

### 教训：第一次打的 redesign8 包是坏的（1784900014，作废）

绕开 `tauri android build` 手工 `cargo build` 时**必须显式带 `--features tauri/custom-protocol`**。
这个 feature 决定 `generate_context!` 走哪条路：不开就是 dev 模式 —— 前端资产**完全不嵌入**，
WebView 启动即去连 `devUrl`，真机上表现为：

```
Failed to request http://localhost:1420/: error sending request for url (...)
```

第一版包验证时只查了 Rust 字符串和 dex 桥方法，没查「资产是否真的嵌入」
（查 `.so` 里有没有 `dist/assets` 里的 JS 文件名即可），漏掉了。redesign8a 补上：

| 检查项 | 坏包（0014） | 好包（0015） |
| --- | --- | --- |
| `.so` 含 `index-CuIRVeDA.js`（前端资产名） | ❌ | ✅ |
| 运行时入口 | dev URL | `tauri://localhost` |

另一个手工构建的坑：`tauri.properties`（versionName/versionCode）平时由 CLI 从
`tauri.override.json` 重新生成，绕开 CLI 时要**手动同步**，否则打的包还是旧版本号。

## 还没做

- **冷启动最坏等待仍是 20 秒**（所有域名都死时）。要更快只有两条路：把启动的
  「等补登结果」改成「最多等 N 秒就先进书架、拿到会话再刷新」，或者把候选域名探测
  放到后台。前者会改动启动流程与现有 e2e 用例（`app-ui.spec.ts` 「启动时自动登录」
  那条钉的就是「先等结果再放行」），需要单独确认。
- **只出了 arm64 包**。armeabi-v7a / x86 的 `jniLibs` 还是 10-24 的旧产物，真要打
  四合一 universal 包，得对另外三个 target 各跑一遍 `cargo build --release`（每条约 5 分钟）。
- 本机 Gradle 的绕行方案（四个可写位置搬迁 + `-x :app:rustBuildArm64Release`）记在
  [`04-build-and-release.md`](./04-build-and-release.md) 的「本机构建环境」一节。

