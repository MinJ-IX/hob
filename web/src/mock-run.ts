// 执行过程页的演示数据（?mock=1&scene=run-*）：任务详情和助手回复的执行过程。
// 内容现编，领域各不相同（咖啡馆成本、报名名单、供应商报价、徒步路线、读书会、仓库盘点），不写真实环境。
import type { Job, JobStep, TurnTranscript } from "../../shared/types.ts";
import type { AssistantSummary, Item } from "../../shared/types.ts";

export const RUN_SCENE_IDS = [
  "run-job-running",
  "run-job-brief-open",
  "run-job-done",
  "run-job-failed",
  "run-job-rounds",
  "run-job-compact",
  "run-job-150",
  "run-turn-running",
  "run-turn-thinking-dark",
  "run-turn-tool-dark",
  "run-turn-done",
] as const;
export type RunSceneId = (typeof RUN_SCENE_IDS)[number];

/** 场景在界面上怎么打开：任务用 #/job/<id>，回复用 #/chat/<助手>/turn/<条目>；侧栏和移动端的样子照 mock 其他场景。 */
export const RUN_SCENE_UI: Record<RunSceneId, { sel: string | null; panel: string; collapsed: boolean; dark: boolean; mobile: "list" | "topics" | "chat" }> = {
  "run-job-running": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "run-job-brief-open": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "run-job-done": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "run-job-failed": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "run-job-rounds": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "run-job-compact": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "run-job-150": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "run-turn-running": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
  "run-turn-thinking-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "run-turn-tool-dark": { sel: "hob", panel: "now", collapsed: false, dark: true, mobile: "chat" },
  "run-turn-done": { sel: "hob", panel: "now", collapsed: false, dark: false, mobile: "chat" },
};

export function isRunScene(scene: string): scene is RunSceneId {
  return (RUN_SCENE_IDS as readonly string[]).includes(scene);
}

const NOW = () => Date.now();
const at = (base: number, sec: number) => new Date(base + sec * 1000).toISOString();

const BRIEF = `## 背景
老城区那家咖啡馆下个季度要重新定价，老板想知道每杯咖啡到底赚多少。原始数据有两张表：菜单表记着每款饮品的配方，进货单记着每种原料的进价和单位。两张表的单位写法不一样，牛奶有的按升、有的按毫升，咖啡豆有的按克、有的按公斤，要先统一再算。

## 要做
1. 先读 \`data/menu/q3-items.csv\` 和 \`data/purchases/2026-07.csv\`，把每款饮品的配方换算成统一的克数和毫升数。
2. 用 \`scripts/unit-cost.mjs\` 算每杯的原料成本；进价有波动的，取七月的平均价，并在报告里写明取法。
3. 按饮品、按时段两个维度找毛利低于 40% 的品类，逐条写出是售价低、配方重，还是进价涨了。
4. 核对新的定价方案：每杯售价提高 1 元后，毛利和月销量的预估分别是多少，附上算法。

## 交付
- \`out/margin-report.md\`：结论放在最前面，每个品类一段，附上计算用到的数字。
- \`out/unit-costs.csv\`：每款饮品一行，列为名称、配方、成本、售价、毛利率。

## 注意
不要改动 \`data/\` 下的原始表。单位换算有疑问的地方写在报告里，不要猜。`;

/** 一步工具：offset 是相对任务开始的秒数；没有 durationMs 的就是还在跑。 */
function tool(base: number, id: string, sec: number, name: string, title: string, args: Record<string, unknown>, extra: Partial<JobStep> = {}): JobStep {
  return { id, kind: "tool", at: at(base, sec), name, title, args, ...extra };
}
const bash = (base: number, id: string, sec: number, command: string, extra: Partial<JobStep> = {}) =>
  tool(base, id, sec, "bash", `运行 \`${command}\``, { command }, extra);
const read = (base: number, id: string, sec: number, path: string, extra: Partial<JobStep> = {}) =>
  tool(base, id, sec, "read", `读取 ${path}`, { path }, extra);
const edit = (base: number, id: string, sec: number, path: string, oldText: string, newText: string, extra: Partial<JobStep> = {}) =>
  tool(base, id, sec, "edit", `修改 ${path}`, { path, edits: [{ oldText, newText }] }, extra);
const search = (base: number, id: string, sec: number, query: string, extra: Partial<JobStep> = {}) =>
  tool(base, id, sec, "web_search", `联网搜索：${query}`, { query }, extra);
const think = (base: number, id: string, sec: number, text: string): JobStep => ({ id, kind: "thinking", at: at(base, sec), text });
const say = (base: number, id: string, sec: number, text: string): JobStep => ({ id, kind: "text", at: at(base, sec), from: "assistant", text });
/** 在用户电脑上执行的步骤；那台电脑和 mock-computers 里的一致 */
const onStudio = { computer: { id: "studio", name: "studio" } };
const report = (base: number, id: string, sec: number): JobStep => tool(base, id, sec, "report", "提交结果", {}, { durationMs: 1000 });

function longOutput(lines: number): string {
  return Array.from({ length: lines }, (_, i) => {
    const n = String(i + 1).padStart(3, "0");
    return i % 37 === 36 ? `warn  row ${n}: 价格字段为空，按上期价格补上` : `ok    row ${n}  drink=${["拿铁", "美式", "抹茶", "燕麦奶", "冷萃"][i % 5]}  cost=${(12 + (i % 9) * 0.7).toFixed(2)}`;
  }).join("\n");
}

/** 演示用的任务和回复：写进 db 的 jobs / jobContext / turns / runSteps，并让助手显示在忙。 */
export function addRunScene(
  scene: RunSceneId,
  db: { assistants: AssistantSummary[]; items: Record<string, Item[]>; jobs: Record<string, Job>; jobContext: Record<string, { contextPercent?: number; compacting?: boolean }>; turns: Record<string, TurnTranscript>; runSteps: Record<string, JobStep[]> },
) {
  const now = NOW();
  const hob = db.assistants.find((a) => a.id === "hob");

  const job = (id: string, fields: Partial<Job> & Pick<Job, "title" | "instruction" | "status" | "startedAt">): Job => ({
    id,
    assistantId: "hob",
    createdAt: fields.startedAt,
    cwd: "/srv/field-notes",
    model: "faux/smart",
    activity: [],
    ...fields,
  } as Job);

  if (scene === "run-job-running" || scene === "run-job-brief-open") {
    const start = now - 9 * 60_000;
    const id = "t-run-brief";
    db.jobs[id] = job(id, { title: "给老城区咖啡馆核算季度菜单成本", instruction: BRIEF, status: "running", startedAt: at(start, 0), createdAt: at(start, 0), cwd: "/srv/cafe-margin" });
    db.jobContext[id] = { contextPercent: 62 };
    db.runSteps[id] = [
      think(start, "b1", 0, "先看菜单表和进货单的字段，确认单位是不是统一。两张表的列名对不上，先把表头读清楚。"),
      read(start, "b2", 2, "data/menu/q3-items.csv", { durationMs: 1000 }),
      read(start, "b3", 4, "data/purchases/2026-07.csv", { durationMs: 2000 }),
      say(start, "b4", 9, "单位有两处不一致：牛奶有的按升记，咖啡豆有的按公斤记，先统一成毫升和克。"),
      edit(start, "b5", 14, "scripts/unit-cost.mjs", "const UNIT = { l: 1000, kg: 1000 };", "const UNIT = { l: 1000, ml: 1, kg: 1000, g: 1 };", { durationMs: 3000 }),
      bash(start, "b6", 20, "node scripts/unit-cost.mjs --menu data/menu/q3-items.csv --purchases data/purchases/2026-07.csv", { durationMs: 6000, output: "已换算 34 款饮品的配方\n原料缺进价 2 项：椰奶、焦糖酱，已用六月的价格代替" }),
      search(start, "b7", 31, "2026 年 7 月 咖啡豆 进口 价格 波动", { durationMs: 5000 }),
      say(start, "b8", 42, "椰奶和焦糖酱缺七月的进价，先用六月的价格代替，报告里会写明。"),
      bash(start, "b9", 50, "node scripts/margin-by-drink.mjs --quarter q3", { durationMs: 9000, output: "拿铁      毛利 58%\n美式      毛利 71%\n抹茶拿铁  毛利 37%  ← 低于 40%\n燕麦拿铁  毛利 41%" }),
      think(start, "b10", 62, "抹茶拿铁毛利偏低，是抹茶粉的单价涨了还是配方里的量偏多？按小时再拆一次看看。"),
      read(start, "b11", 70, "data/sales/hourly-2026-q3.csv", { durationMs: 2000 }),
      bash(start, "b12", 80, "node scripts/margin-by-hour.mjs --drink 抹茶拿铁", { running: true, ...onStudio }),
    ];
    if (scene === "run-job-brief-open") db.jobs[id] = { ...db.jobs[id]!, instruction: BRIEF };
  }

  if (scene === "run-job-done") {
    const start = now - 40 * 60_000;
    const id = "t-run-done";
    db.jobs[id] = job(id, {
      title: "核对三所学校的报名名单并找出重复登记",
      instruction: "把三所学校的报名表合成一份名单，找出在两所以上学校重复登记的学生，写一份可以复核的报告。",
      status: "done",
      startedAt: at(start, 0),
      createdAt: at(start, 0),
      endedAt: at(start, 538),
      durationMs: 538_000,
      contextPercent: 41,
      cwd: "/srv/roster-desk",
      summary: "共合并 1 286 条报名记录，找出 41 组重复登记：\n\n1. 同一学生在两所学校都报了同一个班，其中 29 组是家长分别填的，保留最近一次的登记。\n2. 12 组是身份证号一致、姓名写法不同（如「李」「李子」），已合并并注明。\n3. 有 4 组无法判断，写在 `out/duplicates.csv` 的最后一列，等学校确认。\n\n运行 `node out/check-roster.mjs` 可以复现上面的数字。",
      files: ["/srv/roster-desk/out/roster-report.md", "/srv/roster-desk/out/duplicates.csv", "/srv/roster-desk/out/check-roster.mjs"],
    });
    const steps: JobStep[] = [
      think(start, "d1", 0, "三张表的字段名不统一，先看表头，再决定用哪个字段做主键。"),
      read(start, "d2", 3, "data/school-a/enrol.csv", { durationMs: 1000 }),
      read(start, "d3", 5, "data/school-b/enrol.xlsx.json", { durationMs: 1000 }),
      read(start, "d4", 7, "data/school-c/enrol.csv", { durationMs: 1000 }),
      bash(start, "d5", 12, "node scripts/normalize-names.mjs data/", { durationMs: 14000, output: "读入 3 份名单，共 1 412 行\n去掉表头和空行后 1 286 条\n身份证号格式不对的 3 条，已单独放进 out/bad-ids.csv" }),
      say(start, "d6", 30, "名字的写法有几种：全角、半角、带不带「老师」，先统一再比。"),
      edit(start, "d7", 36, "scripts/match.mjs", "const KEY = row.name;", "const KEY = row.idNo || normalizeName(row.name);", { durationMs: 2000 }),
      bash(start, "d8", 44, "node scripts/match.mjs --out out/duplicates.csv", { durationMs: 19000, output: longOutput(120), ...onStudio }),
      read(start, "d9", 70, "out/duplicates.csv", { durationMs: 1000 }),
      search(start, "d10", 80, "学校 报名 同一学生 重复 登记 处理方式", { durationMs: 4000 }),
      bash(start, "d11", 95, "npm test -- roster", { ...onStudio, durationMs: 41000, output: " ✓ roster/normalize.test.ts (9 tests) 212ms\n ✓ roster/match.test.ts (14 tests) 640ms\n\n Test Files  2 passed (2)\n      Tests  23 passed (23)" }),
      think(start, "d12", 140, "重复的 41 组里有 4 组判断不了，要写清楚不要猜。报告按学校和班级各给一个汇总。"),
      edit(start, "d13", 150, "out/roster-report.md", "（待填）", "41 组重复，29 组是家长分别填的。", { durationMs: 3000 }),
      edit(start, "d14", 160, "out/check-roster.mjs", "// TODO", "// 复现报告里的 41 组和 4 组待定", { durationMs: 2000 }),
      bash(start, "d15", 175, "node out/check-roster.mjs", { durationMs: 6000, output: "重复 41 组，待定 4 组，共 1 286 条\n结果与报告一致" }),
      bash(start, "d16", 190, "node scripts/check-links.mjs out/", { durationMs: 3000, output: "链接检查通过，3 个文件" }),
      report(start, "d17", 200),
    ];
    db.runSteps[id] = steps;
  }

  if (scene === "run-job-failed") {
    const start = now - 18 * 60_000;
    const id = "t-run-failed";
    db.jobs[id] = job(id, {
      title: "对齐两份供应商报价",
      instruction: "把甲乙两家供应商的报价单对齐到同一套规格，算出每项的差价，写进对比表。",
      status: "failed",
      statusReason: "报价单没有写币种，无法换算成人民币，已停止。请补充乙方报价的币种后再做。",
      startedAt: at(start, 0),
      createdAt: at(start, 0),
      endedAt: at(start, 255),
      durationMs: 255_000,
      contextPercent: 23,
      cwd: "/srv/procurement",
    });
    db.runSteps[id] = [
      read(start, "f1", 1, "data/quotes/supplier-a.xlsx.json", { durationMs: 1000 }),
      read(start, "f2", 3, "data/quotes/supplier-b.xlsx.json", { durationMs: 1000 }),
      bash(start, "f3", 8, "node scripts/align-specs.mjs data/quotes/", { durationMs: 7000, output: "甲方 58 项，乙方 61 项\n规格对上 49 项，剩下的写进 out/unmatched.csv" }),
      edit(start, "f4", 20, "scripts/align-specs.mjs", "const FX = 1;", "const FX = currency.rate;", { durationMs: 2000 }),
      bash(start, "f5", 40, "node scripts/price-diff.mjs --currency-from data/quotes/supplier-b.xlsx.json", {
        durationMs: 4000,
        isError: true,
        output: "Error: 乙方报价表缺少 currency 字段，无法换算\n    at priceDiff (scripts/price-diff.mjs:31:11)",
      }),
    ];
  }

  if (scene === "run-job-rounds") {
    const start = now - 60 * 60_000;
    const id = "t-run-rounds";
    const second = now - 20 * 60_000;
    db.jobs[id] = job(id, {
      title: "为徒步路线写导览卡片",
      instruction: "根据三条路线的轨迹数据，写每条路线一张导览卡片：里程、爬升、注意事项各一段。",
      status: "running",
      startedAt: at(second, 0),
      createdAt: at(start, 0),
      cwd: "/srv/trail-cards",
      rounds: [
        {
          status: "done",
          startedAt: at(start, 0),
          endedAt: at(start, 900),
          durationMs: 900_000,
          contextPercent: 34,
          summary: "三条路线的里程和爬升都算好了，卡片还没写。",
          files: ["/srv/trail-cards/out/stats.csv"],
          followUp: "在统计的基础上写三张卡片，注意事项要核对最近的封路公告。",
        },
      ] as Job["rounds"],
    });
    db.runSteps[id] = [
      read(start, "r1", 2, "data/tracks/ridge.gpx", { durationMs: 1000 }),
      bash(start, "r2", 60, "node scripts/stats.mjs data/tracks/ --out out/stats.csv", { durationMs: 12000, output: "ridge     12.4 km  爬升 820 m\nlakeside   7.9 km  爬升 210 m\npine-loop  5.1 km  爬升 340 m" }),
      think(second, "r3", 4, "第二轮：先核对封路公告，再写注意事项。卡片的语气要像导游，不要像说明书。"),
      search(second, "r4", 10, "ridge 步道 封路 公告 本月", { durationMs: 5000 }),
      read(second, "r5", 30, "out/stats.csv", { durationMs: 1000 }),
      bash(second, "r6", 50, "node scripts/render-cards.mjs --out out/cards/", { running: true }),
    ];
    db.jobContext[id] = { contextPercent: 48 };
  }

  if (scene === "run-job-compact") {
    const start = now - 27 * 60_000;
    const id = "t-run-compact";
    db.jobs[id] = job(id, {
      title: "整理读书会的全年书单和笔记",
      instruction: "把十二期读书会的笔记合并成一份全年书单，每本书一段摘要，标出被反复提到的主题。",
      status: "running",
      startedAt: at(start, 0),
      createdAt: at(start, 0),
      cwd: "/srv/reading-club",
    });
    db.jobContext[id] = { contextPercent: 86, compacting: true };
    db.runSteps[id] = Array.from({ length: 14 }, (_, i) =>
      i % 3 === 0
        ? read(start, `c${i}`, 20 + i * 90, `notes/2026-${String((i % 12) + 1).padStart(2, "0")}.md`, { durationMs: 1000 + (i % 4) * 500 })
        : bash(start, `c${i}`, 25 + i * 90, `node scripts/topics.mjs notes/${i}.md`, { durationMs: 4000 + (i % 5) * 2000, output: "主题：家庭、城市、记忆\n重复次数：3" }),
    );
    db.runSteps[id]!.push(think(start, "c-last", 20 + 14 * 90, "笔记越来越长，先把前几期的主题合并成一张表，再接着看后面的。"));
  }

  if (scene === "run-job-150") {
    const start = now - 45 * 60_000;
    const id = "t-run-150";
    db.jobs[id] = job(id, {
      title: "把仓库里所有的旧配置迁到新格式",
      instruction: "仓库里的旧配置有一百多个文件，迁到新格式，逐个检查能不能读，不能读的记下来。",
      status: "running",
      startedAt: at(start, 0),
      createdAt: at(start, 0),
      cwd: "/srv/warehouse-config",
    });
    db.jobContext[id] = { contextPercent: 62 };
    const kinds = ["read", "read", "bash", "edit", "read", "search", "bash"];
    const steps: JobStep[] = [];
    for (let i = 0; i < 150; i += 1) {
      const kind = kinds[(i * i + 3 * i + 1) % kinds.length]!;
      const sec = 4 + i * 16;
      const dur = kind === "bash" ? [8, 40, 95, 15, 260, 22, 6][(i * 3) % 7]! * 1000 : kind === "search" ? 6000 : [1, 2, 4][i % 3]! * 1000;
      if (i === 90) steps.push(think(start, `w-think-${i}`, sec - 2, "配置里有几种旧写法，先把它们分类，免得改漏。"));
      if (kind === "bash") steps.push(bash(start, `w${i}`, sec, `node scripts/check-config.mjs configs/part-${i}.yaml`, { durationMs: dur, output: i % 11 === 0 ? "格式不对：缺少 version 字段" : "ok" }));
      else if (kind === "edit") steps.push(edit(start, `w${i}`, sec, `configs/part-${i}.yaml`, "old: true", "new: true", { durationMs: dur }));
      else if (kind === "search") steps.push(search(start, `w${i}`, sec, `新配置格式 字段 ${i}`, { durationMs: dur }));
      else steps.push(read(start, `w${i}`, sec, `configs/part-${i}.yaml`, { durationMs: dur }));
    }
    steps[steps.length - 1] = bash(start, "w149", 4 + 149 * 16, "node scripts/check-config.mjs configs/part-149.yaml", { running: true });
    db.runSteps[id] = steps;
  }

  if (scene === "run-turn-running") {
    const start = now - 140_000;
    if (hob) {
      hob.busy = true;
      hob.activity = { state: "tool", label: "运行 `node scripts/hourly-orders.mjs --date 2026-10-14`", startedAt: at(start, 0), step: 5, lastStepAt: at(start, 110) };
    }
    db.turns["hob::current"] = {
      assistantId: "hob",
      running: true,
      startedAt: at(start, 0),
      toolCount: 4,
      lastStepAt: at(start, 110),
      cwd: "/srv/shop-stats",
      model: "faux/smart",
      contextPercent: 48,
      steps: [
        think(start, "t1", 0, "用户想知道 14 号为什么掉得这么多，先确认是数据问题还是业务问题。"),
        read(start, "t2", 4, "data/daily/2026-10.csv", { durationMs: 2000 }),
        bash(start, "t3", 12, "node scripts/daily-orders.mjs --month 2026-10 --around 14", { durationMs: 23000, output: "10-12  1 042\n10-13  1 018\n10-14    612\n10-15    996" }),
        think(start, "t4", 40, "14 号下午的订单明显少，和支付渠道的维护窗口可能重合，再按小时核对一次。"),
        search(start, "t5", 48, "支付渠道 10 月 14 日 维护公告", { durationMs: 6000 }),
        bash(start, "t6", 110, "node scripts/hourly-orders.mjs --date 2026-10-14", { running: true }),
      ],
    };
  }

  if (scene === "run-turn-thinking-dark" || scene === "run-turn-tool-dark") {
    const start = now - 84_000;
    const thinking = scene === "run-turn-thinking-dark";
    if (hob) {
      hob.busy = true;
      hob.activity = { state: thinking ? "thinking" : "tool", label: thinking ? "正在思考…" : "运行 `node scripts/hourly-orders.mjs --date 2026-10-14`", startedAt: at(start, 0), step: 6, lastStepAt: at(start, 54) };
    }
    db.turns["hob::current"] = {
      assistantId: "hob",
      running: true,
      startedAt: at(start, 0),
      toolCount: 4,
      lastStepAt: at(start, 54),
      cwd: "/srv/shop-stats",
      model: "faux/smart",
      contextPercent: 48,
      steps: [
        think(start, "lb1", 0, "先确认订单下降是数据问题还是业务问题，再按小时核对异常日期。"),
        read(start, "lb2", 4, "data/daily/2026-10.csv", { durationMs: 2_000 }),
        bash(start, "lb3", 12, "node scripts/daily-orders.mjs --month 2026-10 --around 14", { durationMs: 23_000, output: "10-12  1 042\\n10-13  1 018\\n10-14    612\\n10-15    996" }),
        think(start, "lb4", 40, "14 号下午的订单明显少，先查支付渠道的维护记录。"),
        search(start, "lb5", 48, "支付渠道 10 月 14 日 维护公告", { durationMs: 6_000 }),
        ...(thinking
          ? [think(start, "lb6", 54, "公告和订单时间已经对上了，再确认小时数据里是否只少了这一段。")]
          : [bash(start, "lb6", 54, "node scripts/hourly-orders.mjs --date 2026-10-14", { running: true })]),
      ],
    };
  }
  if (scene === "run-turn-done") {
    const start = now - 8 * 60_000;
    db.turns["hob::i-run-done"] = {
      assistantId: "hob",
      itemId: "i-run-done",
      running: false,
      startedAt: at(start, 0),
      endedAt: at(start, 214),
      durationMs: 214_000,
      toolCount: 5,
      lastStepAt: at(start, 214),
      cwd: "/srv/shop-stats",
      model: "faux/smart",
      contextPercent: 31,
      steps: [
        think(start, "u1", 0, "先把两周的日均订单拉出来，再看哪一天开始偏离。"),
        read(start, "u2", 3, "data/daily/2026-10.csv", { durationMs: 1000 }),
        bash(start, "u3", 9, "node scripts/weekly-compare.mjs --end 2026-10-14", { durationMs: 11000, output: "本周日均 1 012，上周日均 1 034\n14 日单日比前后一周均值低 38%" }),
        think(start, "u4", 24, "偏离只出现在 14 号一天，不像是趋势问题，去看支付渠道的记录。"),
        read(start, "u5", 40, "data/payments/channel-status-1014.json", { durationMs: 2000 }),
        say(start, "u6", 60, "14 号 10:00–16:00 支付渠道在维护，下单失败集中在这个时段。"),
        bash(start, "u7", 120, "node scripts/hourly-orders.mjs --date 2026-10-14", { durationMs: 31000, output: "10:00  41\n11:00  38\n12:00  12\n15:00  9" }),
      ],
    };
  }

  // 真实会话里每一步的时间多花在模型想上：上一步做完到这一步开始的空档记成模型想这一步的时间
  for (const steps of [...Object.values(db.runSteps), ...Object.values(db.turns).map((turn) => turn.steps)]) withModelTime(steps);
}

function withModelTime(steps: JobStep[]) {
  let prevEnd = steps[0] ? Date.parse(steps[0].at) : 0;
  for (const step of steps) {
    if (step.kind !== "tool") continue;
    const start = Date.parse(step.at);
    if (!step.running && step.modelMs === undefined) step.modelMs = Math.max(0, start - prevEnd);
    prevEnd = start + (step.durationMs ?? 0);
  }
}
