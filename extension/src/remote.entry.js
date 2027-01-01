// 远程体入口（MAIN world）：按依赖顺序导入模块（IIFE 副作用执行），末尾拼接 curated 调试面。
// 产物不直挂 manifest，而是由薄壳 shell.js 取回文本后在 MAIN world 执行（刷新页面即升级到最新版）；
// 未配置远程通道时壳就执行包内同一份 dist/remote.js，行为与直挂完全一致。
// feat 目录层级对齐面板菜单树（core/menu.js）七类别：player / alliance / activity / cq26 / kvk / battle / system。
// 导入顺序 = 旧 manifest content_scripts 顺序：net 先于 feat，feat 先于编排器 boot；装配清单唯一真相源是 features.entry.js。
import './features.entry.js';
import './boot.js';

import { bus } from './core/bus.js';
import { game } from './core/game.js';
import { debug as gameApi, worldSignals } from './core/game-api.js';
import { storage } from './core/storage.js';
import { reactor } from './core/reactor.js';
import { defense } from './core/defense.js';
import { worldState } from './core/world/state.js';
import { installDevtools } from './core/devtools.js';

// 调试面：逆向时在控制台直接戳——pocketcc.game.get('DataCenter')、pocketcc.bus.emit('net.10912', fakeEv) 模拟推送、
// pocketcc.reactor.isRunning('floatCar') 看功能起停、pocketcc.gameApi.march.flags() 看跨服战场判定器；
// net 句柄由 net.js 自挂到 window.pocketcc.net；
// reactor 功能改为自注册说明书，不挂 window.pocketcc.<feat>。这里只并入 core 工具，不覆盖已有键。
// 聊天通道同理：pocketcc.chat.status() 看连接与房间、pocketcc.chat.on('push', fn) 收频道消息；
// on/off 直连聊天 socket 并自带实例更替重挂（登录重连/故障转移/PAB 心跳重建后订阅不丢）。
// 调试专用（不绑 feat、不入生产调用链）：世界态一览——`pocketcc.worldState.dump()` 看当前归一结果
// 与四路原始信号（kind/place/phase/gen/raw），`pocketcc.worldSignals.mapTypeName()` 等单点取原值，
// 用来验证「你现在究竟在哪一种场景里」，不必等活动复现。
window.pocketcc = Object.assign(window.pocketcc || {}, {
  bus,
  game,
  gameApi,
  storage,
  reactor,
  defense,
  worldState,
  worldSignals,
});

// dev 专属探针（testRelocateNear/flyDiag 等）已外移 core/devtools.js；
// release 构建 esbuild define __DEVTOOLS__=false → 死代码消除，不进生产包。
if (__DEVTOOLS__) installDevtools();
