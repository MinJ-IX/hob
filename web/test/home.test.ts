import { describe, expect, it } from "vitest";
import type { Approval, AssistantSummary, AssistantTopicSummary, Delegation, GroupSummary, Job, Routine } from "../../shared/types.ts";
import { assistantEndedMark, byEnded, byStarted, conversations, homeGroups, pinList, RECENT } from "../src/home.ts";

const NOW = Date.UTC(2026, 10, 2, 12, 0, 0);
/** n 分钟前（ISO，和接口给的一致用 Z）。 */
const minsAgo = (n: number) => new Date(NOW - n * 60000).toISOString();

function asst(id: string, extra: Partial<AssistantSummary> = {}): AssistantSummary {
  return {
    id,
    name: id,
    duty: "",
    sprite: "hob",
    primary: false,
    pinned: false,
    hidden: false,
    notify: false,
    createdAt: minsAgo(60 * 24 * 30),
    unread: 0,
    busy: false,
    ...extra,
  };
}

function job(id: string, status: Job["status"], extra: Partial<Job> = {}): Job {
  return {
    id,
    assistantId: "hob",
    title: id,
    instruction: "",
    status,
    createdAt: minsAgo(60),
    stats: { reads: 0, commands: 0, edits: 0 },
    activity: [],
    ...extra,
  };
}

function approval(id: string, status: Approval["status"], extra: Partial<Approval> = {}): Approval {
  return {
    id,
    assistantId: "hob",
    title: id,
    options: [{ key: "A", label: "好" }],
    status,
    source: "router",
    createdAt: minsAgo(30),
    ...extra,
  };
}

function routine(id: string, active: boolean, schedule = "0 9 * * *"): Routine {
  return {
    id,
    assistantId: "hob",
    name: id,
    instruction: "",
    schedules: [schedule],
    active,
    createdAt: minsAgo(60 * 24 * 10),
    runs: [],
  };
}

function index<T extends { id: string }>(list: T[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const x of list) out[x.id] = x;
  return out;
}

function assistantTopic(id: string, assistantId: string, extra: Partial<AssistantTopicSummary> = {}): AssistantTopicSummary {
  return {
    id,
    assistantId,
    name: id,
    createdAt: minsAgo(60 * 24 * 5),
    createdBy: "user",
    unread: 0,
    busy: false,
    ...extra,
  };
}

/** 首页把助手和群归一成一种行；置顶、排先后都在这一层。 */
const rows = (list: AssistantSummary[]) => conversations(list, []);

function group(id: string, extra: Partial<GroupSummary> = {}): GroupSummary {
  return {
    id,
    name: id,
    purpose: "",
    ownerId: "hob",
    members: ["hob"],
    createdAt: minsAgo(60 * 24 * 20),
    unread: 0,
    busy: [],
    ...extra,
  };
}

describe("首页分组", () => {
  it("待确认只取还没答的，新的在前", () => {
    const groups = homeGroups({
      assistants: [asst("hob", { pinned: true })],
      jobs: {},
      approvals: index([
        approval("ap-old", "pending", { createdAt: minsAgo(90) }),
        approval("ap-new", "pending", { createdAt: minsAgo(5) }),
        approval("ap-done", "answered", { createdAt: minsAgo(1) }),
      ]),
      routines: [],
      query: "",
    });
    expect(groups.asks.map((a) => a.id)).toEqual(["ap-new", "ap-old"]);
  });

  it("最近活跃：在运行的排最前，其余按最近一条消息，不看置顶时留下的位置", () => {
    const last = (n: number) => ({ text: "x", at: minsAgo(n) });
    const result = homeGroups({
      assistants: [
        asst("old-pinned-order", { pinOrder: 0, last: last(60 * 24 * 7) }),
        asst("recent", { last: last(5) }),
        asst("running", { busy: true, last: last(60 * 3) }),
        asst("middle", { last: last(60) }),
      ],
      jobs: {},
      approvals: {},
      routines: [],
      query: "",
    }, NOW);
    expect(result.rows.map((row) => row.id)).toEqual(["running", "recent", "middle", "old-pinned-order"]);
  });

  it("只把未置顶的待回答助手和群提到第一节，收起的也提上来，答完回助手", () => {
    const ask = (id: string, extra: Partial<Approval> = {}) => approval(`ap-${id}`, "pending", { assistantId: id, createdAt: minsAgo(2), ...extra });
    const result = homeGroups({
      assistants: [
        asst("pin", { pinned: true }),
        asst("ask", { last: { text: "请选", at: minsAgo(3) } }),
        asst("folded", { hidden: true, last: { text: "请确认", at: minsAgo(1) } }),
        asst("quiet", { last: { text: "已完成", at: minsAgo(4) } }),
      ],
      groups: [group("team", { last: { at: minsAgo(5), speaker: "hob", text: "请确认" } })],
      jobs: {},
      approvals: index([ask("ask"), ask("folded"), ask("team", { groupId: "team" }), ask("pin")]),
      routines: [],
      query: "",
    }, NOW);
    expect(result.attention.map((row) => row.id)).toEqual(["folded", "ask", "team"]);
    expect(result.rows.map((row) => row.id)).toEqual(["quiet"]);
    expect(result.pins.map((row) => row.id)).toEqual(["pin"]);
    const answered = homeGroups({
      assistants: [asst("ask")], jobs: {}, approvals: index([ask("ask", { status: "answered" })]), routines: [], query: "",
    }, NOW);
    expect(answered.attention).toEqual([]);
    expect(answered.rows.map((row) => row.id)).toEqual(["ask"]);
  });

  it("受阻未读进入等你处理；做完未读的只挂对勾，和运行中的一起留在助手节", () => {
    const stuck = job("stuck", "stuck", { assistantId: "stuck", endedAt: minsAgo(2) });
    const done = job("done", "done", { assistantId: "done", endedAt: minsAgo(1) });
    const running = job("running", "running", { assistantId: "running", startedAt: minsAgo(1) });
    const result = homeGroups({
      assistants: [
        asst("stuck", { unread: 1, last: { text: "失败", at: minsAgo(3) } }),
        asst("done", { unread: 1, last: { text: "完成", at: minsAgo(2) } }),
        asst("running", { unread: 1, last: { text: "进行中", at: minsAgo(5) } }),
        asst("quiet", { last: { text: "安静", at: minsAgo(6) } }),
      ],
      groups: [group("unread", { unread: 2, last: { at: minsAgo(1), speaker: "hob", text: "新结果" } }), group("busy", { unread: 2, busy: ["hob"], last: { at: minsAgo(4), speaker: "hob", text: "忙" } })],
      jobs: index([stuck, done, running]),
      approvals: {},
      routines: [],
      query: "",
    }, NOW);
    expect(result.attention.map((row) => row.id)).toEqual(["stuck"]);
    expect(result.rows.map((row) => row.id)).toEqual(["busy", "running", "unread", "done", "quiet"]);
  });
  it("筛选只保留对应的首页分节", () => {
    const base = {
      assistants: [asst("a")], jobs: index([job("live", "running", { startedAt: minsAgo(2) })]), approvals: {}, routines: [routine("r", true)], query: "",
    };
    expect(homeGroups({ ...base, homeFilter: "assistants" }, NOW).rows.map((row) => row.id)).toEqual(["a"]);
    expect(homeGroups({ ...base, homeFilter: "assistants" }, NOW).tasks).toEqual([]);
    expect(homeGroups({ ...base, homeFilter: "jobs" }, NOW).rows).toEqual([]);
    expect(homeGroups({ ...base, homeFilter: "jobs" }, NOW).tasks.map((item) => item.id)).toEqual(["live"]);
    expect(homeGroups({ ...base, homeFilter: "routines" }, NOW).routines.map((item) => item.id)).toEqual(["r"]);
  });

  it("固定顺序只作用于助手节，未排过的退回最近活跃", () => {
    const result = homeGroups({
      assistants: [
        asst("recent", { last: { text: "新", at: minsAgo(1) } }),
        asst("fixed", { listOrder: 0, last: { text: "旧", at: minsAgo(10) } }),
      ], jobs: {}, approvals: {}, routines: [], query: "", homeOrder: "custom",
    }, NOW);
    expect(result.rows.map((row) => row.id)).toEqual(["fixed", "recent"]);
  });

  it(`最近任务只取 ${RECENT} 条、24 小时内结束的，在跑的不算`, () => {
    const done = Array.from({ length: RECENT + 2 }, (_, i) =>
      job(`t-${i}`, "done", { createdAt: minsAgo(200 + i), endedAt: minsAgo(10 + i) }),
    );
    const old = job("t-old", "done", { createdAt: minsAgo(60 * 40), endedAt: minsAgo(60 * 30) });
    const live = job("t-live", "running", { startedAt: minsAgo(2) });
    const groups = homeGroups(
      { assistants: [asst("hob", { pinned: true })], jobs: index([...done, old, live]), approvals: {}, routines: [], query: "" },
      NOW,
    );
    expect(groups.recent).toHaveLength(RECENT);
    expect(groups.recent.map((j) => j.id)).toEqual(done.slice(0, RECENT).map((j) => j.id));
    expect(groups.live.map((j) => j.id)).toEqual(["t-live"]);
  });

  it("进行中和最近任务都包含定时执行", () => {
    const groups = homeGroups({ assistants: [], jobs: index([
      job("t-routine-live", "running", { routineId: "r-1" }),
      job("t-routine-done", "done", { routineId: "r-1", endedAt: minsAgo(2) }),
    ]), approvals: {}, routines: [], query: "" }, NOW);
    expect(groups.live.map((j) => j.id)).toEqual(["t-routine-live"]);
    expect(groups.recent.map((j) => j.id)).toEqual(["t-routine-done"]);
    expect(groups.tasks.map((j) => j.id)).toEqual(["t-routine-live", "t-routine-done"]);
  });

  it("搜索时只列匹配的助手，其它组隐藏", () => {
    const groups = homeGroups(
      {
        assistants: [
          asst("hob", { pinned: true, name: "Hob" }),
          asst("page", { name: "写作", duty: "周报和文章" }),
          asst("house", { name: "存储", duty: "相册和备份" }),
        ],
        jobs: index([job("t-live", "running", { startedAt: minsAgo(3) })]),
        approvals: index([approval("ap-1", "pending")]),
        routines: [routine("r-1", true)],
        query: "写作",
      },
      NOW,
    );
    expect(groups.searching).toBe(true);
    expect(groups.pins).toEqual([]);
    expect(groups.rows.map((a) => a.id)).toEqual(["page"]);
    expect(groups.asks).toEqual([]);
    expect(groups.live).toEqual([]);
    expect(groups.recent).toEqual([]);
    expect(groups.routines).toEqual([]);
    expect(groups.empty).toBe(false);
  });

  it("什么都没有时用虚线占位（只有置顶不算内容）", () => {
    const bare = { assistants: [asst("hob", { pinned: true })], jobs: {}, approvals: {}, routines: [], query: "" };
    expect(homeGroups(bare, NOW).empty).toBe(true);

    const withJob = { ...bare, jobs: index([job("t-1", "done", { endedAt: minsAgo(20) })]) };
    expect(homeGroups(withJob, NOW).empty).toBe(false);

    // 停掉的定时任务不列出来
    const paused = { ...bare, routines: [routine("r-1", false)] };
    expect(homeGroups(paused, NOW).routines).toEqual([]);
    expect(homeGroups(paused, NOW).empty).toBe(true);
  });
});

describe("置顶先后", () => {
  const at = (list: AssistantSummary[]) => pinList(rows(list), "").map((row) => row.id);

  it("都没排过时按创建时间，先建的在前", () => {
    expect(at([
      asst("later", { pinned: true, createdAt: minsAgo(10) }),
      asst("earlier", { pinned: true, createdAt: minsAgo(90) }),
    ])).toEqual(["earlier", "later"]);
  });

  it("排过的按位置数字，和创建时间无关", () => {
    expect(at([
      asst("hob", { pinned: true, pinOrder: 1, createdAt: minsAgo(900) }),
      asst("wifi", { pinned: true, pinOrder: 0, createdAt: minsAgo(1) }),
    ])).toEqual(["wifi", "hob"]);
  });

  it("新置顶的还没有位置，排在排过的后面", () => {
    expect(at([
      asst("fresh", { pinned: true, createdAt: minsAgo(1) }),
      asst("first", { pinned: true, pinOrder: 0, createdAt: minsAgo(500) }),
      asst("second", { pinned: true, pinOrder: 1, createdAt: minsAgo(400) }),
    ])).toEqual(["first", "second", "fresh"]);
  });

  it("没置顶的、收起的都不进这一排，搜索时只留匹配的", () => {
    const list = [
      asst("hob", { pinned: true, pinOrder: 0 }),
      asst("off", { pinned: false }),
      asst("folded", { pinned: true, hidden: true }),
      asst("wifi", { pinned: true, pinOrder: 1, name: "网络管家", duty: "网络" }),
    ];
    expect(pinList(rows(list), "").map((row) => row.id)).toEqual(["hob", "wifi"]);
    expect(pinList(rows(list), "网络").map((row) => row.id)).toEqual(["wifi"]);
  });

  it("首页分组里的置顶也跟着位置走", () => {
    const groups = homeGroups({
      assistants: [
        asst("a", { pinned: true, pinOrder: 1, createdAt: minsAgo(600) }),
        asst("b", { pinned: true, pinOrder: 0, createdAt: minsAgo(30) }),
      ],
      jobs: {},
      approvals: {},
      routines: [],
      query: "",
    });
    expect(groups.pins.map((row) => row.id)).toEqual(["b", "a"]);
  });
});

describe("群和助手混在一起", () => {
  const source = (assistants: AssistantSummary[], groups: GroupSummary[]) =>
    homeGroups({ assistants, groups, jobs: {}, approvals: {}, routines: [], query: "" }, NOW);

  it("对话里群和助手按最近消息排在一起", () => {
    const result = source(
      [
        asst("hob", { name: "Hob", last: { text: "刚看完了", at: minsAgo(30) } }),
        asst("house", { name: "存储", last: { text: "备份好了", at: minsAgo(2) } }),
      ],
      [group("g-home", { name: "运维", last: { at: minsAgo(10), speaker: "server", text: "开始检查下载目录" } })],
    );
    expect(result.rows.map((row) => row.id)).toEqual(["house", "g-home", "hob"]);
    expect(result.rows.map((row) => row.kind)).toEqual(["assistant", "group", "assistant"]);
  });

  it("群置顶后排进头部那一排，位置和助手共用一条数轴", () => {
    const result = source(
      [
        asst("hob", { pinned: true, pinOrder: 1 }),
        asst("page", { pinned: true, pinOrder: 0 }),
      ],
      [group("g-home", { pinnedAt: minsAgo(5), pinOrder: 2, last: { at: minsAgo(1), speaker: "user", text: "在吗" } })],
    );
    expect(result.pins.map((row) => row.id)).toEqual(["page", "hob", "g-home"]);
  });

  it("没排过位置的群排在排过的后面，按最近消息", () => {
    const result = source(
      [asst("hob", { last: { text: "旧消息", at: minsAgo(90) } })],
      [
        group("g-old", { last: { at: minsAgo(60), speaker: "user", text: "旧" } }),
        group("g-new", { last: { at: minsAgo(3), speaker: "user", text: "新" } }),
      ],
    );
    expect(result.rows.map((row) => row.id)).toEqual(["g-new", "g-old", "hob"]);
  });

  it("搜索同时命中群名和负责什么", () => {
    const result = homeGroups(
      {
        assistants: [asst("hob", { name: "Hob" })],
        groups: [group("g-home", { name: "运维", purpose: "存储、备份和服务" })],
        jobs: {},
        approvals: {},
        routines: [],
        query: "备份",
      },
      NOW,
    );
    expect(result.searching).toBe(true);
    expect(result.rows.map((row) => row.id)).toEqual(["g-home"]);
  });

  it("群里有没回答的提问卡，群那行记成等你；别的群的卡片不算", () => {
    const ask = (groupId: string): Approval => ({ id: `ap-${groupId}`, assistantId: "hob", groupId, title: "怎么选", options: [{ key: "A", label: "A" }], status: "pending", source: "router", createdAt: minsAgo(2) });
    const rows = (approvals: Record<string, Approval>) => conversations([], [group("g-team"), group("t-ask", { parentId: "g-team" })], approvals);
    const waiting = (list: ReturnType<typeof rows>) => (list[0]?.kind === "group" ? list[0].g.waiting : null);
    expect(waiting(rows({ ask: ask("t-ask") }))).toBe(true);
    expect(waiting(rows({ ask: ask("g-team") }))).toBe(true);
    expect(waiting(rows({ ask: ask("g-other") }))).toBe(false);
    // 已经答了的卡片不算
    expect(waiting(rows({ ask: { ...ask("t-ask"), status: "answered" } }))).toBe(false);
  });

  it("话题不进首页，群的未读、忙和最近一条把各话题的算进来", () => {
    const result = source(
      [asst("hob", { last: { text: "刚看完了", at: minsAgo(30) } })],
      [
        group("g-topics", { unread: 1, busy: [], last: { at: minsAgo(20), speaker: "po", text: "综合里的最后一句" } }),
        group("t-one", { parentId: "g-topics", unread: 2, busy: ["dev"], last: { at: minsAgo(1), speaker: "dev", text: "话题里的新消息" } }),
        group("t-two", { parentId: "g-topics", unread: 0, busy: ["qa"], last: { at: minsAgo(5), speaker: "qa", text: "验收中" } }),
      ],
    );
    // 只剩群和助手两行；置顶那一排也不列话题
    expect(result.rows.map((row) => row.id)).toEqual(["g-topics", "hob"]);
    const row = result.rows.find((entry) => entry.id === "g-topics");
    expect(row?.kind === "group" ? row.g.unread : null).toBe(3);
    expect(row?.kind === "group" ? row.g.busy : null).toEqual(["dev", "qa"]);
    // 预览和时间取综合和各话题里最新的那条，出自话题就带上话题名；有话题在动，群在首页里跟着往上排
    expect(row?.kind === "group" ? row.g.last?.text : null).toBe("话题里的新消息");
    expect(row?.kind === "group" ? row.g.lastTopic : null).toBe("t-one");
    expect(row?.at).toBe(minsAgo(1));
    expect(row?.kind === "group" ? row.g.waiting : null).toBe(false);
    expect(
      pinList(
        conversations([], [group("g-topics", { pinnedAt: minsAgo(5) }), group("t-one", { parentId: "g-topics", pinnedAt: minsAgo(5) })]),
        "",
      ).map((entry) => entry.id),
    ).toEqual(["g-topics"]);
  });

  it("多话题助手汇总未读（含已关闭）、最新消息（带话题名）、忙碌与等你处理；单会话助手输出完全不变", () => {
    const single = asst("solo", {
      name: "日常管家",
      unread: 1,
      busy: false,
      last: { text: "单会话最新消息", at: minsAgo(25) },
      pinOrder: 2,
      listOrder: 3,
    });
    const planner = asst("planner", {
      name: "日程统筹",
      topics: { enabledAt: minsAgo(60 * 24 * 10) },
      unread: 1,
      busy: false,
      last: { text: "主对话较旧消息", at: minsAgo(40) },
    });
    const topics: AssistantTopicSummary[] = [
      assistantTopic("tp-open", "planner", {
        name: "搬家筹备",
        unread: 2,
        busy: true,
        last: { text: "周六上午十点上门看货", at: minsAgo(2) },
      }),
      assistantTopic("tp-closed", "planner", {
        name: "阳台防水",
        closedAt: minsAgo(60 * 24),
        unread: 3,
        busy: false,
        last: { text: "已选定施工方案", at: minsAgo(60 * 24) },
      }),
    ];

    // 1. 单会话助手在传与不传 assistantTopics 时输出完全一致（即使存在同 assistantId 的孤立话题也不影响）
    const orphanTopic = assistantTopic("tp-orphan", "solo", { name: "不应汇总", unread: 9, busy: true, last: { text: "不应出现", at: minsAgo(1) } });
    const singleBefore = conversations([single], [], {});
    const singleAfter = conversations([single], [], {}, [orphanTopic]);
    expect(singleAfter).toEqual(singleBefore);
    expect(singleAfter[0]).toEqual({
      kind: "assistant",
      id: "solo",
      a: single,
      pinned: false,
      hidden: false,
      since: single.createdAt,
      order: 2,
      listOrder: 3,
      at: minsAgo(25),
    });

    // 2. 多话题助手汇总未读（1 + 2 + 3 = 6）、最新消息出自话题带 lastTopic、任一话题 busy 算在助手上
    const result = homeGroups(
      {
        assistants: [single, planner],
        assistantTopics: topics,
        groups: [],
        jobs: {},
        approvals: {},
        routines: [],
        query: "",
      },
      NOW,
    );
    expect(result.rows.map((row) => row.id)).toEqual(["planner", "solo"]);
    const plannerRow = result.rows.find((row) => row.id === "planner");
    expect(plannerRow?.kind === "assistant" ? plannerRow.a.unread : null).toBe(6);
    expect(plannerRow?.kind === "assistant" ? plannerRow.a.busy : null).toBe(true);
    expect(plannerRow?.kind === "assistant" ? plannerRow.a.last?.text : null).toBe("周六上午十点上门看货");
    expect(plannerRow?.kind === "assistant" ? plannerRow.a.lastTopic : null).toBe("搬家筹备");
    expect(plannerRow?.at).toBe(minsAgo(2));

    // 3. 主对话消息最新时，不设 lastTopic
    const mainLatest = homeGroups(
      {
        assistants: [{ ...planner, last: { text: "主对话刚刚说的", at: minsAgo(1) } }],
        assistantTopics: topics,
        groups: [],
        jobs: {},
        approvals: {},
        routines: [],
        query: "",
      },
      NOW,
    );
    const mainRow = mainLatest.rows.find((row) => row.id === "planner");
    expect(mainRow?.kind === "assistant" ? mainRow.a.last?.text : null).toBe("主对话刚刚说的");
    expect(mainRow?.kind === "assistant" ? mainRow.a.lastTopic : null).toBeUndefined();

    // 4. 话题里有 pending 提问卡（非 job），把多话题助手提进「等你处理」
    const attentionResult = homeGroups(
      {
        assistants: [single, planner],
        assistantTopics: [assistantTopic("tp-ask", "planner", { name: "报税核对", busy: false, unread: 1 })],
        groups: [],
        jobs: {},
        approvals: {
          "ap-tp": approval("ap-tp", "pending", { assistantId: "planner", topicId: "tp-ask", source: "router" }),
        },
        routines: [],
        query: "",
      },
      NOW,
    );
    expect(attentionResult.attention.map((row) => row.id)).toEqual(["planner"]);
    expect(attentionResult.rows.map((row) => row.id)).toEqual(["solo"]);
  });

  it("多话题助手结束标记按会话独立隔离：已看话题受阻不复燃、跨话题 stuck 优先、排除群任务与按 fromTopicId 隔离转交", () => {
    const planner = asst("planner", {
      name: "日程统筹",
      topics: { enabledAt: minsAgo(60 * 24 * 10) },
      unread: 0,
      readAt: minsAgo(60 * 24 * 3), // 主对话 3 天前看过
      last: { text: "主对话旧消息", at: minsAgo(60 * 24 * 3) },
    });
    const solo = asst("solo", {
      name: "采购助手",
      unread: 1,
      readAt: minsAgo(120),
      last: { text: "单聊新消息", at: minsAgo(1) },
    });

    const oldStuckInA = job("t-old-stuck", "stuck", {
      assistantId: "planner",
      topicId: "tp-a",
      endedAt: minsAgo(60),
    });
    const groupStuckForSolo = job("t-group-stuck", "stuck", {
      assistantId: "solo",
      groupId: "g-team",
      endedAt: minsAgo(5),
    });

    // 1. 复现线上场景：主对话 readAt 很旧，话题 A 曾有 stuck 但 topicA.readAt 晚于 endedAt；
    // 话题 A 或话题 B 来了新回复，都不进「等你处理」，也不挂红 !
    const seenTopicA = assistantTopic("tp-a", "planner", {
      name: "搬家比价",
      readAt: minsAgo(30),
      unread: 1,
      last: { text: "话题 A 新回复", at: minsAgo(2) },
    });
    const freshTopicB = assistantTopic("tp-b", "planner", {
      name: "报税核对",
      readAt: minsAgo(40),
      unread: 1,
      last: { text: "话题 B 新回复", at: minsAgo(1) },
    });

    const afterSeen = homeGroups(
      {
        assistants: [planner, solo],
        assistantTopics: [seenTopicA, freshTopicB],
        groups: [],
        jobs: index([oldStuckInA, groupStuckForSolo]),
        approvals: {},
        routines: [],
        query: "",
      },
      NOW,
    );
    expect(afterSeen.attention).toEqual([]);
    expect(afterSeen.rows.map((row) => row.id)).toEqual(["planner", "solo"]);
    const plannerRow = afterSeen.rows.find((row) => row.id === "planner");
    expect(plannerRow?.kind === "assistant" ? plannerRow.a.mainUnread : null).toBe(0);
    expect(
      plannerRow?.kind === "assistant"
        ? assistantEndedMark(plannerRow.a, [oldStuckInA, groupStuckForSolo], [], [seenTopicA, freshTopicB])
        : "unexpected",
    ).toBeUndefined();
    const soloRow = afterSeen.rows.find((row) => row.id === "solo");
    expect(
      soloRow?.kind === "assistant" ? assistantEndedMark(soloRow.a, [groupStuckForSolo], []) : "unexpected",
    ).toBeUndefined();

    // 2. 话题 A 有未看的新 stuck 任务 -> 进「等你处理」并返 stuck；看完后立刻退出
    const unseenStuckTopicA = assistantTopic("tp-a", "planner", {
      name: "搬家比价",
      readAt: minsAgo(90),
      unread: 1,
      last: { text: "任务受阻说明", at: minsAgo(59) },
    });
    const doneInB = job("t-done-b", "done", {
      assistantId: "planner",
      topicId: "tp-b",
      endedAt: minsAgo(10),
    });
    const stuckActive = homeGroups(
      {
        assistants: [planner],
        assistantTopics: [unseenStuckTopicA, freshTopicB],
        groups: [],
        jobs: index([oldStuckInA, doneInB]),
        approvals: {},
        routines: [],
        query: "",
      },
      NOW,
    );
    expect(stuckActive.attention.map((row) => row.id)).toEqual(["planner"]);
    const stuckRow = stuckActive.attention[0]!;
    expect(
      stuckRow.kind === "assistant"
        ? assistantEndedMark(stuckRow.a, [oldStuckInA, doneInB], [], [unseenStuckTopicA, freshTopicB])
        : null,
    ).toBe("stuck");

    // 看完话题 A，话题 B 仍有未看 done -> 退出「等你处理」，汇总标记为 done
    const readTopicA = { ...unseenStuckTopicA, unread: 0, readAt: minsAgo(20) };
    const afterReadA = homeGroups(
      {
        assistants: [planner],
        assistantTopics: [readTopicA, freshTopicB],
        groups: [],
        jobs: index([oldStuckInA, doneInB]),
        approvals: {},
        routines: [],
        query: "",
      },
      NOW,
    );
    expect(afterReadA.attention).toEqual([]);
    const doneRow = afterReadA.rows[0]!;
    expect(
      doneRow.kind === "assistant"
        ? assistantEndedMark(doneRow.a, [oldStuckInA, doneInB], [], [readTopicA, freshTopicB])
        : null,
    ).toBe("done");

    // 3. 转交按 fromTopicId 隔离
    const topicDelegation: Delegation = {
      id: "dg-a",
      from: "planner",
      to: "solo",
      fromTopicId: "tp-a",
      text: "请核对合同",
      status: "returned",
      createdAt: minsAgo(80),
      endedAt: minsAgo(50),
      jobIds: [],
    };
    // 话题 A 已看过该转交，话题 B 有未读 -> 不进「等你处理」
    const degSeen = homeGroups(
      {
        assistants: [{ ...planner, unread: 1 }],
        assistantTopics: [{ ...seenTopicA, unread: 0 }, freshTopicB],
        groups: [],
        jobs: {},
        approvals: {},
        delegations: { "dg-a": topicDelegation },
        routines: [],
        query: "",
      },
      NOW,
    );
    expect(degSeen.attention).toEqual([]);

    // 话题 A 未看且 readAt 早于转交结束 -> 进「等你处理」
    const degUnseen = homeGroups(
      {
        assistants: [planner],
        assistantTopics: [{ ...unseenStuckTopicA, unread: 1 }],
        groups: [],
        jobs: {},
        approvals: {},
        delegations: { "dg-a": topicDelegation },
        routines: [],
        query: "",
      },
      NOW,
    );
    expect(degUnseen.attention.map((row) => row.id)).toEqual(["planner"]);
  });
});

// 同一分钟开始的任务不少（演示数据里就有一对），只按时间排，顺序会跟着任务表先来哪份而翻；
// 首页截图对比就是因为这个两次不一样。时间一样就再按 id 排。
describe("同一时间开始、结束的任务", () => {
  it("顺序固定，不跟着数组先后变", () => {
    const sixB = job("t-b", "running", { startedAt: minsAgo(6) });
    const sixA = job("t-a", "running", { startedAt: minsAgo(6) });
    const two = job("t-c", "running", { startedAt: minsAgo(2) });
    expect([sixB, sixA, two].sort(byStarted).map((item) => item.id)).toEqual(["t-c", "t-a", "t-b"]);
    expect([two, sixA, sixB].sort(byStarted).map((item) => item.id)).toEqual(["t-c", "t-a", "t-b"]);

    const doneB = job("t-b", "done", { endedAt: minsAgo(5) });
    const doneA = job("t-a", "done", { endedAt: minsAgo(5) });
    const later = job("t-c", "done", { endedAt: minsAgo(1) });
    expect([doneB, doneA, later].sort(byEnded).map((item) => item.id)).toEqual(["t-c", "t-a", "t-b"]);
    expect([later, doneA, doneB].sort(byEnded).map((item) => item.id)).toEqual(["t-c", "t-a", "t-b"]);
  });
});
