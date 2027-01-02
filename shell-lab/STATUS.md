# shell-lab 实验记录（STATUS）

> 每次推进记：卡在哪、补了什么 stub、到哪一步。对应 README「每前进一段就记录」。

## 当前状态一览（2026-12-31 更新）

| 里程碑 | 状态 | 证据/备注 |
| --- | --- | --- |
| M0 引擎 boot / 假 WebGL | ✅ | Cocos 2.4.6 初始化成功，场景加载无 ReferenceError |
| M1 主循环 | ✅ | rAF 驱动，Launch → Home 全任务链跑完 |
| M2 连服 + 登录 | ✅ | Node 内置 WebSocket（无 Origin）握手成功，登录包发出、快照返回 |
| M3 进主城 | ✅ | Home 场景节点齐全；60s 短跑稳定 |
| M3 心跳 ≥10 分钟 | ✅ | 干净 11 分钟长跑（`heartbeat-run.log`）：主/推送两通道各 open 1 次，close=0、error=0，无自动重登，frameCount 33895（≈51fps），errorCount=0 |
| 第二步（协议层） | ✅ 只读闭环 | `--pcc`：net.install 成功、secondary=ok、reactor 激活、841 req/resp 闭环、activityHub 26 活动投影 |
| 第二步（dashcam 逐键对拍） | ✅ 首轮完成 | 用 `dashcam/rec/dashcam-rec-20261231T090657-*.ndjson` 的 3 段打野对拍：906 请求体逐字一致，902 键集/顺序一致（值差异仅来自账号预设） |
| 第二步（真实写 feat） | ✅ auto-hunt 实测 | 沙箱内 `feats/player/auto-hunt` 真实发 906→902，服务端 `status=0` 接单（`marchId=4997235224525884480`），KVK C8 `kvk:9201` |
| 账号目录 + 持久化存储 | ✅ 已实现并实测 | `--account <别名>` → `accounts/<别名>/{cred,meta,storage}.json`；游戏 localStorage 31 键 + bridge 数据 blob 跨重启保留；`scripts/account.mjs add/list/show` |
| 账号管理页复用 popup | ✅ 已完成 | `scripts/build-web.mjs` 从 `extension/src/popup.html`+`popup.js` 打包，注入 `chrome-shim.js` 适配；`serve-cockpit.mjs` 提供 `/accounts` 与 `/api/storage` |
| 实例控制 API | ✅ 基础可用 | `boot.mjs --control-port`：`/api/status`、`/api/features`、`/api/bridge`（账号模式读写 storage.json 的 bridge 段）、`/api/feat/config`（调 reactor.setConfig）；实测 76 feat、bridge 往返、未知 feat 报错 |
| cockpit 总览页（新页面） | ✅ 基础版 | `/` 独立新页面（`web/cockpit/`）：账号卡片（别名/UID/区服/平台/存储键数），链接到 `/accounts`；实例运行态待接入 |
| 功能配置面板复用 | ✅ 已人工点验 | 实例侧 `/api/panel/snapshot` 视图快照已实测（79 条目/4 组/autoHunt catalog+computed）；浏览器 `/panel` 复用 `core/ui/*` 页面已由用户在浏览器打开点验，数据基本正常；`/api/feat/panel-config` 保存链路已接 |
| dashcam 抓包程序复用 | ✅ 已实测 | 扩展 `net-collect`/`log-collect` + 共享 `core/dashcam-forward.js` 原样跑在沙箱；mock 接收器实测 5 批（ingest 2 批 14 行 / log 3 批 25 行）HTTP 200，真实 UID 头；Rust 接收端无需改动 |
| 远程访问（非 127.0.0.1） | ✅ 已收口 | 浏览器只访问 cockpit 同源 `/instance-api/*`，由 cockpit 服务端反代到内部实例（`--instance-api`，默认 `127.0.0.1:8787`）；无需放开实例控制端口 |
| 扩展更新同步 | ✅ 已建基线 | `scripts/build-all.mjs` 从 `extension/src` 重打包并写 `build/build-info.json`（版本/通道/源码 hash）；`/api/meta` 返回 `extensionStale`，启动日志提示过期 |
| Rust deno_core 宿主 | ✅ 完整闭环 | `rust/shell-host`：预编译 V8 + deno_core 0.415；auto-login、真实 WSS（tungstenite+native-tls）、配置解密、Home（`SCENE name=Home children=4`）、pcc-sandbox（77 feat / 841 / activityHub 26）；已具备控制 API、账号目录/存储持久化、dashcam 上送、凭证轮换、headless 更新验签、多账户启停/重启、60/5/2 可配帧率；管理端已 Rust 化为 `pocketcc-cockpit`（内嵌页面，无 Node 运行时）；Docker 纯 Rust；CI 支持 Linux/Windows 构建 |

### 已确认的部署约束（用户答复）

- **浏览器扩展与 shell 不会同时运行**（同一账号），无需处理双端并发登录互踢；心跳测试须避开任何并发登录。
- **目标硬件：绿联 DXP4800（N100 + 16GB RAM）**，预计最多 5 个账号 → 内存/CPU 预算按 5 个沙箱实例评估（M4 实测单实例后 ×5，目标留余量给容器/系统）。
- 打野等写类 feat 可对测试账号真实执行；正式部署仍应只开用户勾选的功能。

### 架构原则：UI 原文件复用（2026-12-31 定稿，后续勿忘）

> 以后功能更新仍然只在 Chrome 插件（`extension/`）里做；shell-lab / cockpit **不复刻、不 fork 扩展 UI 源码**。

1. **唯一真相源 = `extension/src/`**。shell-lab 只做宿主适配层 + 跨账号新页面；扩展更新后重跑 shell 打包即可继承新功能/新 UI。
2. **账号管理页面复用 `popup.html` / `popup.js` 原文件**：
   - 原 HTML/JS 不改或最少改动；页面注入 `chrome` 兼容 shim：
     - `chrome.storage.local` → cockpit 账号 API（读写 `accounts/` 目录）
     - `chrome.tabs.*` / `chrome.scripting.*` → shell 下无浏览器标签：降级为实例启停接口 / 导入流程
     - `chrome.runtime.getManifest().version` → 构建时注入版本
   - 列表、导入/导出、重命名、删除、开机自启等直接复用 `popup.js` + `core/accounts-io.js`；以后 popup 新增账号功能自动继承。固定 360×600 用 iframe/外层容器承载。
3. **功能配置页面复用扩展菜单/面板源码，经 RPC 接实例**：
   - 复用文件：`core/ui/*`（`panel.js`、`fields.js`、`field-types/*`、`panel-css.js`、`index.js`）+ `menu.js`、`registry.js` + 各 feat 的 `spec.fields`；
   - 浏览器端打 UI bundle，加 **Web UI 适配层**（替代扩展里的 postMessage 壳通道）：
     - UI → 实例：读 configs/fields 描述、`reactor.setConfig`、开关 feat、按钮动作；
     - 实例 → UI：`bus` 事件（`UI_REFRESH`/配置变化/日志）；
     - 面板同步读取的 `gameData` 判断（活动闸门、KVK、体力、钻石等）由实例推送快照，浏览器侧做同步缓存；
     - 扩展专属能力（更新提示、欢迎页、dashcam、快捷键、壳版本）按 `hostKind` 能力位隐藏/禁用；
   - 新 feat 在扩展里注册 `spec.fields`/菜单后，配置项自动出现在 cockpit，无需改 cockpit UI。
4. **跨账号新功能另开页面，不耦合**：
   - 扩展本来没有的能力（多账号总览矩阵、统一账号管理/批量配置、实例启停、日志聚合、告警）放在 `shell-lab/web/cockpit/` 独立打包；
   - 只通过实例控制 API（`/status`、`/config`、`/logs`、`/restart`）与账号 API 通信；不修改/不 import 扩展页面逻辑，只可复用纯函数模块（如 `accounts-io.js`）。
5. **目录与构建形态**：
   ```
   extension/src/                  # 唯一真相源（popup、core/ui、feats、accounts-io）
   shell-lab/
     src/pcc-entry.js              # Node 实例协议层（import extension/src）
     web/adapters/chrome-shim.js   # popup 的 chrome.* 适配
     web/adapters/instance-rpc.js  # 面板 UI ↔ 实例 RPC 适配
     web/cockpit/                  # 跨账号新页面（独立）
     scripts/build-web.mjs         # 从 extension/src 打包复用页面
   ```
6. **凭证/存储也保持同一口径**：账号记录格式、token 解码/更新、存储桥消息协议以 `extension/src/core/accounts-io.js`、`storage.js`、`bridge.js` 为准，不另造一套格式或业务逻辑。

### 现有脚本对照检查（2026-12-31）

| 项 | 现状 | 冲突/风险 | 后续处理 |
| --- | --- | --- | --- |
| `src/pcc-entry.js` import 扩展 core + feat | import `extension/src/core/*` 与共享装配清单 `extension/src/features.entry.js`；配置走 `spec.toModuleCfg`/reactor | ✅ 符合单一来源 | 保持 |
| `scripts/build-pcc.mjs` | 从 `extension/src` esbuild 打包，无副本 | ✅ 符合 | 已从根 `package.json` 读 version、`PCC_CHANNEL` 读 channel（见下） |
| 自建账号管理/配置 UI | 尚无 | ✅ 当前无 fork | 后续严格按上面原则复用 popup / panel |
| **feat 清单手工点选** | ~~`pcc-entry.js` 只静态 import 了 auto-hunt~~ → 已改为 import `extension/src/features.entry.js`（共享清单）；`remote.entry.js` 也改为 import 同一份 | ✅ 已收口 | 以后新 feat 只在 `features.entry.js` 加 import（+ `core/menu.js`），三端自动继承 |
| **凭证逻辑重复** | ~~`boot.mjs` 手工解析、`auto-login.mjs` 自带解码、退出时手写字段~~ → 已改用 `accounts-io.js`（`parseImport/normalizeRecord/updateTokenInDoc`）；`auto-login.tokenFields` 改用 `parseToken`；`cred-rotated.json` 写扩展 v2 聚合格式 `{v:2, entries}`，旧壳格式读取兼容（`qqCode`→`webgameqqCode`） | ✅ 已收口 | auto-login 仍保留最小游戏 hook 胶水（登录模式/别名键收养等简化差异），后续按需对齐扩展 auto-login |
| **cred-refresh 桥语义不全** | 已接：`pcc-entry.js` 收到 `cred-refresh` 调宿主 `__pccRefreshCredential` → `saveRotatedToken()`（与退出兜底同一入口、同一落盘文件） | ✅ 已收口（单账号） | 多账号目录落地时改为写对应账号目录 |
| **配置入口仍是测试壳** | `boot.mjs --hunt` 手工拼 `huntCfg`；`lab.startHunt` 是调试入口 | ⚠️ 仅测试用，不冲突；但不能把 boot.mjs 参数长成第二套配置 UI | 正式配置只来自扩展 popup/面板复用 + `spec.toModuleCfg`；测试参数保留但标注调试用途 |
| **版本/通道常量硬编码** | ~~写死 `0.0.0-lab`/`dev`~~ → `build-pcc.mjs` 读根 `package.json` version、`PCC_CHANNEL`（默认 dev，校验 dev/snapshot/release） | ✅ 已收口 | 保持与扩展 `esbuild.config.mjs` 同口径 |
| `lab-readonly-scan` 等 lab feat | 为验证 841/activityHub 临时注册 | ✅ 测试观测用，不涉产品配置 | 正式运行只用扩展 registry 的真实 feat |
| **localStorage 未持久化** | ~~`boot.mjs makeStorage()` 为内存 Map~~ → 账号模式 `--account`：启动从 `accounts/<别名>/storage.json` 恢复，变更 1s 防抖落盘 + 退出同步兜底；bridge 存储经 `__pccBridgeGet/Set/Remove`（JSON 字符串跨 realm）落同一文件；单文件模式仍为内存 Map | ✅ 已收口（单账号目录） | 多账号 UI 后续在账号目录之上做 |
| 扩展 `remote.entry.js` 打包面 | ~~feats + `boot.js` + 调试面捆一起~~ → 已拆出 `features.entry.js`（底座+feats+system），`remote.entry.js` 只剩 import features.entry → boot + `window.pocketcc` 调试面 | ✅ 已收口 | 保持 |

### 后续安排（更新）

1. ~~**扩展侧单一来源收口**~~ ✅ 已完成（2026-12-31）：`features.entry.js` 共享清单、accounts-io 凭证链路、`cred-refresh` 桥、版本/通道常量；详见下方进度记录。
2. ~~**账号目录 + 文件持久化存储桥**~~ ✅ 已完成（2026-12-31）：`accounts/<别名>/{cred,meta,storage}.json` + `scripts/account.mjs`；游戏 localStorage 与 bridge 存储跨重启保留。
3. **扩展 UI 原文件复用**：
   - ✅ 账号管理页（2026-12-31）：`extension/src/popup.html` + `popup.js` 原文件打包 + `chrome` shim，`/accounts` 可访问；与 `accounts/` 目录库双向同步（详见下方进度记录）；
   - 🟡 功能配置（2026-12-31 原型）：`/api/panel/snapshot` 字段视图快照 + 浏览器 bundle 复用 `core/ui/*`/`menu.js`/`registry.js`（仅 alias reactor/game-api/scene-watcher 三个适配器）+ `/panel?api=` 页面；**待在浏览器里实机点验**（当前环境无可用无头浏览器做自动 UI 测试）。
4. **跨账号新页面（独立不耦合）**：✅ 基础总览页 `/`（`web/cockpit/`）已建（账号卡片 + `/accounts` 入口）；⏳ 实例详情/启停/日志、批量配置/统一账号管理、实例运行态接入待做。
5. **对拍脚本化**：把手动比对固化为 `compare-net.mjs`（读 ndjson 录制 ↔ 沙箱 `netApi` 事件，按 cmd/键集/顺序 diff）；用更长打野直播/录制补 `10163` 对拍。
6. **Rust deno_core 宿主验证（当前主攻，2026-12-31 起）**：Node 壳已基本跑通（用户已点验 `/panel`）；下一步先验证 Rust + `deno_core`（V8）方案，**多账户（功能 + UI）计划在 Rust 方案上完成**，Rust 通过后再做 NAS 测试。详见下方「Rust deno_core 验证（进行中）」。
7. **M4 测量（与 Rust 验证合并做）**：计时埋点——常驻 tick 耗时 P95、登录快照解析耗时、boot 总 JS 耗时、单实例 RSS/CPU；×5 估算 DXP4800 N100/16G 余量。
8. **降噪与性能**：假 GL 的 `getAttribLocation`/属性表修复 `Can not find vertex attribute: a` 刷屏；Image 假尺寸导致的 3300/3400 警告；最小 `DOMParser` stub 修 PlistParser；主城后 rAF 降档 10Hz 并测 CPU。
9. **NAS 测试（放最后）**：Docker 每账号一容器 + 独立 `/data` 卷、healthcheck/restart、Tailscale + cockpit 唯一入口、N100 上 5 账号实测。
10. **回归脚本**：游戏改版后跑 `fetch-entry` → `boot.mjs --net --ws --cred ...` 自动回归 M0–M3（stub 面漂移哨兵）。

## 2026-12-31 · Rust deno_core 验证（M0 已在 V8 跑通）

- **决策**：Node 壳已基本跑通；先验证 Rust + `deno_core`（V8）宿主方案，多账户功能 + UI 在 Rust 方案上落地，Rust 通过后才做 NAS 测试。
- **环境/构建（固定下来）**：
  - `~/.cargo/config.toml`：crates 源走国内镜像 `rsproxy-sparse`（`replace-with = 'rsproxy-sparse'` / `sparse+https://rsproxy.cn/index/`）；`[env] RUSTY_V8_ARCHIVE = "<cargo home>/.cargo/prebuilt/rusty_v8/v158.1.0"`（本机绝对路径按实际用户目录配置，不入库）；
  - 预编译 V8（**不用 V8_FROM_SOURCE**）：本地目录放 `rusty_v8_release_x86_64-pc-windows-msvc.lib`（244MB，预编译 release）+ `src_binding_release_x86_64-pc-windows-msvc.rs`；重跑构建 5-17 秒；`rusty_v8.sum` 记录原始来源 `github.com/denoland/rusty_v8/releases/download/v158.1.0/...lib.gz`；
  - 工具链：`~/.cargo/bin/cargo.exe`（1.101.0）、`rustc` 同目录；`rust/Cargo.toml` 依赖 `deno_core = "0.415"`、`tokio = "1.55"`、`anyhow = "1.0"`；运行 `shell-lab/rust/target/debug/shell-host.exe`。
- **新增文件（`shell-lab/rust/`）**：
  - [rust/src/main.rs](rust/src/main.rs)：JsRuntime 在 tokio future 内创建；`execute_script`/`evalContext`；`#[op2]` host ops（echo/read_file/exists/mkdir/log）；跑 deno-boot 并 `run_event_loop`；
  - [rust/host.js](rust/host.js)：`lazy_loaded_js` 宿主桥 + 浏览器/TypeScript 补丁（`denoHost.readFile/exists/...`、String/Array 方法、URL/URLSearchParams、setTimeout/setInterval（基于 `Deno.core.createSystemTimer/Interval` + `unref`/`__stopAllTimers`）、performance、AbortController/Signal、atob/btoa、`__trackedTimers`）；
  - [rust/js/shims/fs.mjs](rust/js/shims/fs.mjs)、[rust/js/shims/path.mjs](rust/js/shims/path.mjs)：esbuild alias 的 `node:fs`/`node:path` shim；
  - [rust/js/deno-boot.mjs](rust/js/deno-boot.mjs)：M0 探针（复用 `stubs/dom.mjs`+`stubs/style.mjs`，单 realm 里摆假 DOM/浏览器全局，读 cache 脚本经 `Dreno.core.evalContext` 执行，`boot()` + rAF/timers）；
  - [rust/build-boot.mjs](rust/build-boot.mjs) → `rust/build/deno-boot.js`（esbuild IIFE，34.5KB）；[rust/fetch-v8-parts.mjs](rust/fetch-v8-parts.mjs)、[rust/fetch-missing-crates.mjs](rust/fetch-missing-crates.mjs)（cratic 补下脚本）。
- **已通过验证**：
  - 冒烟：`deno_core smoke ok (v8 isolate executed script)`；
  - 内建能力探测：present = `Array.isArray`, `Object.keys/values/entries/assign/fromEntries/getOwnPropertyNames`, `JSON.stringify/parse`, `Math.min/max/trunc/ceil`, `Number.isFinite`, `String.fromCharCode`, `Date.now`, `Promise.all/resolve/withResolvers`, `queueMicrotask`, `ArrayBuffer`, `Uint8Array`, `Uint32Array`, `Deno.core.print/createSystemTimer/createTimer/ops`；
    缺（已在 host.js 补）：`String.padStart/repeat/starts_with/ends_with/toLowercase/toUppercase`、`Array.every`、`setTimeout/setInterval/clearTimeout`、`performance`、`atob/btoa`、`URL/URLSearchParams`、`AbortController/AbortSignal`、`TextEncoder/TextDecoder`（仅占位，待按需实装）、`Blob`/`Buffer`/WebSocket（stub）、`fetch`（待接网络）；
  - `Dreno.core.evalContext('globalThis.__ev=7; 3+4', 'file:///probe-eval.js')` → `res=7 err=none ev=7`；
  - timer：`Dreno.core.createSystemTimer(fn,30,true)` + 在 tokio `run_event_loop` 内触发 1 次、事件循环正常返回；
  - host op 桥：`loadExtScript('ext:shell_host_ops/host.js')` 返回 host 对象，`host.echo('hello')='host-echo:hello'`；`readFile(index.html)` 读到 5063 字节，`exists` 真假正常；URL base 解析、padStart、starts_with、Array.every 通过；
  - **M0 游戏 boot 在 deno_core/V8 跑通**（`deno-boot.js`）：`settings.2c6e4.js` 1ms、`main.311fd.js` 1ms、`utils/pingpp_0_0_1.js` 5ms、`cocos2d-js-min.5fe9a.js` 73ms 全部 `evalContext` 执行成功 → `[state] hasCCSettings=true hasBoot=function hasCC=object` → `boot()` 被调用 → 引擎打印 `Cocos Creator v2.4.6`、继续加载 `assets/code/Script/Core/Utils/qrcode...` 等脚本并开始 XHR（`serverlist-knight.rivergame.net/frontconfigget...` 等因 `--allowNetwork=false` 404）→ 3s 后 `__stopAllTimers()`，事件循环退出；`BOOTSTATE {"hasCC":"object","hasBoot":"function","hasSettings":false,"bootErrors":0,"ccVersion":"2.4.6"}`（`_CCSettings` 取不到仅因变量挂在别处；错误数 0）。
- **重要结论**：deno_core 0.415 能直接跑 Cocos 2.4.6 引擎（M0/M1 已证）；单 realm 不需要 Node 的 vm 跨 realm 处理；deno_core 自带 TypeScript 基础桩，但浏览器平台面（URL/timers/String 扩展/atob 等）需 JS 补丁 + Rust host ops；内建 op 只有 print，`#[op2]` + `extension!` 注册自定义 op 可行且简单。
- **后续进展（网络 fetch + Login 场景）**：
  - readFile 改为二进制：Rust op `op_host_read_file(path) -> deno_core::convert::Uint8Array`（`std::fs::read` → `to_vec`），`Uint8Array.prototype.toString('utf8')` 经 `op_host_u8_to_text` 走 `String::from_utf8_lossy`（默认 toString 返回逗号数组）；`fs.mjs` 的 `readFileSync(path,'utf8')` 返回字符串、否则返回 Uint8Array；
  - fetch 临时实现：`op_host_curl(url, out_path) -> f64` 用 `std::process::Command::new("curl.exe") -s -L --max-time 15 -o out -w %{http_code} url` 同步拉取并 `.output()` 读状态码（本机 curl 不支持 `--write-out`）；host.js `fetch` 同步返回 `{ok,status,text(),json(),arrayBuffer()}`，`arrayBuffer()` 为读回的 Uint8Array；
  - 实测（`__hostAllowNetwork=true`）：XHR GET `serverlist-knight.rivergame.net/frontconfigget...` 200（游戏日志 `LR_lineraceok`）；进入 `curSceneName=Login`；XHR type=arraybuffer 下载 `config_optim2` 24MB、`zh_cn` 4.8MB 成功；`assets/subpack/index.98162.js`（16.4MB）evalContext 797ms、`assets/subpack2/index.645b3.js`（21MB）947ms、`Script/index.40a0d.js`（8.3MB）329ms 均成功执行；
  - **遗留**：游戏随后报 `配置表加载失败`（config_optim2）/`多语言加载失败`（zh_cn）并 retry：XHR 已 200 且返回 ArrayBuffer（`ArrayBuffer.prototype.slice` 结果为 ctor=ArrayBuffer、`length` undefined），疑点：游戏 `LoadManager`/`BufferAsset` 对 XHR `response` 的期望形态（ArrayBuffer vs Uint8Array/Buffer 包装）或 header/缓存键；
  - **已定位到引擎路径**（供下次续查）：Script 模块 `RemoteConfigLoader` → `h.LoadManager.load` → `cc.assetManager.loadRemote` → engine 下载器 `new XMLHttpRequest... s.onload → r(null, s.response)` → `cc.assetManager` factory `create(t, response, ext, opts, cb)`（`.txt` 工厂 `f` 生成 `cc.TextAsset{r.text=e}`；`.rgf` 才用 `cc.BufferAsset`）→ 回调里 `new cc.BufferAsset; o._nativeAsset = a._nativeAsset; if(o._buffer) new Uint8Array(o._buffer); XOR 255 前 10 字节; getDataFromZipFile`；BufferAsset `_nativeAsset` setter 是 `this._buffer = t.buffer || t`，TextAsset 的 `_nativeAsset` 为 undefined → 需核对 Node 里这条链为何能拿到 ArrayBuffer（疑为 ext/responseType 或 `cc.path.extname` 差异）；另引擎 `cc.Asset` 有 `_nativeAsset` getter/setter（`this._$nativeAsset`）。
  - **进一步实证**：deno 下 post-boot 探针打印 `cc.path.extname('https://warcdn.rivergame.net/DynRes/newcfg2/1.5.13105/table/config_optim2_1.5.13105.txt') = '.txt'`；engine fetch 扩展表 `N['.txt']`→`responseType='text'`（`.json`→json、`.cfg/.zip/.bin/.map` 等→arraybuffer）；即 config 走 text 分支时 dom 会把二进制 body 经 `toString('utf8')` lossy 解码（可能已损坏数据）。疑点修正：Node 侧能过说明它在该请求上拿到的不是 TextAsset（可能走 WebClient.get 的 arraybuffer 分支或 `e.ext` 非 `.txt`）；下次可直接在 Node 里 hook `cc.path.extname` / `cc.assetManager.loadRemote` 对比。
- **突破（配置表解密）**：`配置表加载失败` 的根因是 deno-boot 里给 `TextEncoder/TextDecoder` 放了 dummy `{encode:s=>s,decode:s=>s}`；引擎 `PlatformCore.getTextEncoding()` 会优先用 `window.TextEncoder && window.TextDecoder`，拿到假 decoder 后 `decryBinary(...)` 返回对象导致 `processResponseText` 失败。**删除这两个 dummy（留 undefined）** → 引擎 `WebTextEncoding` 改用 Script 包内自带 fallback codec（`new s.TextEncoder/s.TextDecoder`）后：`NTB配置表解密完成` → `NTB配置表加载完毕` → `NTB处理远程配置完成` → `加载LoginFlowNode完成` → `加载字体完成` → `开始预加载依赖资源` → `请求平台登录` → `LR_platform_login` → `加载UICanvas完成` → `UICanvas初始化完毕` → `CheckPrivacy_2` → `初始化线路数据`，全程无 `加载失败`；12s 跑 `bootErrors=0`。
  - 顺带确认：config 请求走的是 `WebClient.get(..., "arraybuffer")` 分支（`f()==1`），`decryBinary(new Uint8Array(e.response), 6)` 的输入形态正确（deno `new Uint8Array(ArrayBufferSlice)` 实测可用）；`.txt`→TextAsset 那条 `LoadManager` 路径（`f()==2`）本机未走。 
  - 下一步卡点从「配置解码」前移到「登录」：deno-boot 目前没装自动登录 token hook（`stubs/auto-login.mjs`），也没有真实 WebSocket/POST；场景停在 Login 的线路/平台登录阶段（属预期）。
- **登录与真实 WSS 跑通（2026-12-31 续）**：
  - deno-boot 接入账号凭证（`__hostCredPath=accounts/test1/cred.json`，从 v2 文档取 `serverInfoToken`/`webgameqqCode`，不打印 token），并在 `assets/Script/index.*.js` 加载后调用 `stubs/auto-login.mjs` 的 `installAutoLogin`（esbuild 一并打包 `extension/src/core/accounts-io.js`）；日志 `[auto-login] result: installed=true fields={serverId:30630,platform:webgame,uid:7546286901739}`，随后 `replay token into serverList params` → `serverlist 正常返回` → `LR_serverlist_ok`；
  - Rust 新增 WebSocket host op（`tungstenite 0.30` + `native-tls`（Windows schannel），base64 传输）：`op_ws_connect/send/poll/close/release`，每连接独立线程（10ms 读超时轮询，安全处理 WouldBlock/TimedOut），事件 JSON 队列（open/text/binary/close/error）；
  - host.js 暴露 `__ws`（connect/sendB64/poll/close/release/encodeText/encodeBinary/decodeBinary）与 UTF-8/base64 编解码；deno-boot 的 `WebSocket` 改为真实实现（15ms 轮询事件、binaryType 支持 arraybuffer、ArrayBuffer/Blob 发送）；
  - 实测（`shell-lab/rust/target/debug/shell-host.exe`，12s 版）：`[ws] connecting: wss://server-knight-s30500-s30999.rivergame.net/s30630?b=1` → `open` → 收到多批 binary（含 592KB 快照）→ 另建推送通道 `wss://knight-cn-group-push-ali-v2.rivergame.net/socket.io/sjzb/2235/?EIO=3&transport=websocket`；游戏日志 `登录成功` → `登录信息处理完成` → `LR_login` → `开始切换到首场景`（约 9.9s）。
- **下一步**：加长运行时长至 35s 验证切入 `Home` 场景（M3），再在 Rust 沙箱接 pcc-sandbox bundle（`evalContext`/execute_script）与多账户/UI。
- **M3 达成（2026-12-31 续）**：35s 运行（`boot-run16.log`）游戏日志 `登录成功` → `开始切换到首场景` → `首场景加载完成` → `进入游戏` → `LR_enter_game`；post-boot 探针输出 `SCENE name=Home children=4`；WS 持续收包无 close/error；`bootErrors=0`。deno-boot 加了 console 过滤（不再刷 `Can not find vertex attribute`），日志从 47k 行降到 12.8k 行。
- **协议层接入 deno_core（2026-12-31 续）**：
  - deno-boot 在 `Script/index.*.js` 后加载 `build/pcc-sandbox.js`（`__hostPccPath`），注入内存版 `__pccBridgeGet/Set/Remove`、`__pccRefreshCredential`、`__pccDashcamFlush`；
  - boot 后 200ms 轮询：等待 `cc.director.getScene().name === 'Home'` → `net.install()` → `net.setLog(true)` → 1s 后 `lab.setupStorage(uid)` → `lab.inspect()` → `lab.start()` → `startConfiguredFeatures()`；
  - 实测（`boot-run18.log`，35s）：
    - `secondary=pending` → `secondary after hooks=ok`；
    - `pcc-inspect`: `registeredIds` 77 个 feat；
    - `lab.start() -> {registered:true,running:true}`；
    - `startConfiguredFeatures() -> {ok:true,enabledCount:9,dashcamEnabled:false}`；
    - `841 resp captured: status=0 alistLen=26`、`activityHub.scan() -> true; activities=26`；
    - `SCENE name=Home children=4`；`PCCSTATUS ns=pocketcc.dev.u7546286901739. uid=7546286901739 scene=Home features=77 bridgeReplies=2`；
    - 21:xx 期间 WS 共收 210 个 binary 包、0 close；
  - 修了一处宿主 stub：`Buffer.isBuffer` 缺失（engine.io/ws 解析报 `a.Buffer.isBuffer is not a function`），deno-boot 的 `G.Buffer` 补齐 `from(含 base64)/isBuffer/alloc/allocUnsafe/byteLength`。
- **Rust 宿主正式化（2026-12-31 续）**：
  - **账号目录持久化**：deno-boot 读取/写入 `accounts/<alias>/storage.json`（`localStorage` + `bridge`；bridge 按 Node 口径存 JSON 值与 `JSON.stringify` 读取）；写操作 800ms 防抖落盘 + 定时停止时强制 flush；新增 Rust op `op_host_write_file`；
  - **控制 HTTP API**（`PCC_CONTROL_PORT` 环境变量或 `--control-port` 启用，默认只绑 `127.0.0.1`；JSON/CORS 契约同 Node `boot.mjs`）：Rust 线程收 HTTP → 请求进队列 → JS 每 30ms 轮询 `op_host_control_poll` → 用 `lab`/bridge 处理 → `op_host_control_reply` 回写；
    - 实测（`--account test1 --control-port 8788`）：
      - `GET /api/status` 200（`alias=test1 uid=7546286901739 serverId=30630 pccLoaded=true pccInstalled=true scene=Home`）；
      - `GET /api/features` 200（77 feat）；`GET /api/panel/snapshot` 200（95KB，scene=Home / worldState kvk_c8/base）；
      - `GET/POST /api/bridge`（set/get/remove 往返正常，落盘 storage.json）；
      - `POST /api/feat/config`（autoHunt → `{ok:true,id:"autoHunt",running:false}`）；
      - `POST /api/feat/panel-config`（autoHunt → `{ok:true,id:"autoHunt",running:false,internal:false}`）；
      - 注意 PowerShell 5.1 向 curl.exe 传 `-d '{"a":1}'` 会去引号，测试 POST 需 `--data-binary @file`；
  - **CLI 参数**：`--account <alias>`、`--accounts-dir <dir>`、`--cache-dir <dir>`、`--pcc <path>`、`--run-ms <ms>`、`--no-net`、`--control-port <port>`（环境变量 `PCC_CONTROL_PORT` 兼容）；`js_path` 统一路径为 `/`；
  - 实测 `--account test1 --run-ms 6000 --control-port 8791` 可用。
- **多账户路由（cockpit /instance-api 按别名）**：
  - `accounts/_instances.json` = `{ "<别名>": "http://127.0.0.1:<控制口>", ... }`（`--instances-file` 可覆盖；每次请求动态读取）；
  - `serve-cockpit.mjs`：`/instance-api/<别名>/api/...` 按别名反代到对应实例；`/instance-api/api/...` 保持单实例默认目标；新增 `GET /api/instances` 返回 `{ok:true,aliases:[...]}`；未知别名返回 404 `{ok:false,error:"unknown instance alias: ..."}`；`/panel?alias=<别名>` 时浏览器侧 `panel-entry.js`/`bridge-host.js` 自动把 API 前缀设为 `/instance-api/<别名>`；
  - cockpit 总览页 `overview.js`：显示已接入实例的运行态（在线/离线、场景、是否已接入协议）并加 `/panel?alias=` 入口；
  - 实测：Rust 实例（`--account test1 --run-ms 20000 --control-port 8788`）+ cockpit（`--port 8796`，instances 映射 test1→8788）：
    - `GET /api/instances` → `{"ok":true,"aliases":["test1"]}`；
    - `GET /instance-api/test1/api/status` → 200，`alias=test1`（长度 4109）；
    - `GET /instance-api/nope/api/status` → 404 unknown alias；
    - `GET /panel?alias=test1` → 200；`build-web.mjs` 已重打 panel/bridge-host。
- **headless bundle 更新链路（2026-12-31 续，按扩展同款纪律）**：
  - Rust `main.rs` 新增更新模块（依赖 `sha2` + `p256`）：
    - 启动同步阶段 **只读本地缓存**：`<update-dir>/cache.json` + `bundle.js`，校验 SHA-256 + ECDSA P-256（IEEE P1363，签名对象 `${ver}\n${sha256}`，公钥默认 `extension/src/core/update-keys.js` 同值），通过则用 `from=cache`，否则回退 `--pcc` 基线（`from=baseline`）并记录原因；
    - 后台线程（`--update-url` 或 `PCC_UPDATE_URL` 配置）：拉 `<base>/headless.json`（同 `parseLatest` 字段 `latest/file/sha256/sig`）→ 比较版本/摘要（release 只认更高版本；dev/snapshot 同版本不同摘要也更新）→ 下载相对路径正文（拒绝绝对/`..`/反斜杠/查询等）→ 校验 SHA-256 + ECDSA → 写 `bundle.js` + `cache.json`（下次启动生效，pending restart），失败保留旧版本；
    - 参数：`--update-url`、`--update-pubkey`（测试可注入临时公钥，生产默认内置更新公钥）、`--update-dir`（默认 `shell-lab/updates`）、`--update-interval-ms`（默认 4h）、`PCC_CHANNEL`；
  - 新增发布脚本 [scripts/pack-headless.mjs](shell-lab/scripts/pack-headless.mjs)：读取 `build/pcc-sandbox.js`，用仓库 `.update-sign-key.pem`（或 `--sign-key`）按扩展同格式签名，产出 `build/headless-update/headless.json` + `pocketcc-headless-<ver>.js`；
  - 新增自测 [rust/updater-selftest.mjs](shell-lab/rust/updater-selftest.mjs)（临时 P-256 密钥 + 本地 HTTP 服务，跑三次 shell-host）：
    - run1：`from=baseline`，后台 `[update] downloaded v9.9.9 (verified; ready, pending restart)`；
    - run2：`from=cache ver=9.9.9`（路径为 `updates/bundle.js`），`[update] uptodate v9.9.9`；
    - run3：篡改 `bundle.js` → `cached bundle sha mismatch; fallback baseline`，继续用基线并重新下载验签覆盖；
    - 输出 `UPDATER TEST OK`。
  - **注意**：当前生产更新清单路径约定为 headless 独立 `headless.json`（与扩展 `latest.json` 同格式/同签名算法/同公钥）；Chrome 的 `remote.js` 不能直接用于 Rust 沙箱（2027-01-01 已补充：`publish-oss.mjs` remote 模式已同发 `headless.json` + `pocketcc-headless-*.js`，`oss-upload.mjs` 一并上传，详见下方）。
- **多账户启停管理（2026-12-31 续）**：
  - `serve-cockpit.mjs` 新增：
    - `POST /api/instances/start {alias, runMs?}`：校验账号目录/`cred.json`，分配空闲控制端口（起始 `--instance-base-port`，默认 8800，避开现有实例），spawn Rust `shell-host`（`--account <alias> --accounts-dir ... --control-port <port> --run-ms 0`；`--update-url`/env `PCC_UPDATE_URL` 透传给实例），stdout/stderr 追加到 `accounts/<alias>/logs/instance.log`，写 `_instances.json`；
    - `POST /api/instances/stop {alias}`：仅停止本服务托管的实例（外部手写实例返回 404），杀掉子进程并移出 `_instances.json`；子进程自然退出也自动清理映射；
    - `GET /api/instances` 返回 `{ok, aliases, running:{alias:{pid,port,url,startedAt}}}`；
    - `--rust-bin` 可指定二进制（优先 `rust/target/release/shell-host.exe`，否则 debug）；
  - `deno-boot.mjs` 支持 `--run-ms 0` = 常驻（不设定时停表，由管理端停止进程）；
  - cockpit 总览 `overview.js` 增加账户卡片「启动/停止」按钮（POST 到上述接口），运行中显示在线场景/协议状态，已接入可点「功能配置」(`/panel?alias=`)；
  - 实测（cockpit `--port 8796 --instance-base-port 8810`）：
    - `POST /api/instances/start {alias:test1}` → `{ok:true,alias:test1,port:8810,url:http://127.0.0.1:8810,pid:...}`；
    - `GET /api/instances` → `aliases:["test1"]` + `running` pid/port；
    - `GET /instance-api/test1/api/status` 经别名反代返回 4109 字节实例状态；
    - `POST /api/instances/stop` → `{ok:true,alias:test1}`，`GET /api/instances` → `aliases:[], running:{}`，进程已退出，`accounts/test1/logs/instance.log` 存在。
- **收尾：更新/重启/抓包/测量/单容器多账号/CI（2027-01-01）**：
  - **控制 API 更新与重启**：Rust 直接处理 `GET /api/update/state`（当前 updateUrl/channel/intervalMs/cache from/ver/sha256/path）、`POST /api/update/check`（立即拉清单检查，返回最新 state）、`POST /api/restart`（回 `{ok:true,restarting:true}` 后 200ms 退出进程）；实测三者均 200，restart 后进程退出；
  - **实例重启/自启动**：`serve-cockpit.mjs` 新增 `POST /api/instances/restart {alias}`（杀掉托管子进程，800ms 后在原端口重新 spawn，下次启动加载新 bundle）；支持 `--autostart alias1,alias2` / `PCC_AUTOSTART_ALIASES` 在 cockpit 启动时自动拉起账号；`rustBin` 按平台选 `shell-host(.exe)`、优先 release；实测：autostart 启动 test1（pid 3188），restart 后 pid 变 39328、端口 8810 不变；
  - **dashcam flush 真 POST**：Rust 新增 `op_host_dashcam_post(port, path, headers_json, body)`（写临时 body 文件，`curl -X POST -H ... --data-binary @file` 发往 `127.0.0.1:<port>/ingest|log`）；deno-boot `__pccDashcamFlush` 构造 `content-type/x-session/x-run/x-uid/x-start/x-note/x-done` 头并更新 `__hostDashcamStats`；`rust/dashcam-selftest.mjs` 实测（mock 7392）：`cfgResp ok:true`，收到 ingest 1 批 3 行 + log 1 批 10 行，头带真实 `session=7546286901739-...`、`uid=7546286901739`；
  - **凭证轮换**：`__pccRefreshCredential` 现在会把最新 token/qqCode 写回 `accounts/<alias>/cred.json` 对应记录；
  - **bridge 持久化修复**：加载 storage.json 时不再把 bridge 值 `String()` 化（之前会把对象配置变成 `"[object Object]"`），保留原 JSON 值；
  - **M4 测量（Windows debug 版）**：`scripts/measure-rust.mjs --run-ms 35000` → `build/m4-rust.json` + `build/m4-rust.log`：
    - `scriptMs=64`、`bootToHomeMs=9660`、`homeAtMs=9793`、`pccInstalledAtMs=9793`；
    - `frames=1001`、`frameAvgMs=6.16`、`frameP95Ms=14.68`（当前 rAF 16ms，约 60fps）；
    - RSS：avg 722MB / max 858MB（debug 构建）；CPU：32s 采样 13.81s CPU ≈ 单核 43.2%；
    - 线性 ×5 估算：RSS 约 4.3GB、CPU 约单核 216%（N100 慢核需降档：上线前建议 rAF 降到 10Hz + release 构建后再测；5 账号在 N100 上 CPU 偏紧）；
  - **单容器多账号（按用户要求调整）**：
    - `deploy/Dockerfile` 改为单镜像 = Node cockpit + Rust shell-host + 复用页面/缓存；入口 `node scripts/serve-cockpit.mjs`，默认 `--host 0.0.0.0 --port 8790 --instance-base-port 8800`，账号/缓存/更新目录声明为卷；
    - `deploy/docker-compose.example.yml` 单服务 `pocketcc`（一个容器内 cockpit 托管多个账号实例），`PCC_AUTOSTART_ALIASES: a1,a2`，只暴露 8790（建议仅本机/Tailscale）；
  - **GitHub Actions Linux 编译**：新增 `.github/workflows/shell-lab-linux.yml`（workflow_dispatch + push 触发）：
    - ubuntu-latest：npm ci → `rust/build-boot.mjs` → `build-all.mjs` → `cargo build --release --manifest-path shell-lab/rust/Cargo.toml` → 上传 artifact `shell-host-linux-x64`（含 binary、deno-boot.js、pcc-sandbox.js、build/web、build-info.json）；本地未实际执行该 workflow（需推送 GitHub 后验证）。

## 2026-12-31 · 抓包全复用 + 远程访问反代 + 扩展更新同步

### 1. dashcam 抓包程序完全复用（已确认）
- **结论**：不需要 fork/重写抓包逻辑，只替换 Chrome 侧的传输宿主。
  - 抓包链路复用 `extension/src/core/net-collect.js`、`log-collect.js`、`storage.js`/bridge 事件及 `features.entry.js` 里的 `dashcam` feat（`net.js` stream 同源）；
  - 新增共享传输构造 [extension/src/core/dashcam-forward.js](../extension/src/core/dashcam-forward.js)：`dashcamPortOf`/`buildDashcamPost`/`sendDashcam`（脱敏、批次头 `x-session/x-run/x-uid/x-start/x-note/x-done`、超时与 16MB 上限），扩展 `background.js` 与 shell 宿主共用同一实现；
  - shell 端 `pcc-entry.js` 将 `dashcam-flush`/`dashcam-log-flush` 交给 `boot.mjs` 的 `__pccDashcamFlush` → `sendDashcam`；Rust dashcam 接收端协议不变，可原样运行（如 `pocketcc-dashcam-cli serve` 监听 `127.0.0.1:7391`）。
- **实测**（`build/test-capture.mjs`，mock 接收器 7392，`--account test1 --pcc --control-port 8797`）：
  - `POST /api/feat/panel-config` 开启 `dashcam {enabled:true,port:7392,flushSec:1,minLvl:'debug'}` 返回 `ok:true`；
  - 实例状态 `dashcam={batches:5,lastStatus:200,lastError:null,lastPath:'ingest',lastPort:7392}`；
  - mock 收到 ingest 2 批共 14 行、log 3 批共 25 行；ingest 头带真实 `session/uid/start`，条目含 `resp cmd 9032`、`836/841/GET_ACTIVITY_DATA`、`req:send 1138/1149/1031`；log 头带 `uid/run`，条目含 `DASHCAM real-time capture started`、`GATHER-PRESET installed`、`REACTOR activate: gatherPreset`；
  - 扩展全量回归：`npm test` 2660 项全部通过（含更新后的 `panel-shell-parity`）。

### 2. 远程访问：去掉浏览器侧 127.0.0.1
- **问题**：浏览器 panel 适配器原先写死 `http://127.0.0.1:8787`，远程（Tailscale/反代）访问时请求会发到访问者本机，且会暴露实例端口。
- **改法**：
  - 浏览器端（`web/adapters/{panel-entry,remote-reactor,bridge-host}.js`）默认全部改为同源相对路径 `/instance-api`（可用 `?api=` 覆盖，但正常无需传）；
  - `serve-cockpit.mjs` 新增 `/instance-api/*` 反向代理：转发到服务端内部 `--instance-api`（或 env `PCC_INSTANCE_API`，默认 `http://127.0.0.1:8787`），JSON/文本响应与 502 错误处理；浏览器只访问 cockpit 同源端口；
  - cockpit 总览入口改为 `/panel`（不再带 `?api=http://127.0.0.1:8787`）；实例控制 API 仍只监听 `127.0.0.1`，远程只暴露 cockpit（`--host` 可改绑定，NAS/Tailscale 阶段再收紧认证）。
- **验证**：boot 实例 `--control-port 8795` + cockpit `--port 8796 --instance-api http://127.0.0.1:8795`：
  - `GET /instance-api/api/status` 200 返回实例 JSON（`alias/test1, uid, serverId, pccLoaded` 等）；
  - `GET /api/meta` 返回 `buildInfo/extHash/extensionStale=false`；`GET /panel` 200；启动日志打印反代目标与 extHash 一致。
  - 浏览器可见源（`build/web`、`web/`）已无 `127.0.0.1` 请求地址；仅服务端配置默认值与总览页说明文字保留内部地址。

### 3. 插件更新与 shell 同步兼容
- **现状模型**：`extension/src/` 是唯一真相源；扩展自身通过 OSS `latest.json` + 签名 bundle 走 `remote.entry.js` 页面 `boot/UI` 更新流。shell 不是扩展页面，不能直接热替换成 Chrome 包，因为 `remote.entry.js` 含 `window.pocketcc`/页面 boot/UI 逻辑，且需 vm 沙箱入口与固定构建。
- **已落地基线**：
  - `scripts/lib/build-info.mjs`：对 `extension/src` 做 sha256（复用根 `scripts/lib/hash-dir.mjs`），读/写 `build/build-info.json`（`version/channel/extensionSrcHash/artifacts/builtAt`），提供 `checkExtensionSync()`；
  - `build-pcc.mjs`/`build-web.mjs` 构建后写入 artifact；新增 `scripts/build-all.mjs` 一键重建沙箱 + 全部 web 复用页面；
  - `serve-cockpit.mjs` 的 `/api/meta` 暴露 `buildInfo/extensionStale/extensionSrcHash`，启动时若 `extension/src` 相对产物已变更会打印明确提示（重跑 `build-all.mjs` 并重启实例）；
  - 版本/通道统一取根 `package.json` 与 `PCC_CHANNEL`（与扩展 `esbuild.config.mjs` 同口径），防止 storage namespace（`pocketcc.<channel>.*`）错配；账号/存储/桥协议复用 `accounts-io.js`/`storage.js`/`bridge.js`，保证扩展格式升级后 shell 兼容。
- **升级路径（后续，需在扩展侧配合）**：
  1. 简单可靠：发布新扩展版本 → NAS 上拉新源码/镜像 → 重跑 `build-all.mjs` → 重启实例（`build-info` 校验一致）；UI/feat/协议自动继承，无 fork；
  2. 在线同步：在扩展发布流水线额外产出一个 **headless 入口**（`features.entry.js` + 协议层，不含页面 boot/UI）并发布 `headless-bundle`，shell 按 `latest.json`/同版本号下载校验后加载；或把 `remote.entry.js` 的页面 boot 与共享逻辑分离，让同一份签名产物可在 Chrome 与 vm 两宿主运行；在此之前不要直接复用扩展 `remote.js` 更新包；
  3. 兼容性闸门：加载/升级时校验版本、channel、`extensionSrcHash` 与 storage schema 版本（`accounts-io` v2 文档/账号 storage v1）；不匹配时拒载并提示重建，避免半更新状态。

## 2026-12-31 · 功能配置面板复用原型（字段视图快照 + 浏览器 panel host）

- **实例侧字段视图快照**（`pcc-entry.js` → `lab.panelSnapshot()` → `GET /api/panel/snapshot`）：
  - 对 `features()`（internal + reactor specs）逐个序列化：`id/label/internal/storageKey/version/defaults/config/fields`；
  - 字段描述符通用展开：getter（如 `catalog`/`storageCatalog`）在实例求值；函数属性记录到 `__fns`，已知回调按当前 cfg 求值进 `__computed`：
    `showIf/secCollapsible/secCollapsed/secSummary/options/levelOptions/maxStar/all/get/todayText/levelBounds`（`todayText`/`levelBounds` 对 catalog 每行求值成 key 映射）；
  - 附带菜单树（`menuForHost(MENU,{dashcam:false})`）、菜单组 configs（`groups`）、`gates`（cq26Open/kvkOpen）、钻石快照、scene/worldState。
  - 实测（`--account test1 --control-port 8794`）：HTTP 200，`menu` 7 类别、`groups` 4 个、`features` 79 条、`gates={cq26Open:false,kvkOpen:true}`、`scene=Home`、`kvk_c8/base`；
    `autoHunt.huntlist`：`catalog` 3 行（KVK 图）、`storageCatalog` 8 行、`__computed.todayText` 3 项、`__computed.levelBounds` 含 `kvk:9201` 星级区间 `{min:1,max:5,…}`；`feature errors=0`。
- **浏览器端 panel host（复用 `extension/src/core/ui/*` 等原文件）**：
  - 新增 [web/adapters/panel-entry.js](web/adapters/panel-entry.js)：拉取实例快照 → `setPanelSnapshot` → `hydrateSnapshot` → `setNamespace(snap.ns)` → `loadAllConfigs()` → `mountUI()`（自动点击浮动图标展开面板）；
  - 新增 [web/adapters/remote-reactor.js](web/adapters/remote-reactor.js)：esbuild alias 替换 `core/reactor.js`；用快照注册 spec（跳过 internal，由 registry 自带），字段 `__computed` 还原成函数（`showIf/todayText/levelBounds/options/...`）；`setConfig` → `POST 实例 /api/feat/panel-config`；
  - 新增 [web/adapters/panel-game-api.js](web/adapters/panel-game-api.js)（alias `core/game-api.js`：面板只读 gates/diamond/uid）与 [web/adapters/panel-scene-watcher.js](web/adapters/panel-scene-watcher.js)（alias `scene-watcher.js`：worldAllows 放行/场景名）；
  - 新增 [web/adapters/bridge-host.js](web/adapters/bridge-host.js)：浏览器端 `main->bridge` 宿主，把扩展 `core/storage.js` 的 get/set/remove 经 postMessage 转发到实例 `/api/bridge`（其他 op 回空结果）；
  - 新增 [web/panel/index.html](web/panel/index.html)（页面壳）与构建：`scripts/build-web.mjs` 增加 `build/web/panel.js`（671.6KB）与 `build/web/panel-bridge-host.js`；`serve-cockpit.mjs` 增加 `/panel`、`/panel.js`、`/panel-bridge-host.js`；cockpit 总览页加了 `/panel?api=http://127.0.0.1:8787` 入口。
  - 实例新增 `POST /api/feat/panel-config` `{id,cfg}` → `lab.applyPanelConfig`：用面板原始 config 覆盖 `registry.configs[id]` 后调真实 `applyFeature`（含 `toModuleCfg` 归一/internal apply）。
- **验证状态**：
  - 已通过：快照接口数据完整（见上）；`/panel`、`/panel.js`、`/panel-bridge-host.js` 均 HTTP 200；`panel.js` 经 esbuild 全量打包无缺失导出（导入面校验通过）；
  - **人工点验（2026-12-31）**：用户已在浏览器打开 `/panel` 验证，面板数据基本正常；自动点击/交互测试仍受当前环境无可用无头浏览器限制；
    `POST /api/feat/panel-config` 的实机请求冒烟因环境临时限制未跑完（与已实测的 `/api/feat/config` 同构，代码已就位）。
  - 下一步：以人工点验结果为准继续收尾；重点补测保存后实例 `reactor` 运行态与 `/api/feat/panel-config` 往返的自动化回归。

## 2026-12-31 · 实例控制 API + cockpit 总览新页面（功能配置面板复用前的基础）

- **实例控制 API**（`boot.mjs --control-port <port>`，仅绑 `127.0.0.1`，响应带 CORS 供本机 cockpit 页调用；不返回 token）：
  - `GET /api/status`：`{alias, uid, serverId, pccLoaded, pccInstalled, runtime:{scene, worldState, energy, features:{id:{label,running}}, ns, bridgeStats}}`；
  - `GET /api/features`：已注册 feat id 列表（当前 76 个，来自 `features.entry.js`）；
  - `GET/POST /api/bridge`：账号模式读写 `accounts/<别名>/storage.json` 的 `bridge` 段（`/api/bridge?key=` 或 `{op:'get'|'set'|'remove',key,value}`），与 `pcc-entry` 的 `__pccBridge*` 同一 accountStore 内存实例；
  - `POST /api/feat/config`：`{id, cfg}` → 调 `lab.setFeatConfig(id,cfg)` → `reactor.setConfig(id,cfg)`（cfg 契约为扩展 registry 已归一化的运行时配置）。
  - `pcc-entry.js` 新增 lab 方法：`runtimeStatus()`、`setFeatConfig(id,cfg)`、`featureIds()`。
  - 实测（`node scripts/boot.mjs 32000 --net --ws --pcc --account test1 --control-port 8792`，轮询直到 `pccInstalled`）：
    - `/api/status` → `alias=test1, uid=7546286901739, pccLoaded=true, pccInstalled=true, scene=Home, worldState=kvk_c8/base, featCount=76, hasAutoHunt=true`；
    - `/api/features` 76 个；`/api/bridge` 读现有 `pocketcc.data` 得 `autoHunt.daily`，set/get/remove 临时键往返正常；
    - `/api/feat/config` 未知 id → `{ok:false,error:'unknown feature id: noSuchFeat'}`；`autoHunt {enabled:false}` → `{ok:true,running:false}`；全程 `errorCount=0`。
- **cockpit 总览页（新页面，独立不耦合）**：
  - 新增 [web/cockpit/index.html](web/cockpit/index.html) + [web/cockpit/overview.js](web/cockpit/overview.js)；
  - `serve-cockpit.mjs`：`/`、`/cockpit` → 总览页；`/cockpit.js` → 脚本；`/accounts` 仍为扩展 popup 原页面；
  - 页面读取 `/api/accounts` 显示账号卡片（别名/备注名/UID/区服/平台/本地存储键数/配置数据键数/更新时间），5s 刷新，右上链接进 `/accounts`；实例状态暂显示「未接入」。
  - 实测：`/`、`/cockpit`、`/cockpit.js`、`/accounts`、`/api/accounts` 均 200 且内容命中。
- **功能配置面板复用分析（下一步，先记结论避免走弯路）**：
  - 为什么不能像 popup 那样加 `chrome` shim 直接跑：`spec.fields` 渲染时大量读取实例侧实时游戏数据或函数
    （如 auto-hunt 的 `catalog`/`storageCatalog` getter、`todayText`、`levelBounds`，其他 feat 的 `options(cfg)`/`showIf(cfg)`/`status`/`items()`/`summary()` 等），
    以及 `gameData`（活动闸门、KVK 形态、钻石/体力等）；浏览器端无游戏运行时，直接 JSON 序列化会丢掉 getter/函数。
  - 可行方案：浏览器 bundle 复用 `core/ui/*` + `menu.js`/`registry.js` + `features.entry.js`；`storage.js` 的 postMessage 桥在浏览器端由
    `bridge-host` 转发到实例 `/api/bridge`；`reactor` 用远程适配（`setConfig` → `/api/feat/config`，`isRunning` 用实例状态快照）；
    **字段视图服务**：由实例侧对当前配置求值 `spec.fields` 的 getter/函数，生成可序列化的字段快照/视图模型（含 catalog/options 等），
    浏览器端字段组件按快照渲染；改动后实例重算并推送刷新（需保证新 feat 的字段声明可被通用求值，不逐 feat 写适配）。
  - 在 `/api/bridge`、`/api/feat/config` 已就绪基础上，下一步先做该字段视图服务 + 浏览器 panel host 原型，再决定扩展侧是否需要新增“可序列化字段声明”约束（保持扩展为单一真相源）。

## 2026-12-31 · 账号管理页复用 popup 原文件（架构原则 UI 复用第 1 步）

- **新增**：
  - [web/adapters/chrome-shim.js](web/adapters/chrome-shim.js)：浏览器侧 `chrome.*` 兼容 shim（不改 extension 源码）
    - `chrome.storage.local.get/set/remove/clear` → `/api/storage`；
    - `chrome.tabs.*` / `chrome.scripting.executeScript` / `chrome.windows.update` → Shell 模式无游戏标签页：query 返回 `[]`，
      create 弹 toast 提示（「打开游戏页/扫码登录不适用，实例启停后续接入」），update/reload 空操作；
    - `chrome.runtime.getManifest().version` → 构建期 `__PCC_VERSION__`；
    - 页面初始 `#status` 文案由「当前页不是游戏页」覆盖为「Shell 模式 · 账号库已连接」。
  - [scripts/build-web.mjs](scripts/build-web.mjs)：从 `extension/src/popup.js` 打包 `build/web/popup.js`、打包 shim `build/web/chrome-shim.js`；
    `extension/src/popup.html` 原样拷贝为 `build/web/accounts.html`，仅在 `popup.js` 前注入 `<script src="chrome-shim.js">`（构建产物注入，源文件不动）；version/channel 与 build-pcc 同口径。
  - [scripts/serve-cockpit.mjs](scripts/serve-cockpit.mjs)：本地 web 服务（默认 `127.0.0.1:8790`）
    - 静态：`/`、`/accounts` → accounts.html；`/popup.js`、`/chrome-shim.js`；
    - `GET/POST /api/storage`：`key === CRED_KEY`（`pocketcc.dev.credentials`，按 channel 动态 import constants 计算）映射 `accounts/*/cred.json` 合并文档；
      popup 保存整库时 `syncCredDoc()` 写回各账号目录：按 uid 找已有目录（`meta.uid`/entries）更新，新账号建 `accounts/<uid>/`，
      删除条目只从 cred.json 移除（保留 storage/meta）；非 CRED_KEY（如 `STARTUP_KEY`）存 `accounts/_web-storage.json`，popup 以后新增 storage 键自动兼容；
    - `GET /api/accounts`：账号目录摘要（后续 cockpit 总览页用）；`GET /api/meta`：version/channel/credKey。
- **验证**（`node scripts/build-web.mjs` → `node scripts/serve-cockpit.mjs --port 8791` 后台，随后 HTTP 验证并停掉服务）：
  - `build/web/{accounts.html,popup.js,chrome-shim.js}` 生成成功，脚本顺序 shim → popup；
  - `GET /accounts` 200 且包含 `chrome-shim.js`/`popup.js`；`GET /api/meta` → `version=1.0.1, channel=dev, credKey=pocketcc.dev.credentials`；
  - `GET /api/storage?key=pocketcc.dev.credentials` 返回 v2 文档，entries 含 uid `7546286901739`（来自 `accounts/test1/cred.json`，与 CLI 添加的账号库互通）；
  - `STARTUP_KEY` 写入/读回/删除往返正常；`GET /api/accounts` 返回 `test1, uid=7546286901739, ls=31, bridge=1`；
  - 本机 Edge headless 在当前环境无 DOM 输出，未能自动点验 UI；页面加载/API 链路已通过 HTTP 与 bundle 检查验证。
- **运行方式**：
  ```bash
  cd shell-lab
  node scripts/build-web.mjs          # 扩展 UI 改动后重跑（popup.html/popup.js 原文件）
  node scripts/serve-cockpit.mjs      # 浏览器打开 http://127.0.0.1:8790/accounts
  ```
- **边界**：当前账号页完成“账号库增删改/导入导出/重命名”，打开账号/扫码登录按钮在 Shell 模式只提示不执行（实例启停与总览矩阵属于后续独立 cockpit 新页面）；功能配置面板（core/ui 复用 + instance RPC）尚未开始。

## 2026-12-31 · 账号目录 + 文件持久化存储（架构原则落地第 2 步）

- **新增** [scripts/lib/account-store.mjs](scripts/lib/account-store.mjs)：账号目录与持久化适配层
  - 目录 `accounts/<别名>/`：`cred.json`（扩展 v2 凭证文档）、`meta.json`（alias/uid/name/serverId/platform/createdAt/updatedAt）、
    `storage.json`（`{v:1, alias, localStorage:{...}, bridge:{...}, updatedAt}`）、`logs/` 预留；
  - 凭证解析/归一/合并复用 `extension/src/core/accounts-io.js`（`parseImport/mergeRecords/sanitizeName`）；旧壳 `qqCode`→`webgameqqCode` 兼容在 `adaptLegacyCred`；
  - storage 写入 1s 防抖 + `flush()` 立即落盘；账号根目录默认 `shell-lab/accounts`（已加入 `.gitignore`，也可 `--accounts-dir`）。
- **新增** [scripts/account.mjs](scripts/account.mjs)：账号目录 CLI
  - `list`（摘要列表，不打印 token）、`add <alias> --cred <file> [--uid] [--name]`（导入并写 cred/meta）、`show <alias>`。
- **boot.mjs** 新增 `--account <别名>`（+ `--accounts-dir`）：
  - 启动从账号目录读 `cred.json`（若同时 `--cred` 则导入合并并落盘；`--uid` 选记录）；token 轮换写回账号目录 `cred.json` 并更新 `meta.json`；
  - 游戏 `localStorage` 从 `storage.json.localStorage` 恢复，`setItem/removeItem/clear` 标脏延迟 1s 落盘 + 退出同步兜底；
  - 协议层 storage bridge 注入宿主 `__pccBridgeGet/Set/Remove`（JSON 字符串跨 realm），`pcc-entry.js` 优先走宿主、未注入才退回内存 Map；
  - `cred-refresh` 与退出兜底共用 `saveRotatedToken()`；账号模式写账号目录，单文件模式保持原 `cred-rotated.json`。
- **验证**（`node scripts/boot.mjs 28000 --net --ws --pcc --hunt --netlog --account test1`）：
  - `[account] using` 从 `accounts/test1/cred.json` 读取；结束写回 `cred.json`（v2，entries 含 uid）并更新 `meta.json`；
  - `storage.json` 生成：`localStorage` 31 键（含 `topwar_app_serverToken`、设置/引导/活动缓存等 `topwar_*`）、`bridge` 1 键（`pocketcc.dev.u7546286901739.pocketcc.data` → `autoHunt.daily`）；
  - `huntDiag.bridgeStats={get:1,set:1,replies:2}` 证明走的是宿主持久化钩子而非内存 Map；`errorCount=0`、841 闭环 `status=0`；
  - 第二次启动（`node scripts/boot.mjs 25000 --net --ws --pcc --account test1`，不传 `--cred`）成功复用账号目录，结束摘要仍为 `localStorageKeys=31, bridgeKeys=1`；
  - `node scripts/account.mjs list/show test1` 正常输出摘要（无 token）。
- **已知边界**：目前一个别名对应一个账号目录；同一路径下游戏 localStorage/bridge 存储天然按账号隔离（等价独立浏览器 profile）。

## 2026-12-31 · 单一来源收口（架构原则落地第 1 步）

- **共享功能装配清单**：新增 `extension/src/features.entry.js`（底座 `net/repair/net-collect/log-collect/event/chat` + 全部 feats + system map/hotkey 的 import，顺序与旧 `remote.entry.js` 完全一致）；
  `remote.entry.js` 改为 `import './features.entry.js'` → `import './boot.js'`，其余 `window.pocketcc` 调试面不变；
  `shell-lab/src/pcc-entry.js` 改为 import `extension/src/features.entry.js`（新增 feat 自动进沙箱，不再手工点选；
  沙箱 bundle 由 ~0.47MB → 4.2MB，含全部 feat）。
- **凭证链路统一（accounts-io 单一来源）**：
  - `shell-lab/stubs/auto-login.mjs`：删除自带 base64 解码，`tokenFields` 改用 `extension/src/core/accounts-io.js` 的 `parseToken`；仅保留游戏 hook 胶水；
  - `shell-lab/scripts/boot.mjs`：`loadCred()` 改用 `parseImport/normalizeRecord` 解析（兼容旧壳字段 `qqCode`→`webgameqqCode`），支持 `--uid` 选择记录；
    `cred-rotated.json` 改为写扩展 v2 聚合格式 `{v:2, entries:{uid:rec}}`（`updateTokenInDoc` 更新），`--cred` 可直接回放；
  - `cred-refresh` 桥：`pcc-entry.js` 收到该 op 时调用宿主 `__pccRefreshCredential`（boot 注入）→ `saveRotatedToken()`，与退出时扫 localStorage 兜底走同一入口/同一文件；
  - `build-pcc.mjs`：`__PCC_VERSION__` 读根 `package.json`（1.0.1），`__PCC_CHANNEL__` 读 `PCC_CHANNEL`（默认 dev，校验三档）。
- **文档同步**：`extension/README.md`、`skills/pocketcc-extension/SKILL.md` 更新“新增 feat 在 `features.entry.js` 追加 import”与入口说明。
- **验证**：
  - `node esbuild.config.mjs`（扩展构建）成功；`npx depcruise extension/src --config .dependency-cruiser.cjs` 无违规（463 modules）；
  - `node --test tests/kvk-gather-cleanup.test.js` 5/5 通过；`npx eslint extension/src/features.entry.js extension/src/remote.entry.js` 通过；
  - `node scripts/build-pcc.mjs` → bundle 4.2MB (version=1.0.1, channel=dev)；
  - `node scripts/boot.mjs 30000 --net --ws --pcc --netlog --cred cred-rotated.json`：`pcc-inspect.registeredIds` 已列出全部 feat（含 `autoHunt`、`floatCar`、`kvkWorldBoss` 等），
    `net.install=true`、`secondaryStatus=ok`、841 闭环 `status=0`、`errorCount=0`；
  - 旧格式 `cred-rotated.json` 读取正常，结束后成功写回 v2 聚合格式（`v=2, entries` 含 uid 记录）。

## 2026-12-31 · 干净心跳测试（11 分钟，M3 正式达标）

- 命令：`node scripts/boot.mjs 660000 --net --ws --pcc --netlog --cred cred-rotated.json --maxlines 400 > heartbeat-run.log`
  （在打野测试结束后启动，期间无并发登录/无浏览器扩展同账号运行）。
- 结果：
  - 主通道 `[ws] open wss://server-knight-s30500-s30999.rivergame.net/s30630?b=1` 1 次；推送通道 1 次；全程 `close=0`、`error=0`；
  - 无 20s 自动重登、无 `serverlist` 再次请求（登录仅一次）；`[cred] token rotated` 正常写回 `cred-rotated.json`；
  - `frameCount=33895`（660s，≈51 fps），`consoleLines=185`，`errorCount=0`、`errors=[]`；
  - 心跳：`[ws] send 15 bytes` ×149，`[ws] recv 66 bytes` ×65 / `recv 1 bytes` ×21（含推送通道控制帧），`send 1 bytes` ×21；
  - 协议层：`net.install=true`、`secondaryStatus=ok`、841 只读 req/resp 闭环 `status=0`、`labErrors=[]`。
- 结论：主通道 11 分钟稳定，上一次后台长跑的 `ws close 1006` 确为同账号并发登录所致；**同账号不并发运行**前提下满足 M3 ≥10 分钟口径。

## 2026-12-31 · 第二步：auto-hunt 真实写 feat 实测 + 打野录像逐键对拍

- **目标**：在沙箱内加载真实 `extension/src/feats/player/auto-hunt`（经 reactor），对 KVK C8 测试账号真实执行一次打野，
  并用 `dashcam/rec/dashcam-rec-20261231T090657-push-resource+push-tool.ndjson` 里的 3 段打野录像逐键对拍。
- **补齐的能力**：
  - [src/pcc-entry.js](src/pcc-entry.js)：新增内存存储桥桩（响应 `main->bridge` 的 `get/set/remove/cred-refresh`，回 `bridge->main`）、
    `lab.setupStorage(uid)`（`setNamespace('pocketcc.dev.u{uid}.')`）、`lab.inspect()`、`lab.startHunt(panelCfg)`、
    `lab.stopHunt()`、`lab.huntDiag()`（体力镜像/桥计数/运行态）；import 真实 auto-hunt feat 注册 spec。
  - [scripts/boot.mjs](scripts/boot.mjs)：补 `postMessage` 自派发、`--hunt` 触发（默认 `kvk:9201` / `single` / `count=1` / `presets=[1]`），
    诊断输出 `huntDiag`。
- **卡点与修复**：
  | 卡点 | 原因 | 处理 |
  | --- | --- | --- |
  | auto-hunt 启动后 3 拍只打印 `next check ... (after 60 sec)`，从不发 906 | 存储桥 `bridgeStats` 全 0：`storage.js` 的 `event.source !== window` 校验失败。vm 跨 realm 下外层 `sandbox` 对象 !== 沙箱内 `window`（`globalThis` 代理） | `postMessage` 桩的 `ev.source/ev.target` 改用 `vm.runInContext('window', ctx)` 内层 window；修复后 `bridgeStats={get:1,set:2,replies:3}`，当日计数成功读回 |
  | 第一拍立即跑时 `dailyStateLoaded` 仍为 false → 静默跳过，60s 后才真正派发 | `ensureDailyLoaded()` 异步读桥，`cycle.kick()` 同步先跑 | 现有 feat 逻辑如此（扩展同样），记录之；测试运行时长需 ≥65s |
- **实测结果**（`node scripts/boot.mjs 95000 --net --ws --pcc --hunt --netlog --cred cred-rotated.json --maxlines 250 > hunt-run.log`）：
  - 906 请求体与录像**逐字一致**：`{"minLevel":1,"maxLevel":5,"groupType":9201,"pointType":1}`
  - 906 应答 `status=0`：`point {x:396,y:86,k:30630,id:44231,pointType:2,m:{itemId:9201,level:1,mid:44231}}`
  - 902 请求体**键集/顺序与录像一致**：`marchType:5,x,y,armyList,armyListNew,heroList,trapList:[],break:0,formation:0,formationV2,extraArmy:{}`；
    值与录像不同仅因账号预设不同（本账号 `presets=[1]` → 9 格 army / `heroList:[237,225,239]` / `formationV2:1003`；
    录像账号 → `10101×20` / `[117,115,140]` / `1001`）
  - 902 应答 `status=0`：`marchId=4997235224525884480`、`marchType=5`、`target {itemId:9201,tx:396,ty:86,tk:30630}`、`marchArrive=1798684086`（56s 行军）
  - 随后推送 `10019 USER_MARCH_INFO`、`10007 MARCH_INFO`、`10021 PUSH_ENERGY(reason=ATTACK_MONSTER)` 等正常上线；
    feat 日志 `hunt march ok. seg=黑暗机甲 mode=single x=396 y=86` → `remaining=0` → `next check ... (after 600 sec)`（当日 count=1 已打满，正确转入 idle）
  - 全程 `errorCount=0`、`labErrors=[]`。
- **录像对拍**（`dashcam-rec-20261231T090657-push-resource+push-tool.ndjson`，180 行）：
  - 3 段打野序列（L17-54 / L79-114 / L144-175）：`906 req → 906 resp(point level=1,itemId=9201) → 902 req → 902 resp → push 10163 MARCH_ATTACKMONSTER_FINISH(pveId=920101)`。
  - 沙箱本次窗口 95s 内未观测到 `10163`（需等 56s 行军 + 战斗 + 回程，超出运行窗口）；后续用更长窗口/对拍脚本补这一键。
  - 录像 3 段 902 请求体除 `x/y` 外完全相同，906 请求体完全相同 → 固定键形已实证。

### 运行方式（第二步 · 打野实测）

```bash
cd shell-lab
node scripts/build-pcc.mjs
node scripts/boot.mjs 95000 --net --ws --pcc --hunt --netlog --cred cred-rotated.json --maxlines 250 > hunt-run.log 2>&1
# 可选：--hunt-key kvk:9201 --hunt-mode single --hunt-count 1 --hunt-presets 1 --hunt-min-stamina 0
```

## 2026-12-31 · 第二步：接入 pocketcc 协议层（只读验证）

- 新增 [src/pcc-entry.js](src/pcc-entry.js) + [scripts/build-pcc.mjs](scripts/build-pcc.mjs)：用仓库自带 esbuild 把
  `extension/src/core/` 的 `net.js`、`bus.js`、`reactor.js`、`activity-hub.js`（连带 game-api/chat/event 依赖）
  打成 325KB IIFE，产物 `build/pcc-sandbox.js`（已 gitignore）。零改动直接复用 extension 代码。
- `boot.mjs --pcc`：Script bundle 加载后注入协议层；主城（Home）就绪后自动 `netApi.install()`、`setLog(true)`，
  再挂一个只读 lab feat（`reactor.register` + `setConfig`）验证闭环：
  - `net.install() -> true`，`secondaryStatus` 由 `pending` 探明为 **`ok`**（主/次双通道 hook 就位）；
  - reactor 注册/激活：`{ registered: true, running: true }`；
  - 闭环（一次 `841 GET_ACTIVITY_DATA`，V1 send，只读）：
    - req：`{cmd:841, key:'send', data:{} }`，`net.req.841` 派发（`ts=1798677634079`）
    - resp：`net.resp.841` 事件 `status=0`、`reqTime=1798677634079`（与 req.ts 精确配对）、`data={alist:[26]}`
    - ACL 投影/对账：`activityHub` 合并 26 个活动，`watch` 回调触发 26 次；样本 `81200471/Activity_general_daily_merge2` 等
  - 全程 `errorCount=0`、`labErrors=[]`。
- 沙箱新增全局：`AbortController/AbortSignal`（reactor `entry.controller` 需要；vm 默认无）。
- 未完成/阻塞：**dashcam 实录逐键对拍**——本机仓库没有录制文件（`dashcam/store/` 被 gitignore 且不存在）。
  拿到 ndjson 录制后可与 `netApi.collecting()` 输出逐键比对；当前只做了协议层自身 req/resp 形态与活动投影验证。
- 尚未跑真实写类 feat（如城市宝箱领取）：lab 用只读 841 验证链路，避免对线上账号产生实际领取动作；
  需要时在 `--pcc` 入口挂真实 feat（需补 storage 桥接：`core/storage.js` 走 `postMessage` bridge）。
- 小坑：Home 场景加载 plist 时引擎 `PlistParser._parseXML` 因缺 `DOMParser` 落 `ActiveXObject` 抛错
  （被游戏捕获，不影响协议/逻辑，仅动画资源解析失败）；后续可补最小 DOMParser stub。

### 运行方式（第二步）

```bash
cd shell-lab
node scripts/build-pcc.mjs                                     # 重打协议层 bundle（extension 改动后）
node scripts/boot.mjs 30000 --net --ws --pcc --cred cred-rotated.json   # 登录→Home→install→841 闭环
```

## 2026-12-30 · M2/M3 达成（真 token 实测）

用真实账号凭证文件（`--cred`）实测结果：

- **M2 通过**：`serverlist 正常返回` → `连接GameServer成功` → 登录包发出（`[net-out] send cmd=1`, 1119B）→ 服务端全量快照（591KB，`cmd=1` / dlen≈513KB 解包后）。
  - WS 连接用 **Node 内置 WebSocket（无 Origin 头）握手成功**：`wss://server-knight-s30500-s30999.rivergame.net/s30630?b=1`。
  - 游戏还会连一条推送通道：`wss://knight-cn-group-push-ali-v2.rivergame.net/socket.io/sjzb/2235/?EIO=3&transport=websocket`（socket.io v3，Engine.IO 文本帧），Node 内置 WebSocket 同样能跑。
- **M3 通过（登录 + 进主城）**：完整任务链跑完，`Success to load scene: ...Home`，场景树为 **Home**（Main Camera / 3DCamera / UI Camera / HomePropertyItem 等主城节点齐全）。
  - 60s 稳定性实测：主通道 `open` 后无 `close`/`error`，心跳收发稳定（`[ws] send 15 bytes` ↔ `recv 66 bytes`），`errorCount=0`，frameCount 2579。
  - 网络活动：`net-in` 180 条、`net-out` 103 条（含 `cmd=847` 等启动期请求；主登录后连续发出若干业务请求）。
- **token 轮换**：登录后 `saveServerToken` 收到新 token（serverId 30630）；壳侧 hook 镜像到沙箱 localStorage，并在退出时清洗后写 `cred-rotated.json`（不覆盖输入文件）。

### 本轮新增的坑

| 卡点 | 原因 | 处理 |
| --- | --- | --- |
| 合成 token 报 `status:8` | token 无效（预期） | 仅用于验证 hook 与请求构造 |
| 真 token 后游戏卡在 Launch、20s 后重登 | **跨 realm `instanceof`**：Node 的 `WebSocket` 返回宿主 realm 的 ArrayBuffer，沙箱里 `e.data instanceof ArrayBuffer` 恒 false → 游戏二进制帧被当 JSON 解析，异常被吞 | 收到二进制帧后复制成沙箱 realm 的 `Uint8Array`（`dst.set(src); d = dst.buffer`）再派发 |
| `cred-rotated.json` 首次落盘带引号导致 serverlist `status:7` | `LocalStorageUtils.set` 存的是 JSON 字符串（`getItem` 读回带双引号） | 读回时先 `JSON.parse` 再清洗非 base64 字符；`loadCred` 同样清洗 |
| 看不到业务报文 | 需要观测 cmd | `--netlog`：包 `NetReciver.onMessage` 与 `NetMgr.NET.send/sendPB/sendPBV2`，打印 `[net-in]/[net-out]` |
| 重连/流程停在 Launch | 把二进制帧误判成 JSON | 同上（跨 realm 修复） |

### 当前运行方式

```bash
cd shell-lab
node scripts/fetch-entry.mjs                        # 拉入口+bundle+jsList 入 cache/（不执行）
node scripts/boot.mjs 10000 --net                   # 无 token：boot 到登录选账号面板
node scripts/boot.mjs 30000 --net --ws --netlog \
  --cred cred-rotated.json                          # 真 token：M2/M3（cred-rotated.json 每次轮换后自动更新）
```

`--cred` 支持：扩展导出库 `{v:2, entries:{uid:rec}}`、裸 `{"token":"…","qqCode":"…"}`、或本目录导出的 `{"serverInfoToken":"…"}`；`loadCred` 会自动挑最新记录。

### 未决 / 下一步

- 长时间心跳稳定性（≥10 分钟，README M3 口径）尚未跑满；单次 60s 已稳定。
- 协议层接入（README 第二步）：把 extension 的 `core/net.js` / `bus.js` / reactor 迁入沙箱，用 dashcam 实录做逐键对拍。
- 持久化：壳需要把轮换后的 token 写回自己的 `/data` 存储（当前原型只写 `cred-rotated.json`，且 localStorage 只在进程内）。
- GL stub 噪声：`Can not find vertex attribute: a` 每帧刷屏（假 GL 的 `getAttribLocation` 返回值/属性表可再收紧）；Image 假尺寸触发引擎 3300/3400 警告，不影响逻辑。
- SQLite/存储：游戏自身 `localStorage`（topwar_ 前缀）需按账号隔离并持久化。

## 2026-12-30 · M0/M1 达成

### 结果

- 引擎 **Cocos Creator 2.4.6**（web-mobile）在 Node 24 `vm` 沙箱 + 假 DOM/假 WebGL 下 boot 成功：
  - `settings` / `main` / `pingpp` / `cocos2d-js-min` 加载无 ReferenceError；
  - 假 WebGL 上下文被接受（引擎走 WebGL 渲染器路径，非 Canvas 回退）；
  - `Launch.fire` 场景加载成功、`cc.game` 主循环跑起来（rAF 16ms 驱动，约 60fps）；
  - Script bundle（8.3MB）、subpack（16.4MB）、subpack2（21MB）全部执行成功，`errorCount=0`；
  - 游戏自身任务链跑完（frontconfigget → 配置表 → 多语言 → 字体/UI prefab），到达 **LoginFlowNode + LoginWebAccountPanel**（选账号登录界面，无 token 时停在这里，符合预期）。
- 登录 HTTP 链路已打通（用合成 token 验证）：
  - `PlatformCore` 自动登录 hook 生效（等价扩展 `auto-login.js`）；
  - 发出 `GET https://serverlist-knight.rivergame.net/appServerListServlet?...&token=...&platform=webgame&channel=webgame_webgameCn...`；
  - 合成 token 被服务端判 `status:8`（无效凭证）→ 游戏报 `LoginFlow serverlist请求失败`，符合预期。

### 已补的 stub / 坑（打地鼠记录）

| 卡点 | 原因 | 处理 |
| --- | --- | --- |
| `document.ownerDocument` 只读 | FakeElement getter | 去掉对 document 的赋值 |
| 找不到 `qrcode` 脚本 | `jsList` 的实际 URL 在 `src/assets/...` | fetch 脚本下载 `src/<jsList>`；假 `<script>` 标签从 cache 读文件并执行 |
| 引擎创建 WebGL 失败 | 能力检测读 `window.WebGLRenderingContext`（不看 getContext 返回值） | 沙箱补 `WebGLRenderingContext` 全局；假 GL 用 Proxy 自动补常量/no-op |
| 卡在 LoadingUI 不推进 | 游戏 `PlatformCore.initServerAddress` 裸读 `elvah5` 抛 ReferenceError | 沙箱补 `elvah5: undefined`（浏览器里由 aihelp 内联脚本挂到 window） |
| 后续任务停住 | 跨域配置表在 `warcdn.rivergame.net`，XHR 只读本地 cache | XHR 支持 `--net` 同源/`*.rivergame.net` 按需回源并落 `cache/`（埋点域 bi-tracker/aliyuncs 跳过） |
| 接口响应被缓存污染 | 远程 API 无扩展名，按 pathname 缓存会串 token | 只缓存带静态扩展名的资源；`appServerListServlet` 等接口每次实时请求 |
| 游戏没打日志就停 | 游戏自有 Logger 把错误整批上报到 aliyuncs | 假 XHR 捕获并打印 `logstores/client/track` 请求体（含 FATAL 原因） |

### 当前运行方式

```bash
cd shell-lab
node scripts/fetch-entry.mjs                  # 拉入口+bundle+jsList 入 cache/（不执行）
node scripts/boot.mjs 10000 --net             # 无 token：boot 到登录选账号面板
node scripts/boot.mjs 20000 --net --ws \
  --cred creds.json                           # 真 token：M2 登录握手（creds.json 不入库）
```

`--cred` 支持两种格式：扩展导出库 `{v:2, entries:{uid:rec}}`，或裸 `{"token":"…","qqCode":"…"}`（`rec` 字段见 `extension/src/core/accounts-io.js`，取 `serverInfoToken`）。

### 未决 / 下一步

- **M2 等真实凭证**：token 是角色级、每次启动 serverlist 轮换；壳侧 hook 会在 `saveServerToken` 时镜像回 `topwar_app_serverToken`（后续需持久化回壳自己的存储卷）。
- **Node 原生 WebSocket 限制**：实测 Node v24.24.0（undici 7.30.4）`new WebSocket(url, [], { headers })` 的 `headers` 不生效，握手只带固定头 + `user-agent: node`，无 `Origin`。升级 Node 不解（标准 API 无 headers）；真需要头则用 `ws` 包或手写 TLS 握手。
- **握手探测结论（不充分）**：`server-knight.rivergame.net/s1` 带/不带 Origin 均 404；`knight-docker-server{,2,3,4}` 假 serverId 均 504（Tengine 上游超时），无有效 serverId 无法判定服务端是否校验 Origin；留待 M2 用真实 `serverUrl` 验证。
- 平台差异记录：浏览器 `PlatformWebgame.initServerAddress` 默认 `GetServerListUrl = https://serverlist-knight.rivergame.net/serverList`，而 `GameStart` 实际请求落到 `appServerListServlet`（`NetLineBiz`/`appConfigTask` 切换域后），以实际抓包为准。

---

## 2027-01-01 · 单进程多 isolate 可行性分析（内存优化方向）

**背景**：当前为 `pocketcc-cockpit`（Rust 管理端，无 Node 运行时）+ 每账号一个 `shell-host` 进程。单实例 debug 实测 RSS 平均约 722MB / 峰值 858MB（60Hz）；帧率三档 60/5/2 后 Home 后运行态 CPU 从约 25.5% 单核降到约 10.9%（约 -57%），但内存基本不变（RSS 平均约 760MB），5 账号线性估算约 4GB+，因此评估「单进程多 isolate」是否值得做。

**结论**：

- **技术上可行**：`deno_core` 允许同进程创建多个 `JsRuntime`（每个独立 V8 isolate + 事件循环），但当前 `shell-host` 是进程级单实例实现，需先完成改造：
  - 把全局静态状态改为 per-isolate（`OpState`/线程局部/实例 id）：`WS_REG`/`WS_SEQ`、`CTRL_QUEUE`/`CTRL_WAITERS`/`CTRL_SEQ`、`UPDATE_*_G`、`PROC_START`、`DASHCAM_SEQ`；
  - `main()` 从单账号/单控制口改为多账号实例编排（每 isolate 独立线程/独立 tokio runtime 或独立事件循环），控制 API 按账号隔离或统一调度；
  - 支持单 isolate 停止/重启/销毁重建，JS panic 需 `catch_unwind`，但 V8 OOM 属 fatal abort 无法可靠隔离；
  - `deno-boot.js`/`host.js` 的日志、存储、控制口、更新目录按 isolate 注入。
- **内存节省幅度大概率有限（估计 10%~25%，需实测）**：多 isolate 不能共享可变 JS 堆/对象；每个账号仍需完整加载游戏脚本（8MB + 16MB + 21MB 子包）与配置表（`config_optim2` ~24MB、`zh_cn` ~4.8MB），RSS 大头在 V8 JS 堆，不会变成 1/N；多进程之间操作系统本来已共享只读二进制/代码页，单进程主要省进程控制块、重复运行时与线程栈等。
- **风险**：一个 isolate OOM/原生崩溃会带崩全部账号（现有每账号进程模型天然故障隔离）；GC/大堆并发标记可能互相影响延迟；单账号重启与状态清理复杂。
- **更划算的优先顺序（先测再决定是否重构）**：
  1. 测清内存构成：增加 V8 heap statistics（`[heap] used/total/physical/executable/external/malloced/limit`）与 release 构建对比；
  2. 试 V8 内存参数：`PCC_V8_FLAGS`（如 `--max-old-space-size=...`、`--optimize-for-size`、`--max-semi-space-size`）+ 空闲 2Hz 后主动 GC/`low_memory_notification`；
  3. 评估精简游戏加载面（无头壳是否必须加载两个 16/21MB subpack — 潜力最大的单点）；
  4. 若仍要做单进程多 isolate：保留进程模式/单进程模式双实现（如 `shell-host --accounts a1,a2`），先 2 账号对比，实测节省 ≥30% 再默认切。

**状态**：结论已记录；按上述优先顺序继续做低风险测量（release、V8 heap、V8 flags、subpack 评估）。

### 2027-01-01 · 测试结果与 V8 heap snapshot 分析

- **Release vs Debug**：Release 60s RSS avg 698.8MB / max 848.6MB，Debug 709.4 / 847.7MB；`heap used 577.5MB / total 587.4MB`（84% RSS 是 V8 堆），release 基本不降内存。
- **V8 flags**（release 45s）：`--max-old-space-size=640 --max-semi-space-size=4` → RSS avg 638.8MB ≈ -9%、峰值 751.3 ≈ -11%，CPU 略升；`--optimize-for-size` 可到 625MB（-11%）但 CPU 从 23.5% 升到 41.8%，CPU 优先时不用。
- **Subpack 精简**：删掉 16.4MB/21MB subpack 脚本 → Login 报 ERROR 4928；替换为空 stub → `LoginFlow:initController Cannot read properties of null (reading 'connect')`；两个 subpack 含登录必需模块，不能直接裁剪。
- **Heap snapshot**（release 5Hz，进 Home 后导出，文件 726MB；节点 6.6M / 边 33.6M，self 544.1MB）：
  - 按类型：`array 197.0MB`（其中 `(object properties) 152.6MB`、`(object elements) 39.5MB`）、`string 140.1MB`、`object 73.3MB`、`code 56.2MB`、`native 29.3MB`、`object shape 21.9MB`。
  - 大字符串：配置表原文 ~**45.5MB**（`^--radar_event...`，被大量 `sliced string` 的 `parent` 引用持有）；subpack2/subpack/Script 脚本源 ~**20.0 + 15.7 + 7.9MB**、`pcc-sandbox` 源 ~8.0MB、语言表 ~5.2MB；脚本源由 `Script.source` 内部边保留。
  - 优化指向：若配置解析后能释放原始配置大字符串（需游戏配置加载器改造/确认是否被切片持有）、或降低脚本源常驻，理论可回收 ~50-100MB；`object properties` 152MB 是游戏配置/状态对象本体，属于真正必须有的大头，难以无痛削减。
  - `PCC_HEAP_SNAPSHOT=<path>` 环境变量可在 shell-host 退出时导出 `.heapsnapshot`。

### 2027-01-01 · 配置加载器定位与对象内存优化试验

- **配置加载器定位**（`assets/Script/index.40a0d.js`）：`TableManager.parseTable(e,t)` 把整表原文存入 `_rawTableMap[t]`（懒解析）；`doParseTable` 用 `^|` 切行、首行 `header`/第二行 `coltype`，`_tableMap[t]` 存行原文；`getTableGroup` 首次访问时把整表所有行解析成 row 对象，`getTableDataById` 仅按需解析单行；远程包 `config_optim2` 二进制响应按 `@||@` 分块 → `decryBinary` → 按 `^@^` 拆表名/正文（`doLoadProcess`）。
- **对象内存拆解**：`(object properties) 152.6MB` 中 ≥4KB 的 69.6MB 归 9,318 个普通 Object；普通 Object 484,616 个 self 21.8MB，Array 501,976 个 self 15.3MB，`(object elements) 39.6MB`；主要为配置表行对象/数组（`config_optim2` 约 24MB 原文解析后的数据）。
- **原型试验（失败）**：在临时 cache 的 Script 中把 `parseTable` 收到的表原文做 `JSON.parse(JSON.stringify(e))` 扁平化，试图切断 45.5MB 原串被 sliced string 引用；实测能正常登录到 Home，但 heap used **599.6MB**（比基线 577.5MB 更高）、RSS avg 709.6MB，说明复制整表原文反而增加对象/字符串占用，放弃该方案。
- **后续可试**：给 `TableManager` 打表使用埋点（哪些表被 `getTableGroup`/`getTableDataById` 访问、表大小）评估“跳过无用表”的收益；否则配置/状态对象只能在游戏数据加载层改写，宿主/V8 层无低风险压缩空间。

### 2027-01-01 · 配置表使用埋点 + 跳过无用表试验

- **埋点结果**（临时 cache 给 `TableManager.getTableGroup` / `getTableDataById` / `doLoadProcess` 加统计）：共 **1348 张表**，原文总 chars **21,665,001**；运行中被访问 **124 张**（约 12.0M chars），**未访问 1224 张**（约 9.66M chars，占原文 44.6%）。访问最多的表：`reward` 3.0M chars、`building` 2.26M、`item` 1.83M、`army` 1.49M；未访问大表：`pve_monster` 0.96M、`escort_truck` 0.35M、`hero_awakening_maxUpgrade` 0.34M、`radar_event` 0.26M 等。
- **试验 A（只跳过未访问表）**：在 `doLoadProcess` 加 allowlist 只保留 124 张使用表，登录/Home 正常（`bootErrors=0`、Home），但 `heap used=576.6MB`（基线约 576–577MB），**几乎无收益**；原因：原加载器本来就是懒解析，未访问表根本没解析成对象，只作为 raw 字符串切片存在；且 124 张已用表的切片仍持有 45.5MB 整串原串。
- **试验 B（跳过未用表 + 扁平化已用表 raw）**：`heap used=589.4MB`，反而更差（复制已用表原文增加 ~13MB）。
- **结论**：`array 197MB + object 73MB` 基本全部来自**实际被使用的 124 张表**的解析结果；跳过未用表无法降低对象堆内存。要实质下降只能在游戏数据访问层改成紧凑结构/裁剪已用表内容，或者走 Rust 完整协议重写；当前方案保留现状。

### 2027-01-01 · 近期功能/管理端/CI 收尾补充记录

- **帧率三档可配（60/5/2 Hz）**：
  - `deno-boot.mjs` rAF 驱动：登录态（进 Home 前）60Hz → 运行态（Home 后）5Hz → 空闲态（Home 后 2 分钟无面板/配置类控制请求）2Hz；`/api/frame-config` GET/POST 运行时更新，Rust CLI 支持 `--frame-login-hz/--frame-run-hz/--frame-idle-hz` 与 `PCC_FRAME_*_HZ` 环境变量；
  - cockpit 首页（Node 版与 Rust 版）提供帧率配置区，保存到 `accounts/_frame-config.json` 并推送给运行实例；
  - 实测（Windows debug/release）Home 后运行态 CPU 由 60Hz 的 25.5% 单核降至 5Hz 的 10.9% 单核（约 -57%）；60s 整体 34.0%→22.8%；RSS 几乎不变（约 699–709MB avg）。
- **Rust 管理端 `pocketcc-cockpit`（0f8411b）**：
  - 单二进制内嵌 cockpit/账号管理/功能面板页面（`web/cockpit/*`、`build/web/{panel,panel-bridge-host,popup,chrome-shim,accounts.html}`），无 Node 运行时依赖；
  - Rust 实现账号目录/凭证库解析（与 `accounts-io.js` 同口径，实测 `/api/accounts`、`/api/storage` 与 Node 版逐字段一致）、实例启停/重启/反代、帧率配置/推送、headless 导入验签（SHA-256 + P-256 + `__pccSandbox`）、`_instances.json`/`_web-storage.json` 兼容、autostart（`--autostart` + `/accounts` 勾选 `STARTUP_KEY.uids` 按 uid 映射，多别名取最近更新避免同账号双进程）、Windows `--install-autostart`（HKCU Run）/`--uninstall-autostart`、`--open-browser`；
  - 实跑验证：启动 `shell-host` 9.2s 进 Home、反代 `/instance-api/test1/api/status` 正常、推送 `runHz=4` 后 `mode=run, hz=4, intervalMs=250`、停止后清理 `_instances.json`；
  - Dockerfile 改为纯 Rust 运行时镜像（`pocketcc-cockpit` + `shell-host`，无 Node），CI 同步产物。
- **官方 OSS 同发 headless 沙箱包 + 首页导入（392b544）**：
  - `publish-oss.mjs` remote 模式除 `latest.json` + `pocketcc-remote-*.js` 外，额外构建并签名 `headless.json` + `pocketcc-headless-*.js`（同一 `.update-sign-key.pem`/版本号）；`oss-upload.mjs` 同批上传；
  - cockpit 首页支持「导入插件包」：**改为选择一个文件夹**（含 `headless.json` 与对应 `pocketcc-headless-*.js`），服务端校验 SHA-256 + 官方 P-256 签名 + `__pccSandbox` 后落盘 `updates/{bundle.js,cache.json}`，重启实例生效；Node 版与 Rust 版 `pocketcc-cockpit` 均已同步该页面；
  - 说明：本地正常运行不需要这两个文件，默认使用 `build/pcc-sandbox.js`（`from=baseline`）；仅导入/在线更新走 `headless.json`。
- **账号管理页自动启动**：`serve-cockpit.mjs` 与 Rust cockpit 读取 `_web-storage.json` 的 `STARTUP_KEY.uids`，按 uid 映射到账号目录（同 uid 多别名取 `updatedAt` 最新）；实测 `--autostart` 与勾选账号均能拉起实例。
- **首页 UI 调整**：总览自动刷新 5s→10s；「启动」按钮醒目样式；每张账号卡片在「实例状态」下方固定显示「功能配置」链接（不依赖实例是否在线）。
- **CI / 构建修复**：
  - `.github/workflows/shell-lab-linux.yml` 改为 `ubuntu-latest` + `windows-latest` 矩阵，构建 `pocketcc-cockpit` + `shell-host`（`cargo build --release --bins`），artifact 为 `shell-host-linux-x64` / `shell-host-windows-x64`；
  - 管理页 JS 产物（`panel.js`、`panel-bridge-host.js`、`popup.js`、`chrome-shim.js`、`accounts.html`、`pcc-sandbox.js`、`deno-boot.js`）由 `build-boot.mjs` + `build-all.mjs` 自动编译，新增 `scripts/pack-rust.mjs --check-only` 编译前校验并负责打包；
  - 本地 full CI 曾因 `node --test` 自动发现 `shell-lab/rust/test-dashcam.mjs` 与 `test-updater.mjs` 并行占 7392 端口失败，已重命名为 `dashcam-selftest.mjs` / `updater-selftest.mjs`（手动运行），并清理临时 test 脚本；本地 full CI 9/9 PASS；
  - 注意：GitHub 远端 `origin` 尚未推送 `feat/shell-lab-rust` 分支，云端 Actions 暂无运行记录；推送后 matrix 自动构建。
- **未推送/待办**：分支 `feat/shell-lab-rust` 待手动 `git push -u origin feat/shell-lab-rust`；云端 Actions 首次运行需确认 Linux/Windows 均成功（本地未实际跑 GitHub runner）；Docker 纯 Rust 镜像未实际 docker build 验证。

### 2027-01-02 · 去 curl/Node 依赖：纯 Rust HTTP 客户端 + 首页缓存拉取状态

- **纯 Rust HTTP/HTTPS 客户端**（`rust/src/http_client.rs`，基于 `std TcpStream` + `native-tls`）：支持 GET/POST、重定向、Content-Length/chunked；替换 `shell-host` 的 `op_host_curl` / 更新下载 / dashcam POST 及 Rust cockpit 的缓存下载，不再依赖外部 `curl`/`curl.exe`；Windows 用系统 TLS（schannel），Linux 走 OpenSSL（`libssl3`）。
- **Rust 版游戏缓存拉取**（`pocketcc-cockpit`）：`--fetch-cache-only` / `--fetch-cache` / `--no-fetch-cache`；cache/index.html 缺失时启动自动拉取 `index.html`/脚本/settings/jsList/bundleVers 到 `cache/`，实测纯 Rust TLS 下载 21 个文件 / 53.3MB 成功（与 `fetch-entry.mjs` 同布局）。
- **首页缓存状态提示**：工具栏新增「游戏缓存：…」状态与「刷新游戏缓存」按钮；`GET /api/cache/status` 返回 `state/current/fetched/hasCache/message`，`POST /api/cache/fetch {force}` 后台拉取并轮询显示进度；拉取完成后自动执行 autostart（首次无 cache 启动时为后台拉取，页面可见进度）。
- **厂家更新**：启动仅在 cache/index.html 缺失时自动拉取，不会每次检查更新；游戏更新后点「刷新游戏缓存」或执行 `--fetch-cache-only` 刷新 index.html 并按新 hash 拉取新增脚本/配置（旧 hash 文件保留无害）。
- **发布产物**：artifact 无需 Node / curl；仍需账号凭证（首次通过 `/accounts` 导入或复制 `accounts/`）；Windows 直接运行 `pocketcc-cockpit.exe` 即可自动补齐 cache。
