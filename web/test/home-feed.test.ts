import { describe, expect, it } from "vitest";
import type { AppSummary, Approval, AssistantSummary, AssistantTopicSummary, GroupSummary, Job, Routine } from "../../shared/types.ts";
import type { FeedPost } from "../src/api.ts";
import { addModule, DEFAULT_HOME_LAYOUT, hasHomeHistory, hiddenModules, homeFeed, homeFeedPreview, homeLayout, homeResume, homeStarters, homeSuggestions, idleSlotPosition, isHomeFeedEnabled, moveModule, nextToday, placeText, removeModule } from "../src/home.ts";

// 用本地时间造时间点：首页按当地时区算「今天」，测试也一样
const NOW = new Date(2026, 10, 2, 12, 0, 0);
const NOW_MS = NOW.getTime();
const clock = (hour: number, minute = 0) => new Date(2026, 10, 2, hour, minute, 0).getTime();
const iso = (hoursAgo: number) => new Date(NOW_MS - hoursAgo * 3600_000).toISOString();

function approval(id: string, extra: Partial<Approval> = {}): Approval {
  return { id, assistantId: "hob", title: id, options: [{ key: "A", label: "好" }], status: "pending", source: "router", createdAt: iso(1), ...extra };
}

function job(id: string, status: Job["status"], extra: Partial<Job> = {}): Job {
  return { id, assistantId: "hob", title: id, instruction: "", status, createdAt: iso(3), stats: { reads: 0, commands: 0, edits: 0 }, activity: [], ...extra };
}

function routine(id: string, schedule: string, extra: Partial<Routine> = {}): Routine {
  return { id, assistantId: "hob", name: id, instruction: "", schedules: [schedule], active: true, createdAt: iso(240), runs: [], ...extra };
}

function app(id: string, status: AppSummary["status"] = "running"): AppSummary {
  return { id, name: id, summary: "", assistantId: "hob", status, since: iso(2), autostart: true };
}

function feed(input: { approvals?: Approval[]; jobs?: Job[]; routines?: Routine[]; apps?: AppSummary[] }) {
  const index = <T extends { id: string }>(list: T[]) => Object.fromEntries(list.map((item) => [item.id, item]));
  return homeFeed({
    assistants: [],
    groups: [],
    jobs: index(input.jobs ?? []),
    approvals: index(input.approvals ?? []),
    routines: input.routines ?? [],
    query: "",
    apps: input.apps ?? [],
  }, NOW_MS);
}

describe("今天下一次什么时候跑", () => {
  it("每天的钟点还没到算今天，过了就不算", () => {
    expect(nextToday("0 20 * * *", NOW)).toBe(clock(20));
    expect(nextToday("0 9 * * *", NOW)).toBeNull();
  });

  it("每周、每月只在今天该跑的时候算", () => {
    const weekly = `0 13 * * ${NOW.getDay()}`;
    expect(nextToday(weekly, NOW)).toBe(clock(13));
    expect(nextToday(`0 13 * * ${(NOW.getDay() + 1) % 7}`, NOW)).toBeNull();
    const monthly = `0 13 ${NOW.getDate()} * *`;
    expect(nextToday(monthly, NOW)).toBe(clock(13));
    expect(nextToday(`0 13 ${NOW.getDate() + 1 > 28 ? 1 : NOW.getDate() + 1} * *`, NOW)).toBeNull();
  });

  it("具体时间点和每 N 分钟也能算出来", () => {
    expect(nextToday("2026-11-02T20:50", NOW)).toBe(clock(20, 50));
    expect(nextToday("2026-11-02T09:00", NOW)).toBeNull();
    expect(nextToday("2026-11-03T09:00", NOW)).toBeNull();
    expect(nextToday("*/10 * * * *", new Date(2026, 10, 2, 12, 3))).toBe(clock(12, 10));
  });

  it("算不出钟点的 cron 不猜", () => {
    expect(nextToday("0 9 * * 1,3", NOW)).toBeNull();
    expect(nextToday("0 9 1,15 * *", NOW)).toBeNull();
  });
});

describe("首页四块的取数", () => {
  it("等你处理只要还没答的、不是任务提问的，新的在前", () => {
    const result = feed({
      approvals: [
        approval("old", { createdAt: iso(4) }),
        approval("new", { createdAt: iso(1) }),
        approval("done", { status: "answered" }),
        approval("from-job", { source: "job", jobId: "t-1" }),
      ],
    });
    expect(result.asks.map((item) => item.id)).toEqual(["new", "old"]);
  });

  it("正在做只要在跑的（进行中、排队、等助手回复），结束的不算", () => {
    const result = feed({
      jobs: [
        job("running", "running", { startedAt: iso(1) }),
        job("queued", "queued", { createdAt: iso(2) }),
        job("waiting", "waiting", { startedAt: iso(0.5) }),
        job("done", "done", { endedAt: iso(0.2) }),
        job("stuck", "stuck", { endedAt: iso(0.2) }),
      ],
    });
    expect(result.live.map((item) => item.id)).toEqual(["waiting", "running", "queued"]);
  });

  it("今天只列今天做完的，按结束时间倒序，全部交给模块（大数字要的是总数）", () => {
    const done = Array.from({ length: 7 }, (_, i) => job(`t-${i}`, "done", { endedAt: iso(i + 1) }));
    const result = feed({ jobs: [...done, job("yesterday", "done", { endedAt: new Date(NOW_MS - 26 * 3600_000).toISOString() }), job("live", "running", { startedAt: iso(1) })] });
    expect(result.done.map((item) => item.id)).toEqual(done.map((item) => item.id));
  });

  it("今天还会跑的定时：只算启用的、今天还到得了点的，按钟点排", () => {
    const result = feed({
      routines: [
        routine("late", "0 20 * * *"),
        routine("soon", `0 13 * * ${NOW.getDay()}`),
        routine("past", "0 9 * * *"),
        routine("paused", "0 16 * * *", { active: false }),
        routine("weird", "0 9 * * 1,3"),
      ],
    });
    expect(result.routines.map((item) => [item.routine.id, new Date(item.at).getHours()])).toEqual([["soon", 13], ["late", 20]]);
  });

  it("应用只要在跑的，停下的和出错的都不上首页", () => {
    const result = feed({ apps: [app("work"), app("off", "stopped"), app("broken", "failed")] });
    expect(result.apps.map((item) => item.id)).toEqual(["work"]);
    expect(result.asks).toEqual([]);
    expect(result.live).toEqual([]);
    expect(result.done).toEqual([]);
    expect(result.routines).toEqual([]);
    expect(result.empty).toBe(false);
  });

  it("只有一块有内容时就只出那一块", () => {
    const onlyAsk = feed({ approvals: [approval("a")] });
    expect([onlyAsk.asks.length, onlyAsk.live.length, onlyAsk.done.length, onlyAsk.routines.length, onlyAsk.apps.length]).toEqual([1, 0, 0, 0, 0]);
    const onlyLive = feed({ jobs: [job("live", "running", { startedAt: iso(1) })] });
    expect([onlyLive.asks.length, onlyLive.live.length, onlyLive.done.length, onlyLive.routines.length, onlyLive.apps.length]).toEqual([0, 1, 0, 0, 0]);
    const onlyDone = feed({ jobs: [job("done", "done", { endedAt: iso(1) })] });
    expect([onlyDone.asks.length, onlyDone.live.length, onlyDone.done.length, onlyDone.routines.length, onlyDone.apps.length]).toEqual([0, 0, 1, 0, 0]);
    const onlyRoutine = feed({ routines: [routine("r", "0 20 * * *")] });
    expect([onlyRoutine.asks.length, onlyRoutine.live.length, onlyRoutine.done.length, onlyRoutine.routines.length, onlyRoutine.apps.length]).toEqual([0, 0, 0, 1, 0]);
  });

  it("四块都没内容才算空", () => {
    expect(feed({}).empty).toBe(true);
    expect(feed({ apps: [app("work")] }).empty).toBe(false);
    expect(feed({ jobs: [job("done", "done", { endedAt: iso(1) })] }).empty).toBe(false);
    expect(feed({ routines: [routine("r", "0 20 * * *")] }).empty).toBe(false);
    expect(feed({ approvals: [approval("a")] }).empty).toBe(false);
    expect(feed({ jobs: [job("live", "running", { startedAt: iso(1) })] }).empty).toBe(false);
  });
});

describe("首页上写给用户的那几句", () => {
  it("推荐：首页推荐在前，再补各助手最近一轮的推荐提问（一个助手一句、最近说过话的在前）；不再按职责拼「帮我看看」", () => {
    const say = (at: string) => ({ text: "", at });
    const list = [
      { id: "hob", name: "Hob", duty: "主助手", primary: true, hidden: false, last: say(iso(5)) },
      { id: "page", name: "写作", duty: "周报和文章", primary: false, hidden: false, last: say(iso(3)), suggestions: ["提纲先给我看", "再短一点"] },
      { id: "coin", name: "记账", duty: "账单和预算", primary: false, hidden: true, last: say(iso(1)), suggestions: ["哪类开销涨了？"] },
      { id: "server", name: "服务器", duty: "线上和机器", primary: false, hidden: false, last: say(iso(2)) },
      { id: "book", name: "读书", duty: "读书笔记", primary: false, hidden: true },
    ] as AssistantSummary[];
    expect(homeSuggestions(list, ["通用的"], [
      { assistantId: "server", text: "备份校验的结果发我" },
      { assistantId: "page", text: "初稿里引用的数据核对一遍" },
    ])).toEqual([
      { assistantId: "server", text: "备份校验的结果发我" },
      { assistantId: "page", text: "初稿里引用的数据核对一遍" },
      { assistantId: "coin", text: "哪类开销涨了？" },
      { assistantId: "page", text: "提纲先给我看" },
    ]);
    // 没有首页推荐时只剩各助手最近一轮的推荐提问，不按职责拼一句
    expect(homeSuggestions(list, ["通用的"])).toEqual([
      { assistantId: "coin", text: "哪类开销涨了？" },
      { assistantId: "page", text: "提纲先给我看" },
    ]);
    // 凑不满四颗就少放，不凑数
    expect(homeSuggestions([list[0]!, list[3]!], ["甲", "乙", "丙", "丁", "戊"])).toEqual([]);
    expect(homeSuggestions([], ["甲"])).toEqual([]);
  });

  it("只有完全新的用户（哪个助手都没说过话）才用主助手的通用例子，最多四颗", () => {
    const fresh = [
      { id: "hob", name: "Hob", duty: "主助手", primary: true, hidden: false },
      { id: "page", name: "写作", duty: "周报和文章", primary: false, hidden: false },
    ] as AssistantSummary[];
    expect(homeSuggestions(fresh, ["甲", "乙", "丙", "丁", "戊"])).toEqual([
      { assistantId: "hob", text: "甲" },
      { assistantId: "hob", text: "乙" },
      { assistantId: "hob", text: "丙" },
      { assistantId: "hob", text: "丁" },
    ]);
    // 首页推荐来了就不再用通用例子
    expect(homeSuggestions(fresh, ["甲"], [{ assistantId: "page", text: "提纲先给我看" }])).toEqual([{ assistantId: "page", text: "提纲先给我看" }]);
  });

  it("同样的句子只说一次：首页推荐和推荐提问撞了，留前一颗", () => {
    const list = [{ id: "page", name: "写作", duty: "周报和文章", primary: false, hidden: false, last: { text: "", at: iso(1) }, suggestions: ["提纲先给我看"] }] as AssistantSummary[];
    expect(homeSuggestions(list, [], [{ assistantId: "page", text: "提纲先给我看" }])).toEqual([{ assistantId: "page", text: "提纲先给我看" }]);
  });

  it("群里派的任务写群名，群话题写群名加话题名", () => {
    const groups: GroupSummary[] = [
      { id: "g", name: "运维", purpose: "", ownerId: "hob", members: ["hob"], createdAt: iso(1), unread: 0, busy: [] },
      { id: "t", name: "备份", purpose: "", ownerId: "hob", members: ["hob"], parentId: "g", createdAt: iso(1), unread: 0, busy: [] },
    ];
    expect(placeText(groups, "g")).toBe("运维");
    expect(placeText(groups, "t")).toBe("运维 · 备份");
    expect(placeText(groups, "gone")).toBe("");
  });
});

describe("首页模块的排布", () => {
  it("存下来的排布坏了就用默认的；认不出的模块丢掉，重复的只留第一次", () => {
    expect(homeLayout(undefined)).toBe(DEFAULT_HOME_LAYOUT);
    expect(homeLayout({ main: "asks" })).toBe(DEFAULT_HOME_LAYOUT);
    expect(homeLayout({ main: ["today", "nope", "asks"], side: ["asks", "feed", 3] })).toEqual({ main: ["today", "asks"], side: [] });
  });

  it("旧排布里还带着已经搬走的「推荐」「动态」，读的时候直接忽略，不报错", () => {
    expect(DEFAULT_HOME_LAYOUT).toEqual({ main: ["asks", "live"], side: ["today", "apps"] });
    expect(homeLayout({ main: ["asks", "suggest", "live"], side: ["today", "feed", "suggest", "apps"] })).toEqual({ main: ["asks", "live"], side: ["today", "apps"] });
  });

  it("挪到别的模块前面、挪到一栏最后，两栏之间也能挪；位置没变就原样返回", () => {
    const layout = { main: ["asks", "live"], side: ["today", "apps"] } as const;
    const start = { main: [...layout.main], side: [...layout.side] };
    expect(moveModule(start, "live", "main", "asks")).toEqual({ main: ["live", "asks"], side: ["today", "apps"] });
    expect(moveModule(start, "asks", "main", null)).toEqual({ main: ["live", "asks"], side: ["today", "apps"] });
    expect(moveModule(start, "today", "main", "live")).toEqual({ main: ["asks", "today", "live"], side: ["apps"] });
    expect(moveModule(start, "live", "side", null)).toEqual({ main: ["asks"], side: ["today", "apps", "live"] });
    expect(moveModule(start, "live", "main", "live")).toBe(start);
    expect(moveModule(start, "asks", "main", "asks")).toBe(start);
  });

  it("收起的模块列在添加里，加回来放到它默认那一栏的最后", () => {
    const fewer = removeModule(removeModule(DEFAULT_HOME_LAYOUT, "apps"), "live");
    expect(fewer).toEqual({ main: ["asks"], side: ["today"] });
    expect(hiddenModules(fewer)).toEqual(["live", "apps"]);
    expect(addModule(fewer, "live")).toEqual({ main: ["asks", "live"], side: ["today"] });
    expect(addModule(fewer, "apps")).toEqual({ main: ["asks"], side: ["today", "apps"] });
    expect(hiddenModules(DEFAULT_HOME_LAYOUT)).toEqual([]);
  });
});

describe("闲时首页「继续上次」与首次上手", () => {
  const mkAssistant = (id: string, extra: Partial<AssistantSummary> = {}): AssistantSummary => ({
    id,
    name: id,
    duty: "",
    sprite: "hob",
    primary: id === "hob",
    pinned: false,
    hidden: false,
    notify: true,
    createdAt: iso(240),
    unread: 0,
    busy: false,
    ...extra,
  });

  const mkGroup = (id: string, extra: Partial<GroupSummary> = {}): GroupSummary => ({
    id,
    name: id,
    purpose: "",
    ownerId: "hob",
    members: ["hob"],
    createdAt: iso(240),
    unread: 0,
    busy: [],
    ...extra,
  });

  const mkTopic = (id: string, assistantId: string, extra: Partial<AssistantTopicSummary> = {}): AssistantTopicSummary => ({
    id,
    assistantId,
    name: id,
    createdAt: iso(120),
    unread: 0,
    busy: false,
    ...extra,
  });

  it("闲时槽位尊重用户排布与隐藏：落在首个保留的 asks/live，两者都隐藏则返回 null", () => {
    expect(idleSlotPosition(DEFAULT_HOME_LAYOUT)).toEqual({ column: "main", anchor: "asks" });
    expect(idleSlotPosition({ main: ["live"], side: ["today", "apps"] })).toEqual({ column: "main", anchor: "live" });
    expect(idleSlotPosition({ main: ["today"], side: ["apps", "live"] })).toEqual({ column: "side", anchor: "live" });
    expect(idleSlotPosition({ main: [], side: ["today", "apps"] })).toBeNull();
  });

  it("优先展示近期已完成的可见任务，过滤隐藏助手/已删除/已关闭话题，并排除今天已展示和重复项", () => {
    const assistants = [
      mkAssistant("hob", { name: "Hob", last: { text: "不应该出现在首页", at: iso(22) } }),
      mkAssistant("page", { name: "写作", last: { text: "私密内容", at: iso(20) } }),
      mkAssistant("server", { name: "服务器", last: { text: "检查过日志", at: iso(25) } }),
      mkAssistant("book", { name: "读书", hidden: true, last: { text: "隐藏助手对话", at: iso(1) } }),
    ];
    const groups = [
      mkGroup("g-ops", { name: "运维", last: { text: "群内消息", speaker: "server", at: iso(26) } }),
      mkGroup("t-open", { name: "周末扩容", parentId: "g-ops", last: { text: "话题消息", speaker: "server", at: iso(19) } }),
      mkGroup("t-closed", { name: "旧方案", parentId: "g-ops", closedAt: iso(5), last: { text: "已关闭", speaker: "server", at: iso(2) } }),
    ];
    const jobs: Record<string, Job> = {
      "j-today": job("j-today", "done", { assistantId: "hob", title: "今天简报", routineId: "r-brief", endedAt: iso(1) }),
      "j-yest-same-routine": job("j-yest-same-routine", "done", { assistantId: "hob", title: "昨天简报", routineId: "r-brief", endedAt: iso(25) }),
      "j-report-new": job("j-report-new", "done", { assistantId: "page", title: "季度复盘", endedAt: iso(18) }),
      "j-report-dup": job("j-report-dup", "done", { assistantId: "page", title: "季度复盘", endedAt: iso(30) }),
      "j-hidden": job("j-hidden", "done", { assistantId: "book", title: "隐藏任务", endedAt: iso(2) }),
      "j-deleted-assistant": job("j-deleted-assistant", "done", { assistantId: "gone", title: "已删助手任务", endedAt: iso(2) }),
      "j-closed-group": job("j-closed-group", "done", { assistantId: "server", groupId: "t-closed", title: "已关闭话题任务", endedAt: iso(2) }),
      "j-open-group": job("j-open-group", "done", { assistantId: "server", groupId: "g-ops", title: "核对备份日志", endedAt: iso(21) }),
    };

    const items = homeResume(
      { assistants, groups, jobs, approvals: {}, routines: [], apps: [], query: "" },
      new Set(["j-today"]),
    );

    // 2 条可见且不重复的已完成任务 + 优先具体话题 t-open + 1 条未重复的助手对话 hob（跳过 page、跳过同群综合 g-ops）
    expect(items.map((item) => item.id)).toEqual([
      "job:j-report-new",
      "job:j-open-group",
      "group:t-open",
      "assistant:hob",
    ]);
    expect(items[0]?.kind === "job" ? items[0].where : "").toBe("");
    expect(items[1]?.kind === "job" ? items[1].where : "").toBe("运维");
    // 若用户收起了「今天」模块，不传 excludeJobIds 时今天的任务也能展示
    const withToday = homeResume({ assistants, groups, jobs, approvals: {}, routines: [], apps: [], query: "" });
    expect(withToday[0]?.id).toBe("job:j-today");
  });

  it("没有已完成任务时用有意义的近期话题/对话补位，优先具体话题、不重复同多话题助手主对话且最多 3 条", () => {
    const assistants = [
      mkAssistant("dev", { name: "开发", topics: true, last: { text: "主对话", at: iso(1) } }),
      mkAssistant("page", { name: "写作", last: { text: "单聊", at: iso(2) } }),
      mkAssistant("coin", { name: "记账", last: { text: "单聊", at: iso(3) } }),
      mkAssistant("nas", { name: "相册", last: { text: "单聊", at: iso(4) } }),
      mkAssistant("hidden", { name: "隐藏", hidden: true, topics: true, last: { text: "隐藏", at: iso(0.5) } }),
    ];
    const assistantTopics = [
      mkTopic("at-open", "dev", { name: "首页优化", last: { text: "话题里", at: iso(5) } }),
      mkTopic("at-closed", "dev", { name: "已关话题", closedAt: iso(3), last: { text: "已关", at: iso(0.2) } }),
      mkTopic("at-hidden", "hidden", { name: "隐藏助手话题", last: { text: "隐藏", at: iso(0.1) } }),
    ];
    const items = homeResume({
      assistants,
      assistantTopics,
      groups: [],
      jobs: {},
      approvals: {},
      routines: [],
      apps: [],
      query: "",
    });
    // 具体话题优先；dev 已有话题进榜则不再重复放 dev 主对话；总条数最多 3 条
    expect(items.map((item) => item.id)).toEqual([
      "topic:dev:at-open",
      "assistant:page",
      "assistant:coin",
    ]);
  });

  it("完全无可见历史时继续上次为空，hasHomeHistory 为 false，且提供 4 条可用上手建议", () => {
    const brandNew = {
      assistants: [
        mkAssistant("hob"),
        mkAssistant("book", { hidden: true, last: { text: "隐藏记录", at: iso(1) } }),
      ],
      assistantTopics: [],
      groups: [
        mkGroup("t-closed", { closedAt: iso(2), last: { text: "旧群", speaker: "hob", at: iso(2) } }),
        // 首次启动自带群只有系统建群提示（无 speaker），不算用户对话历史
        mkGroup("g-seeded", { name: "敏捷团队", last: { text: "已创建群「敏捷团队」", at: iso(1) } }),
      ],
      jobs: {
        "j-hidden": job("j-hidden", "done", { assistantId: "book", title: "隐藏完成", endedAt: iso(2) }),
      },
      approvals: {},
      routines: [],
      apps: [],
      query: "",
    };
    expect(homeResume(brandNew)).toEqual([]);
    expect(hasHomeHistory(brandNew)).toBe(false);
    for (const host of [true, false]) {
      const starters = homeStarters(host);
      expect(starters).toHaveLength(4);
      expect(new Set(starters.map((s) => s.id)).size).toBe(4);
      expect(starters.every((s) => s.title.trim() && s.prompt.trim())).toBe(true);
      // 服务器上的普通用户管不着那台机器，不让他去看磁盘和内存
      expect(starters.some((s) => s.id === "check-machine")).toBe(host);
    }
  });
});

describe("闲时首页动态预览选条", () => {
  const mkAssistant = (id: string, extra: Partial<AssistantSummary> = {}): AssistantSummary => ({
    id,
    name: id,
    duty: "",
    sprite: "hob",
    primary: id === "hob",
    pinned: false,
    hidden: false,
    notify: true,
    createdAt: iso(240),
    unread: 0,
    busy: false,
    ...extra,
  });

  const mkPost = (id: string, assistantId: string, hoursAgo: number, extra: Partial<FeedPost> = {}): FeedPost => ({
    id,
    assistantId,
    at: iso(hoursAgo),
    text: `动态正文 ${id}`,
    ...extra,
  });

  it("优先未读再按最新排序，排除不感兴趣、隐藏助手、已删助手和重复内容", () => {
    const assistants = [
      mkAssistant("hob", { name: "Hob" }),
      mkAssistant("bird", { name: "行业动态" }),
      mkAssistant("server", { name: "服务器" }),
      mkAssistant("book", { name: "读书", hidden: true }),
    ];
    const posts: FeedPost[] = [
      mkPost("f-hidden", "book", 0.2, { unread: true }),
      mkPost("f-deleted", "ghost", 0.3, { unread: true }),
      mkPost("f-less", "bird", 0.4, { unread: true, reaction: "less" }),
      mkPost("f-empty", "hob", 0.5, { unread: true, text: "   " }),
      mkPost("f-unread", "hob", 2, { unread: true, text: "剁椒鱼头做法" }),
      mkPost("f-unread-dup-text", "bird", 1.5, { unread: true, text: " 剁椒鱼头做法 " }),
      mkPost("f-read-1", "bird", 1, { link: { site: "论文", title: "分块方式", url: "https://example.test/paper?a=1#top" } }),
      mkPost("f-read-dup-url", "server", 0.8, { link: { site: "论文", title: "分块方式", url: "https://example.test/paper?a=1#bottom" } }),
      mkPost("f-read-2", "server", 3, { text: "调度器升级 3.0" }),
    ];
    // f-unread-dup-text 与 f-unread 同文且更新 -> 去重保留先排到的（f-unread-dup-text 更晚更先排到）；
    // 换一组明确测试同未读档保留最新并去重
    const picked = homeFeedPreview({ feed: posts, assistants });
    expect(picked.map((item) => item.post.id)).toEqual(["f-unread-dup-text", "f-read-dup-url"]);
  });

  it("未读项绝不被已读项挤掉；同一未读档内尽量优先不同助手", () => {
    const assistants = [
      mkAssistant("hob", { name: "Hob" }),
      mkAssistant("bird", { name: "行业动态" }),
    ];
    // 两条未读都来自 Hob，另有一条更近的已读来自 bird -> 两条未读都应入选
    const twoUnread = homeFeedPreview({
      assistants,
      feed: [
        mkPost("u1", "hob", 1, { unread: true }),
        mkPost("u2", "hob", 2, { unread: true }),
        mkPost("r1", "bird", 0.5),
      ],
    });
    expect(twoUnread.map((item) => item.post.id)).toEqual(["u1", "u2"]);

    // 全是已读时：hob 连发两条最新的，bird 发了一条略早的 -> 第二条优先选不同助手 bird
    const diverseRead = homeFeedPreview({
      assistants,
      feed: [
        mkPost("h1", "hob", 1),
        mkPost("h2", "hob", 2),
        mkPost("b1", "bird", 3),
      ],
    });
    expect(diverseRead.map((item) => item.post.id)).toEqual(["h1", "b1"]);
  });

  it("动态功能关闭时返回空数组，且 isHomeFeedEnabled 正确识别默认开启与显式关闭", () => {
    expect(isHomeFeedEnabled(undefined)).toBe(true);
    expect(isHomeFeedEnabled({})).toBe(true);
    expect(isHomeFeedEnabled({ feed: { enabled: true, dailyLimit: 5, searchBudget: 30 } })).toBe(true);
    expect(isHomeFeedEnabled({ feed: { enabled: false, dailyLimit: 5, searchBudget: 30 } })).toBe(false);

    const assistants = [mkAssistant("hob", { name: "Hob" })];
    expect(
      homeFeedPreview({
        assistants,
        feed: [mkPost("u1", "hob", 1, { unread: true })],
        feedEnabled: false,
      }),
    ).toEqual([]);
  });
});
