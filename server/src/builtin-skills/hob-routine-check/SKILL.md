---
name: hob-routine-check
description: 给定时任务写检查脚本（create_routine、update_routine 的 check）之前读：输出怎么处理、怎么记住上次看到哪里、脚本里怎么调你的工具、存之前怎么验。
metadata:
  title: 写检查脚本
  # 2026-12-14 核过：routines.ts 仅基于 buildRouterTools 过滤 scriptToolList，检查脚本不含任何云桌面工具（含 desktop_browser_ui 及 browserHandoff）或浏览器环境，不为定时检查开云桌面权限
  # 434 核过：登录仍只供对话和任务使用，例行检查脚本不提供云桌面工具。
  # 441 核过：router-tools.ts 只把建话题时的工作目录锁换成归属树判断，和检查脚本无关。
  # 2026-12-16 核过：router-tools.ts 挂载 search_market_apps，不进入 scriptToolList，检查脚本工具集合无变化。
  # 499 二审：检查排队与处理中暂不进入主动事实；整轮结束才记送达，失败恢复可重试；脚本接口不变。
  # 2026-12-18 核过：router-tools.ts 只给 searchTools 多传「设置 → 通用」里的代理（WebRouter 子进程用），web_search、web_fetch 的名字和参数不变，检查脚本不受影响。
  # 2026-12-21 核过：router-tools.ts 仅移除 show_page 注册，不影响 scriptToolList，检查脚本工具集合无变化。
  # 2026-12-22 核过：router-tools.ts 仅调整群转交（message_assistant）、同群/同助手话题互转（open_topic）与 report_back，不进入 scriptToolList，检查脚本工具集合无变化。
  # 2026-12-22 核过：router-tools.ts 只把出卡逻辑挪进 router.ts，scriptToolList 不变。
  # 2026-12-22 核过：定时任务记录改存数据库，检查脚本的状态文件、接口和输出规则不变。
  # 2026-12-22 核过：检查脚本改从执行接口起进程，目录、可用工具和脚本接口不变。
  # 2026-12-22 核过：检查脚本里调用工具时，插件的钩子也会先过一遍，拦下的照普通工具报错返回；脚本接口不变。
  # 2026-12-22 核过：script-tools.ts 只改了工具服务没起来时下次再试，tools 的用法不变。
  # 2026-12-23 核过：定时的说法改用 shared/cron-text.ts，只影响界面文字，检查脚本不变。
  # 2026-12-23 核过：router-tools.ts 仅改 report_back 和 open_topic 对转交状态的判断，都不进入 scriptToolList，检查脚本不受影响。
  # 2026-12-23 核过：router-tools.ts 只改成只读还没答的审批，scriptToolList 和检查脚本不变。
  # 2026-12-24 核过：router-tools.ts 只改主助手记完规则后的返回说明，不进入 scriptToolList，检查脚本不受影响。
  checked: 2026-12-24 17:05
  sources: server/src/router-tools.ts server/src/routines.ts server/src/script-tools.ts
---

# 写检查脚本

检查脚本让定时任务到执行时间先自己看一眼有没有新情况。没有就什么都不做，不花模型调用；有了才提醒用户或者交给你。

## 输出就是结论

- 没有输出：这次什么都不做。
- 有输出：then 为 notify，把输出原样发到对话提醒用户，不叫醒你，任务内容不会执行；then 为 job，把输出和任务内容一起交给你处理。要看了输出再判断、再动手的，填 job。
- 非零退出算检查失败。
- 每次有输出都会这样处理一次，不看上一次的处理完没有：同一件事连着输出几次，就会处理几次。只该处理一次的，在状态文件里记下已经输出过的，下次跳过。

## 记住上次看到哪里

- 脚本在这个定时任务自己的目录里运行，状态文件存在当前目录，记住上次看到哪里。
- 第一次运行还没有状态时只记下现状，不输出：这时候看到的都是早就有的东西。
- 脚本用到的其他文件也放在这个目录，跟着定时任务走。

## 在哪里运行

用户接进了自己的电脑时，用 check 的 computer 选脚本在哪台上运行。要看某台电脑上的文件、仓库、服务，或者只有那台连得到的网络，就在那台上运行；看网站、调插件这类和电脑无关的，在 Hob 这边运行，电脑关着也照常检查。

- 在电脑上运行时，脚本在那边也有自己的目录（在 `~/.hob-connect/data/` 下面，create_routine 会写出是哪一个），状态文件照样存在当前目录；要看的项目写完整路径。
- 到执行时间电脑离线，这一次就不检查，也不提醒用户，连上以后从下一次接着检查。

## 调用你的工具

脚本是 bash。要调用你的工具（包括插件的），用 node 运行 JS，全局对象 tools 就是你能用的工具：

```bash
node --input-type=module -e 'console.log(await tools.find_knowledge({ days: 1 }))'
```

脚本里只提供可脚本化工具（联网、知识库、生图与插件工具），不含 Webhook 管理这类仅限对话的工具，也不含任何云桌面工具（如 `browser`、`desktop_screen`、`desktop_app` 和窗口工具）；不确定有哪些，用 `tools.$list()` 看。

## 存之前先跑一遍

脚本先在你的工作目录里照着跑（要在某台电脑上运行的，就在那台上试）：第一次没有输出、只留下状态文件；再跑一次，没有新情况时还是没有输出；让它看的东西变一下（或者改一下状态文件装作变了），输出的正是你要提醒或者要处理的内容。三样都对，再把脚本全文填进 check。
