// 共享功能装配清单（单一真相源）：import 顺序 = 加载与注册顺序，不得随手重排。
// 用户：remote.entry.js（Chrome 扩展 MAIN world 远程体）、shell-lab 沙盒实例、cockpit 功能面板 bundle。
// 新增 feat：只在本文件追加 import（并同步 core/menu.js），三端自动继承；不要在各端另维护清单。
// 注意：本文件不含 boot.js / window.pocketcc 调试面 / 浏览器页面装配，这些由各宿主入口自行负责。
import './core/net.js';
// 维修服务（引擎）在模块加载期向 repair-capability 注册中性句柄：与 quickRepair 是否启用解耦，
// 战备坞补员随时可读/可执行。显式导入避免依赖「某个 feat 恰好先被引入」的隐式顺序。
import './core/repair/index.js';
import './core/net-collect.js';
import './core/log-collect.js';
import './core/event.js';
import './core/chat.js';
import './feats/activity/floatcar/index.js';
import './feats/activity/red-bag/index.js';
import './feats/activity/bargain-shop/index.js';
import './feats/activity/titan-blessing/index.js';
import './feats/alliance/alliance-help/index.js';
import './feats/activity/domain-treasure/index.js';
import './feats/activity/domain-treasure-gift/index.js';
import './feats/player/mine-cave/index.js';
import './feats/player/hero-recruit/index.js';
import './feats/activity/launch-silo/index.js';
import './feats/activity/secret-realm/index.js';
import './feats/activity/cs-hunt/index.js';
import './feats/cq26/train/index.js';
import './feats/cq26/excav/index.js';
import './feats/cq26/shop/index.js';
import './feats/cq26/wl-chest/index.js';
import './feats/cq26/energy-convoy/index.js';
import './feats/cq26/ice-shake/index.js';
import './feats/cq26/feast/index.js';
import './feats/cq26/wl-mine/index.js';
import './feats/cq26/mammoth/index.js';
import './feats/cq26/ark-energy/index.js';
import './feats/cq26/wl-beast/index.js';
// KVK 赛季玩法（按规划功能优先级引入）
import './feats/kvk/kvk-world-boss/index.js';
import './feats/kvk/kvk-alliance-tower/index.js';
import './feats/kvk/kvk-gather/index.js';
import './feats/kvk/kvk-ark-fight/index.js';
import './feats/activity/mask-dance/index.js';
import './feats/activity/super-value-gift/index.js';
import './feats/player/auto-farm/index.js';
import './feats/player/gather-preset/index.js';
import './feats/player/auto-hunt/index.js';
import './feats/player/fear-star-rally/index.js';
import './feats/player/radar-task/index.js';
import './feats/activity/sea-treasure/index.js';
import './feats/activity/mecha-treasure/index.js';
import './feats/activity/aureole-slot/index.js';
import './feats/activity/city-award/index.js';
import './feats/alliance/alliance-gift/index.js';
import './feats/alliance/alliance-rally/index.js';
import './feats/player/source-of-war/index.js';
import './feats/alliance/alliance-boss/index.js';
import './feats/alliance/alliance-science/index.js';
import './feats/alliance/alliance-behemoth/index.js';
import './feats/alliance/alliance-defender/index.js';
import './feats/player/daily-supply/index.js';
import './feats/player/mail-auto-read/index.js';
import './feats/player/monthly-card/index.js';
import './feats/player/ad-diamond/index.js';
import './feats/player/bounty-quest/index.js';
import './feats/player/auto-coin-collect/index.js';
import './feats/player/city-skill/index.js';
import './feats/battle/war-dock/index.js';
import './feats/battle/quick-repair/index.js';
import './feats/player/player-like/index.js';
import './feats/alliance/relic-reward/index.js';
import './feats/player/truck-intercept/index.js';
import './feats/player/armory-material/index.js';
import './feats/player/potion-craft/index.js';
import './feats/player/beast-breed/index.js';
import './feats/player/secret-weapon-drop/index.js';
import './feats/player/one-click-claim/index.js';
import './feats/player/daily-deal/index.js';
import './feats/player/limited-time-offer/index.js';
import './feats/player/shopping-cart/index.js';
import './feats/player/vip-daily-gift/index.js';
import './feats/player/decoration-free-gift/index.js';
import './feats/player/birthday-bless/index.js';
import './feats/player/sandbox-drill/index.js';
import './feats/battle/quick-attack/index.js';
import './feats/battle/imperial-decree/index.js';
import './feats/battle/auto-defense/index.js';
import './feats/system/chat/index.js';
import './feats/system/scheduled-refresh/index.js';
import './feats/system/map/global-map.js';
import './feats/system/map/quick-jump.js';
// 游戏内快捷键：core/hotkeys.js 集中注册表，非 feat——import 即 hotkeys.bind 自激活，
// 全局仅一个 window 捕获监听统一分派（打字让位/修饰键放行/场景门控/preventDefault）。
import './feats/system/hotkey/fly-home.js';
import './feats/system/hotkey/scene-toggle.js';
import './feats/system/hotkey/open-bag.js';
import './feats/system/hotkey/close-popup.js';
import './feats/system/hotkey/battle-panel.js';
import './feats/system/hotkey/aux-docs.js'; // 展示型键位（F8/Ctrl+K/Ctrl+M，行为在各 feat，仅登记进「快捷键一览」）
