# shell-lab — 无头 JS 壳实验（Node 原型）

> 目标：验证「宿主壳 + 游戏 JS bundle + 假渲染层」路线的可行性——不用浏览器、不重写协议，
> 让游戏自己的代码在 Node 沙箱里完成 boot + 登录握手 + 状态同步。
> 本目录是**实验场**：代码允许糙，结论必须硬。

- [背景与路线选型](#背景与路线选型)
- [可行性依据（已在主仓库验证的事实）](#可行性依据已在主仓库验证的事实)
- [壳的架构](#壳的架构)
- [第一步：Node 原型（当前阶段）](#第一步node-原型当前阶段)
- [第二步：接入 pocketcc 协议层](#第二步接入-pocketcc-协议层)
- [第三步：宿主与引擎决策（Node / Rust / Go）](#第三步宿主与引擎决策node--rust--go)
- [风险清单](#风险清单)
- [已确认的环境事实](#已确认的环境事实)

---

## 背景与路线选型

「把 UI 砍掉、降低常驻开销」有三条路，选型结论：

| 路线 | 编解码/登录 | 渲染开销 | 改版维护 | 结论 |
| --- | --- | --- | --- | --- |
| ① C++ 全协议重写 | 自己逆向重写，每次更新重对拍 | 零 | **跟协议**，量级最重 | ❌ 工程上不划算 |
| ② headless 浏览器 | 游戏自己的代码 | SwiftShader/软渲染仍烧 CPU | 跟符号（同现状） | ❌ 渲染损失没甩掉 |
| ③ JS 引擎壳（本方案） | 游戏自己的代码，**bundle 随官方更新自动携带新协议** | **零**（假 canvas/WebGL） | 跟符号 + stub 面（churn 远低于协议） | ✅ 选它 |

③ 的本质：宿主只提供「真网络 + 假渲染 + 定时喂帧」，游戏 bundle 以为自己在浏览器里，
自己的编解码（PB V1/V2 信封、`msgIdReplaceMap` 换号）、平台登录、双通道心跳、
UserData 状态模型全部照常运转——这些恰恰是 ① 里最贵、最易碎的部分。

## 可行性依据（已在主仓库验证的事实）

1. **逻辑与渲染已解耦**：[anti-throttle.js](../extension/src/anti-throttle.js) 实证——隐藏页里
   rAF 整体暂停、由 Worker 心跳代喂帧，Cocos 主循环照常运转；常驻 **10Hz**、空闲 **2Hz** 下
   「逻辑减速但会话维持完好」。⇒ 壳里 rAF 按 10Hz 出帧即可，60fps 渲染对协议层是纯浪费。
2. **hook 面极小**：[net.md](../extension/docs/core/net.md) 收口为三个符号——
   `NetMgr.NET`（主通道实例）、`NetMgrSimple.prototype`（次通道原型）、
   `NetReciver.getInstance().onMessage`（入站单点）。pocketcc 侧迁移成本 = 找到这三个符号。
3. **报文对拍资产现成**：dashcam 真人 NDJSON 实录，可与沙箱内收发包逐键比对。
4. **分发/更新基建可复用**：mobile 端「正式包不带本体、OSS 拉取 + SHA-256 + ECDSA P-256 验签」
   整套可原样搬到壳上（[mobile/README.md](../mobile/README.md)）。

## 壳的架构

```
宿主（Node，后续可换 Rust/Go 等嵌 JS 引擎，见第三步）
 ├─ 沙箱：vm 隔离的 JS 运行环境，跑游戏原始 bundle（每次启动拉最新，协议自动跟版）
 ├─ 真实现（host 提供给沙箱）：
 │    WebSocket（Node 24 原生，wss 到游戏服）、HTTP（登录/区服列表/bundle 自更新）、
 │    定时器、Date/performance、localStorage → 落盘
 ├─ 假实现（JS stub 层，纯 JS，换引擎零改动）：
 │    window/document 最小面、canvas 2D/WebGL no-op 上下文、Image、资源加载器、
 │    audio、navigator、visibility 恒 'visible'
 ├─ rAF 驱动：boot 期 60Hz → 就绪后 10Hz（anti-throttle 已证明的安全频率）
 └─ pocketcc 侧（第二步迁入）：net / bus / reactor 原样，hook 三符号；UI 类 feat 不迁
```

## 第一步：Node 原型（当前阶段）

**目标**：零 C++ 成本，一周内拿到决定性结论——Cocos 2.x 压缩 bundle 在假 DOM 下能 boot 多远。

**方法**：

1. 下载入口页 `https://warh5.rivergame.net/webgame/index.html`（[constants.js:41](../extension/src/core/constants.js#L41)），
   枚举 `<script>` / 资源引用，逐个下载入 `cache/`（**只缓存不执行**，脚本与缓存分目录存放）。
2. 手搓 stub 层（`stubs/`），先给最小面，跑挂一个补一个——打地鼠是本阶段常态，不追求优雅。
3. `vm.createContext` 建沙箱，按 index.html 的顺序喂脚本；宿主侧 rAF 用 setImmediate/定时器喂帧。
4. 每前进一段就记录：卡在哪个 API、补了什么 stub、引擎内部走到哪一步（对照 bundle 里的日志字符串）。

**里程碑**：

- **M0** 脚本全部加载无 ReferenceError，Cocos 引擎初始化不炸（假 WebGL 上下文被接受）。
- **M1** 主循环跑起来：rAF 回调持续被调度，scheduler/timer 推进。
- **M2** 网络起搏：WebSocket 连上游戏服，登录请求发出（**决定性里程碑**——平台鉴权 + 握手通过）。
- **M3** 状态同步：登录全量快照（UserData 侧）解析完成，心跳稳定 ≥ 10 分钟。
- **M4** 埋点收数：拿到[第三步](#第三步宿主引擎决策node--quickjs--v8)所需的三项测量值。

**打地鼠预期战场**（按出现概率排序）：

- canvas `getContext('webgl')` → no-op 上下文（最大概率的拦路虎，Cocos boot 即建上下文）；
- 资源管线：Image onload / 贴图加载 / spine 动画加载失败是否阻断主城加载流程；
- 环境探测：bundle 可能按 `navigator.userAgent` / `window.` 特征分支，stub 要装得像；
- 平台登录：确认 token 获取路径（复用浏览器已有会话凭证 vs 壳内复刻平台登录流程）；
- 登录参数里的设备指纹/分辨率上报：需要给合理假值，且与服务端校验对拍。

**止损判据**：若 M2 之前累计投入超过两周、或发现登录流程与服务端强校验的渲染侧信号绑定
（例如必须回报真实渲染结果），记录结论后放弃 ③，回到「真浏览器 + 降帧」的 ②′ 变体。

## 第二步：接入 pocketcc 协议层

M3 达成后：

1. 把 extension 的 `core/net.js`、`bus.js`、reactor 迁入沙箱（它们是纯 JS，去掉 chrome.* 依赖即可）；
2. hook 三符号，用 dashcam 实录做**逐键对拍**：同一操作在沙箱与真浏览器的 req/resp 形态一致；
3. 跑 1-2 个纯协议 feat（如城市宝箱领取）验证闭环：ACL 投影 → 发包 → 应答 → 对账。

此步不涉及 UI 类 feat（战备坞等读 Cocos 节点的一律不迁）。

## 第三步：宿主与引擎决策（Node / Rust / Go）

本步的本质是**选 JS 引擎**，宿主语言是附带决定（不限定 C++）。各语言的引擎绑定成熟度：

| JS 引擎 | Rust | Go | C/C++ |
| --- | --- | --- | --- |
| QuickJS(ng) | `rquickjs`，一线维护 ✅ | `buke/quickjs-go` 等 CGO 绑定，维护一般 ⚠️ | 原生 |
| V8 | `v8` crate（Deno 团队官方维护）+ `deno_core` 现成事件循环 ✅✅ | `v8go`，版本滞后 ⚠️ | 官方 API 但构建链噩梦 |
| goja（纯 Go 解释器） | — | ✅ 原生无 CGO；兼容性/性能未对本 bundle 验证 | — |

**性能门槛用 M4 的三个测量值决策，不拍脑袋**（QuickJS / goja 均无 JIT，按 V8 耗时 ×15 推算）：

| 测量项 | 测法（Node 原型内埋点） | 换无 JIT 引擎的达标线 |
| --- | --- | --- |
| 常驻 tick 耗时 | 就绪后逐帧计时取 P95 | ×15 后 < 60ms（10Hz 预算 100ms） |
| 登录快照解析耗时 | M3 阶段一次性计时 | ×15 后不超游戏心跳容忍（对照实录登录期包间隔） |
| boot 总 JS 耗时 | 加载到主城就绪累计 | ×15 后 < 3 分钟（仅体验成本） |

候选路线对比：

| | Node 子进程 | Rust + deno_core(V8) | Rust + rquickjs | Go + goja | C++ 系 |
| --- | --- | --- | --- | --- | --- |
| 单实例内存 | ~150-300MB | ~100MB | **~30-80MB** | ~50-100MB（Go 运行时基线吃掉一部分） | 同引擎 |
| 壳体积 | 需装 Node | ~30MB | **~2-5MB** | ~10-20MB（单文件部署） | 视引擎 |
| 调试 | **inspector 全套** | **inspector 全套** | printf | printf | printf |
| 性能余量 | 最大 | 大 | 小（快照解析期 rAF 硬停拍是已知隐患） | 小，兼容性未验证 | 视引擎 |
| 多开 N 账号 | N×200MB | N×100MB | **N×50MB** | 中 | 视引擎 |
| 原型迁移成本 | — | **≈0（Node 原型即 V8+ops，deno_core 是其产品化）** | stub 层零改动，ops 重写 | stub 层零改动，ops 重写，**M0-M3 须重验** | 全重写 |

**决策规则**：

- 无「单机多开 / 极小部署」硬需求 → **Node 就是终态**；
- 有多开需求且三项测量全绿 → **Rust + `rquickjs`**（无运行时，QuickJS 省内存优势全额落袋；
  QuickJS 只给纯 ECMAScript，WebSocket+TLS、HTTP、TextEncoder/atob、crypto.subtle 全是宿主活，清单明确）；
- 性能测量有红项但仍要原生化 → **Rust + `deno_core`**（保 inspector，原型迁移成本≈0）；
- 强 Go 技术栈偏好 → Go + goja，但须对 goja 重跑 M0-M3（另一引擎，非平移）；
  CGO 绑 QuickJS 不推荐（跨语言回调 + Go 调度器钉线程是坑，且绑定维护性差）。

**部署环境约束：绿联 NAS Docker（矩阵翻转，2026-12-30）**

目标宿主为绿联 NAS（NASync 系，N100/N305 级效率核，单核性能≈桌面的 1/3~1/2），Docker 常驻。
这是「内存富余、CPU 稀缺」的环境，上文桌面导向的结论在此**翻转**：

- 常驻 tick 是 7×24 真实成本：V8 在 NAS 上约 3-6% 核（10Hz 档）/ ~1% 核（2Hz 空闲档）；
  解释器（rquickjs/goja）×15 再 ×慢核修正 = **30-90% 核**，一账号烧半个核，直接出局；
- 登录快照解析在慢核解释器上可能达数十秒，游戏 1s 心跳基本必掉（M2 的已知隐患在 NAS 上升级为大概率事件）；
- rquickjs 省下的 40-60MB 内存在 8-16GB 的 NAS 上无意义，换来的 CPU/发热却是持续成本。

| NAS 场景排序 | 方案 | 说明 |
| --- | --- | --- |
| 🥇 | Rust + deno_core | JIT 在慢核上是刚需；scratch 镜像 ~40MB；多开 = 单进程多 isolate；inspector 绑内网可远程调试 |
| 🥈 | Node 容器（阶段性终态） | `node:24-alpine` + `restart: unless-stopped` 当看门狗；单账号下可能永远够用 |
| 🥉 | rquickjs / goja | 桌面最优解在 NAS 被 CPU 判死；goja 另叠加引擎兼容再验证 |

Docker 落地要点：① 看门狗降级为 restart 策略 + healthcheck（探游戏心跳定时器活性）；
② inspector 端口只绑内网；③ 确认 NAS 为 x86（NASync 基本全是；ARM64 亦有 deno/Node 官方支持，不构成阻碍）。

**远程访问：Tailscale（选型确认，2026-12-30）**

- 出站通知（首选起步）：看门狗挂点顺推 webhook（Bark/Telegram 等），零入站端口，标题带账号名；
- 远程配置：Tailscale 容器（host 网络）+ 手机/PC 客户端，`http://<ts-ip>:8790`（cockpit 唯一入口）如同在家局域网；
  兼作远程 inspector 调试隧道；
- 公网直通（端口转发/裸云隧道）不推荐——壳持有游戏凭证，不开公网暴露面。

**多账户部署（需求修正：一部手机管理多个账号，2026-12-30）**

「多账户」指**管理面**——手机上一个入口管理/监视全部账号；各账号仍是独立 shell 实例。

进程模型（不变）：**每账号一容器**（同一镜像、各自 /data 卷）。N100 的瓶颈是 CPU 不是内存，
7×24 无人值守下「一账号崩、自己 restart、别的账号无感」最值钱；增删账号 = compose 加删一段。

UI 组织（随需求修正调整）：**cockpit 是唯一入口、阶段 1 必做**——手机一个书签进总览页
（全部账号的连接态/心跳/feat 开关矩阵一屏看全），点账号进完整监视+配置 UI。
各账号 UI **不映射宿主端口**，cockpit 经 Docker 内部网络按服务名反代
（`http://shell-a1:8787`），宿主机只暴露 cockpit 一个口子（过 Tailscale）——
攻击面收敛单点、token 只管一个入口。出站通知带账号名（多账号刚需）。

```
Tailscale ──► 手机（一个书签）──► cockpit :8790（唯一映射端口）
                                    ├─ 总览：N 账号状态矩阵
                                    └─ 反代 ──► shell-a1/a2/a3:8787（容器网内，不出宿主）
```

| 每账号一容器（推荐，2-5 账号） | 单进程多 isolate |
| --- | --- |
| ✅ restart 独立拉起 | ❌ 一崩全崩 |
| ✅ 各自 /data 卷凭证隔离 | ⚠️ 靠代码纪律 |
| ✅ compose 段落式增删 | isolate 生命周期管理 |
| N × 150-300MB（Node） | 30 + N × 80MB（deno_core） |
| 适用 2-5（N100 CPU 先到顶） | N ≥ 10 才赢 |

- 容量红线：N100 + 16GB ≈ 3-5 账号（每账号 10Hz 档 3-6% 核），更多该换硬件不是换架构；
- M2 扩条：登录模块参数化（账号 → 凭证映射为壳输入项），第二账号起验证泛化性；
- 关联风险属使用侧（同 IP 多账号常态，但账号间联盟/资源往来有关联判定风险），
  归 README 已声明的「封号风险自担」范畴。

**关键保值性**：stub 层、pocketcc 协议层、remote.js 全是纯 JS——换引擎一行不改；
宿主 ops 契约保持窄面（WebSocket / HTTP / 定时器 / 存储 / rAF 驱动五件套），对所有宿主语言路线保值。
这是「先 Node 后决策」成立的根本原因。调试税提示：stub 面完全冻结前别急着离开 Node
（--inspect 打地鼠效率是 printf 的十倍）。

## 风险清单

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| Cocos boot 对 WebGL 上下文调用面要求超预期 | 高 | M0 即可证伪；no-op 上下文按需补方法 |
| 登录流程与渲染侧信号强绑定 | 高 | M2 即可证伪；这是路线级止损点 |
| 服务端行为指纹（极简客户端只发功能包，缺加载上报等） | 中 | 对照实录补齐登录期/加载期全量包族 |
| 游戏改版导致 stub 面漂移 | 中 | stub 面集中在引擎 boot 层，churn 远低于协议；每次更新跑 M0-M3 回归 |
| QuickJS 快照解析期心跳掉线 | 中（仅第三步） | 三项测量值前置把关 |
| 凭证安全（项目承诺「凭证不出设备」） | 约束 | 壳只在本机跑；不做任何云端部署形态 |

## 已确认的环境事实

- Node **v24.21.0**（原生 WebSocket 已稳定，免 `ws` 依赖）；npm 11.19.0。
- 游戏入口：`https://warh5.rivergame.net/webgame/index.html`（`extension/src/core/constants.js` 的 `GAME_HOME`）。
- 游戏引擎：Cocos（`cc.Node` / CCGame 可见性门控 / Creator 2.x 特征，见 anti-throttle.js 注释）。
- 本目录约定：`scripts/` 放实验代码，`cache/` 只存下载的游戏资源（**不执行**），路径以参数传入。

## Rust 管理端（无 Node 运行时依赖）

`rust/target/<profile>/pocketcc-cockpit(.exe)` 是 Rust 重写的 cockpit 管理端，静态页面（cockpit/账号/功能面板）已编译进二进制，内部管理 `shell-host` 实例，不再需要 Node：

```powershell
# 构建（先确保 build/web 与 web/cockpit 已有产物）
cargo build --release --manifest-path shell-lab/rust/Cargo.toml

# 运行（默认 accounts=<root>/accounts，管理 http://127.0.0.1:8790/）
shell-lab\rust\target\release\pocketcc-cockpit.exe

# 注册 Windows 登录自启（HKCU Run/PocketCC，启动后自动打开管理页）
shell-lab\rust\target\release\pocketcc-cockpit.exe --install-autostart --open-browser
shell-lab\rust\target\release\pocketcc-cockpit.exe --uninstall-autostart
```

支持参数：`--root <shell-lab 根>`、`--accounts-dir`、`--rust-bin`、`--instance-base-port`、`--update-url`、`--autostart`、`--host/--port`、`--open-browser`、`--install-autostart/--uninstall-autostart`；环境变量 `PCC_CHANNEL`、`PCC_UPDATE_URL`、`PCC_UPDATE_PUBKEY`、`PCC_AUTOSTART_ALIASES`、`PCC_INSTANCE_API`。原有 Node 版 `scripts/serve-cockpit.mjs` 保留作为对照/回退。
