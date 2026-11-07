# 真机专项：Android 视觉与交互

> 面向 **Android 真机（System WebView + edge-to-edge）** 的一批修复与增强。
> 桌面窗口/浏览器不受影响：所有原生相关的行为都以「桥是否存在」为开关，
> 没有桥时全部退化为 no-op（这一点有专门的 e2e 用例守着）。

## 一、返回键：不再一按就退出应用

### 根因

Tauri 生成的 `TauriActivity` 写死了 `handleBackNavigation = false`，它自己也**不注册任何返回回调**；
wry 只在 `handleBackNavigation = true` 时才把返回键交给 WebView 历史。
更关键的是 **Android 15（API 35）起预测式返回默认开启**：返回手势走 `OnBackInvokedCallback`，
生成代码里那条 `onKeyDown(KEYCODE_BACK)` 分支在真机上**根本不会被执行**，于是未处理的返回 = `finish()`。

现象：读到一半按返回 → 直接回到桌面（而不是回详情页）；阅读菜单打开时同样退。

### 修法（两侧）

原生（`MainActivity.kt`）：注册 `OnBackPressedCallback`，这条路径在预测式返回下也会被调用。

```
无 JS 处理器  →  webView.canGoBack() ? goBack() : finish()      // 与浏览器历史一致
有 JS 处理器  →  先问 window.__jmConsumeBack()，返回 true 就什么都不做
```

前端（`src/platform/shell.ts`）：`registerBackHandler(handler)` / `consumeBack()`；
注册时通过 `JMShell.setBackInterception(true)` 告诉原生「这一页要自己处理」，
所以绝大多数页面依然是**同步**走 WebView 历史，没有多余的 JS 往返。

阅读页用它来实现「返回先关菜单」：菜单打开时注册一个返回处理器，返回手势只关菜单，不动路由。

> `handleBackNavigation` 是 final `val`，`MainActivity` 无法覆写，只能自己注册回调 —— 这是唯一可行的做法。

## 二、沉浸式阅读 / 常亮 / 音量键翻页

三件事都在原生实现，前端通过 `JMShell` 调用：

| 能力 | 原生做法 | 前端入口 |
| --- | --- | --- |
| 沉浸模式 | `hide/show(systemBars())` + `BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE` | 进入阅读页 `setImmersive(true)`，离开还原 |
| 屏幕常亮 | `FLAG_KEEP_SCREEN_ON` | 进入阅读页开，离开关 |
| 音量键翻页 | 接管 `onKeyDown` 的 VOLUME_UP/DOWN → `window.__jmVolumeKey(±1)` | 设置里开启后注册处理器 |

几个刻意的选择：

- **沉浸式默认开启、可关**：阅读器要的是整块屏幕；隐藏系统栏后 edge-to-edge 插件上报的 insets 变成 0，
  `--safe-area-*` 自动塌成 `0px`，安全区内边距跟着消失 —— 不需要额外判断。
  从屏幕边缘上滑可临时唤出系统栏。设置项：**设置 · 阅读体验（Android）· 沉浸式阅读**。
- **音量键翻页默认关闭**：阅读时大多数人还是把音量键当音量键用，所以这是显式选择；
  只有在阅读页且开关打开时，原生才会吞掉音量键（否则完全交还系统音量流）。
- 音量键**忽略长按重复**（`event.repeat`），避免一按住就飞过一整话。
- 日期键盘习惯：**音量上加 = 上一页，音量下减 = 下一页**。

## 三、安全区（状态栏 / 导航栏 / 横屏刘海）

### 3.1 `.safe-area-top` 会吃掉页面自己的 `p-4`

该规则写在 `@tailwind utilities` **之后**，同特异性下后写者胜 ⇒ `p-4` 的 `padding-top` 被整条替换成
「只有状态栏高度」。桌面（inset = 0）表现为标题贴着顶边，手机表现为标题紧贴状态栏、没有 16px 呼吸。

```
.safe-area-top { padding-top: calc(var(--safe-area-top, 0px) + 1rem); }
@media (min-width: 640px) { … + 1.5rem }   /* 对齐 sm:p-6 */
```

### 3.2 滚动时内容会从状态栏下面穿过去 → 顶部遮罩

`safe-area-top` 只把页面**起点**推下去，页面滚动起来照样从透明状态栏底下穿过。
新增全局 `.jm-status-scrim`（`position: fixed`，高度 = `--safe-area-top`）：

- 高度就是 inset 本身 ⇒ 桌面/浏览器是 `0px`，完全不存在；
- 沉浸模式下 inset 变 0 ⇒ 自动消失；
- **阅读路由有意排除**（`App.tsx` 里判断 `/reading/`）：阅读器要的是整屏出血。

### 3.3 横屏刘海：左右 inset 真正接上

插件一直在注入 `--safe-area-inset-left/right`，但 CSS 只有 top/bottom。

- `#root` 加左右 padding：所有页面的**流式内容**自动让开挖孔/圆角；
- `.mobile-bottom-nav`、阅读页的页码胶囊 / 载入信息胶囊 / 底部弹层是 `position: fixed`，
  对它们来说视口才是包含块，必须各自 inset。

### 3.4 底部安全区终于被用上

`.safe-area-bottom` 此前定义了但**全项目无人使用**，于是：

- 阅读页最后一页的图片底部、详情页最后一条评论，永远压在导航栏下面且已到底、滚不上来；
- 登录页「跳过登录」、错误页按钮、弹窗底部按钮在矮屏/横屏会被导航栏盖住。

现在阅读页、详情页、登录页、错误页根节点都加了 `safe-area-bottom`；弹窗走新类 `.jm-safe-bottom`
（同时让开导航栏与键盘），阅读页底部弹层走 `.jm-sheet-bottom`（用 `max()` 取导航栏与键盘高度的较大者，
因为键盘弹出时导航栏 inset 通常被 IME 吃掉了）。

## 四、软键盘

Android 的 IME 是**画在 WebView 上面**的（edge-to-edge + `setDecorFitsSystemWindows(false)`），
布局视口不会变小，插件只能把键盘高度报成 CSS 变量（`--keyboard-height` + `safeAreaChanged` 事件）。
这一批把它真正用起来了（`src/platform/shell.ts` → `html.jm-keyboard-open`）：

| 问题 | 修法 |
| --- | --- |
| 登录页等「文档高度 = 视口高度」的页面没有滚动余量，密码框与登录按钮落在键盘下面 | `html.jm-keyboard-open body { padding-bottom: 键盘高 }`：把缺的高度还给文档 |
| 底部固定弹层（阅读菜单）是 fixed，文档 padding 推不动它 | `.jm-sheet-bottom` 自己抬到键盘之上 |
| 悬浮底栏在键盘后面（动画期间会闪一下） | 键盘弹出时显式隐藏它（和 Chrome 隐藏工具栏同理） |
| 输入框 13–14px ⇒ WebView 聚焦时**整页放大**且收键盘后不回弹 | 仅在 Android shell 下把 `input/textarea/select` 提到 `16px`（`html[data-shell="android"]` 提高特异性，不用 `!important`；桌面仍是紧凑的 13px 视觉） |
| 代理地址 / UA 被输入法首字母大写、拼写纠正 | `inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false}` |
| 搜索框的 IME 回车键显示「回车」而非「搜索」 | `type="search" enterKeyHint="search"` |
| 登录表单被输入法自动大写/纠正 | 共用 `TextInput` 统一加 `autoCapitalize="none" autoCorrect="off" spellCheck={false}` |
| 聚焦到被键盘遮住的输入框 | 键盘弹出 `350ms` 后把该输入框 `scrollIntoView({ block: "center" })` |

## 五、触摸交互

| 问题 | 修法 |
| --- | --- |
| 双击被 Chromium 当成**双击缩放**（阅读器里「开/关菜单」两下 ⇒ 整页放大卡住） | 交互元素统一 `touch-action: manipulation`；阅读器容器原本在首尾用 `auto`，改成 `manipulation` |
| 触摸端几乎没有按压反馈（全项目只有 2 处 `active:`，`hover:` 有 150+） | 全局 `button/a/[role=button]/[role=tab]:active { opacity: .72 }` |
| 长按按钮/底栏/列表行弹出文本选择手柄与复制菜单，吞掉点击并留蓝色选区 | 交互外壳 `user-select: none` + `-webkit-touch-callout: none`；需要可复制的正文用 `.selectable` 放开 |
| 长按阅读页图片弹出 Android 原生「保存图片 / 图片搜索」 | 阅读页图片 `pointer-events: none`（`draggable=false` 只管桌面拖拽，`-webkit-touch-callout` 在 Android 无效）；点击照样冒泡到容器切菜单 |
| 内层滚动区到边界后手势穿给整页（还有边缘发光） | 滚动容器 `overscroll-behavior: contain` |
| 点击目标过小 | 列表/卡片切换按钮 28→36px；收藏页批量勾选 16→32px；搜索记录删除 20→28px（相邻按钮不重叠） |

## 六、真机视觉细节

| 问题 | 修法 |
| --- | --- |
| 深色下启动页「手动登录」卡片是**白底白字** | 深色映射补上 `bg-white/90`（此前只有 `bg-white`、`bg-white/95`） |
| 深色下错误/提示面板仍是刺眼亮块，「已保存」这类文字几乎看不见 | 深色映射补齐 `bg-red-50/100`、`amber/emerald/teal-50`、对应 `border-*-200` 与 `text-*-600/700/800` |
| 设置页「清除缓存」帮助气泡在 360px 宽下横向溢出、整页能左右拖 | 改为贴右对齐 + 宽度 `min(320px, 90vw)` |
| 搜索列表元信息不截断，长作者+分类折成 2–3 行 | 加 `truncate` |
| 阅读页虚拟列表按写死的 1060px 估页高（手机上实际约 500–600px）⇒ 快速滑动/续读时画面跳动 | 估高按 `min(900, 视口 - 页面内边距) × 1.5` 算；未测量的页优先复用**上一张已测页**的高度 |
| 阅读页「第 N 话」气泡 / 载入信息 / 页码胶囊落在状态栏、导航栏里 | 三处 fixed/sticky 改用 `calc(var(--safe-area-*,0px) + …)`；页码加 `tabular-nums` 防止宽度跳动 |
| 章节顶部随便一碰就闪绿色「下拉刷新完成」胶囊（文案也错） | 只在真的下拉（`pullDistance > 0`）时显示；文案改为「下拉刷新」 |
| 顶部「先下拖再上滚」的同一次手势推不动（Blink 一旦 cancel 就不再启动滚动） | `preventDefault` 加 8px 死区 |
| 主页内容再少也比视口高一个状态栏，产生"假滚动" | 去掉 `min-h-[calc(100vh-8rem)]`（桌面本来就被 `md:min-h-0` 抵消，无变化） |

## 七、生命周期（Android 会杀进程）

| 问题 | 修法 |
| --- | --- |
| 阅读进度有 400ms 去抖，卸载时直接 `clearTimeout` ⇒ 翻完立刻返回/锁屏被杀，下次回到旧页 | 把待写入保留为闭包，`visibilitychange(hidden)`、`pagehide`、卸载三处 flush；Android 后台会冻结定时器，不能等 |
| 收藏页滚动位置只在卸载时写（进程被杀时根本不跑） | 改为滚动时写（250ms 节流）+ `pagehide` |
| 主页分类筛选每次返回都重置为「全部」 | 筛选写入 `localStorage`，进入时恢复 |

## 八、验证

- `pnpm build`（tsc + vite）通过；
- 新增 `e2e/android-shell.spec.ts`（8 个用例，Playwright 移动视口 412×915 + 触摸）：
  用 `addInitScript` 注入假的 `window.JMShell` 与 `safeAreaChanged` 事件，
  其余全部走真实代码路径 —— 安全区组合、键盘让位、遮罩增减、阅读页沉浸/常亮/返回、
  Android 设置项持久化与音量键翻页、以及**没有桥时完全惰性**。

| 用例 | 断言要点 |
| --- | --- |
| 平台标记与安全区 | `data-shell="android"`、`padding-top = 24 + 16`、底栏 `bottom = 48 + 8`、遮罩高 24px、横屏 `#root` 与底栏左右各 40px |
| 输入框不放大 | Android 下 `input` 计算字号 = 16px、按钮 `touch-action: manipulation` |
| 软键盘 | 键盘高 320 ⇒ `html.jm-keyboard-open`、`body padding-bottom = 320px`、底部弹层 `bottom: 0 → 320 → 48` |
| 沉浸与返回 | 进阅读页 `setImmersive(true)`/`setKeepScreenOn(true)`；无处理器时 `__jmConsumeBack()` 为 false；菜单打开时返回 true 且菜单关闭；离开时两者还原为 false |
| 遮罩与图片 | 阅读路由无 `.jm-status-scrim`；阅读图片 `pointer-events: none`；容器 `touch-action: manipulation` |
| Android 设置项 | 只在有桥时出现；默认「沉浸式开、音量键关」；切换写入 `localStorage` 并影响阅读页（不再调用沉浸、`setVolumeKeyPaging(true)`、`__jmVolumeKey(±1)` 产生上下滚动） |
| 无桥惰性 | 无 `data-shell`、遮罩 0px、底栏 `bottom = 8px`、无 Android 设置项、输入框仍是 13px |
| 点击目标 | 列表/卡片切换按钮高度 ≥ 36px |

### 原生侧（Kotlin）：已编译，并抓到一个真实编译错误

`MainActivity.kt` 这次真的过了一遍 `:app:compileUniversalReleaseKotlin`（怎么让 Gradle 跑起来见
[`04-build-and-release.md`](./04-build-and-release.md) 的「本机构建环境」一节），第一次是**红的**：

```
app\src\main\java\com\aa\jm\MainActivity.kt:116:20: error: unresolved reference.
  None of the following candidates is applicable because of receiver type mismatch:
  public fun CharSequence.repeat(n: Int): String defined in kotlin.text
        if (event?.repeat == true) return true
```

原因很直白：音量键的「按住连发」在 Web 世界里是 `KeyboardEvent.repeat`，Android 的 `KeyEvent`
**没有** `repeat`，只有 `repeatCount`。Kotlin 于是把 `.repeat` 当成 `CharSequence.repeat(Int)`
去解析，报了个看起来莫名其妙的错误。已改为：

```kotlin
if ((event?.repeatCount ?: 0) > 0) return true
```

修完 `BUILD SUCCESSFUL`，APK 也出来了（`out/jm-0.1.25-redesign8-arm64.apk`）。也就是说：**凡是
碰 Kotlin 的批次，都要真跑一次 `compileReleaseKotlin` 才算验证过**，逐行复核是不够的——这条
bug 正是复核时漏掉的。

## 九、本次没有做（有意留下）

- **点按翻页**：阅读页目前只有中部 15–85% × 20–85% 区域响应「开/关菜单」，顶部 20% / 底部 15% 是死区；
  加区域翻页会改变现有手感，需要单独确认手势分配（与上/下拉刷新、音量键翻页的优先级一起定）。
- **`overscroll-behavior-y: none`**：顶部下拉时系统的边缘拉伸/发光与自绘绿色胶囊会同时出现，属观感取舍。
- **阅读页 `<img>` 的 IntersectionObserver 回调是空函数**、`src/reading/descramble.ts` 无引用 —— 死代码，清理与本次专项无关。
- **Escape 键**在阅读页是「打开菜单」（外接键盘场景），不是关闭；保持原行为。