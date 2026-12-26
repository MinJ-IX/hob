import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary, GroupSummary, Routine } from "../../shared/types.ts";

// 组件只看 store 里的数据；动作换成可断言的空函数（服务端行为另在 topics-mock.test.ts 里测）。
const selected: string[] = [];
const state = vi.hoisted(() => ({ groups: [] as GroupSummary[], assistants: [] as AssistantSummary[], gsel: null as string | null, groupItems: {}, jobs: {} as Record<string, unknown>, routines: [] as Routine[] }));

vi.mock("./store.ts", () => ({
  useApp: () => state,
  useAppSelect: <T,>(fn: (s: typeof state) => T) => fn(state),
  shallow: Object.is,
  getState: () => state,
  selectGroup: async (id: string) => { selected.push(id); },
  openGroupHome: async (id: string) => { selected.push(id); },
  openTopic: async () => null,
  pinGroup: async () => null,
  closeTopic: async () => null,
  reopenTopic: async () => null,
  goHome: () => undefined,
  leaveTopicList: () => undefined,
  toggleSideCollapsed: () => undefined,
  openKnowledge: () => undefined,
  openSettings: () => undefined,
  openFilePreview: () => undefined,
  openJob: () => undefined,
}));
vi.mock("react-dom", async (importOriginal) => ({ ...(await importOriginal<typeof import("react-dom")>()), createPortal: (node: unknown) => node }));

import { topicFace, topicGroups, topicPreview, spokenPreview, groupSidebarFor, partitionTopics } from "../src/topics.ts";
import { ClosedTopic, GroupSidebar, NewTopicDialog, PlaceJobs, TopicClose, TopicRow, membersLine } from "./components/Topics.tsx";
import { groupPreview } from "./components/Groups.tsx";
import { TopicCard } from "./components/Items.tsx";

const at = (h: number, m = 0) => new Date(2026, 10, 8, h, m).toISOString();

function asst(id: string, name: string, duty = ""): AssistantSummary {
  return { id, name, duty, sprite: "page", primary: false, pinned: false, hidden: false, notify: false, createdAt: at(8), unread: 0, busy: false };
}

function group(id: string, extra: Partial<GroupSummary> = {}): GroupSummary {
  return {
    id,
    name: id,
    purpose: "这个群负责的事",
    ownerId: "po",
    members: ["po", "dev", "qa"],
    createdAt: at(8),
    unread: 0,
    busy: [],
    ...extra,
  };
}

const assistants = [asst("po", "产品负责人"), asst("dev", "开发"), asst("qa", "测试")];

const host = group("g-topics", { name: "Hob 开发" });
const doing = group("t-remember", {
  name: "登录页加「记住我」",
  parentId: "g-topics",
  createdBy: "po",
  last: { at: at(9, 50), speaker: "dev", text: "收到，在做了" },
  todos: [
    { text: "定方案", status: "done" },
    { text: "实现「记住我」", status: "doing" },
    { text: "检查用例和回归", status: "todo" },
  ],
});
const waiting = group("t-export", {
  name: "导出月度报表",
  parentId: "g-topics",
  last: { at: at(9, 31), speaker: "po", text: "有两个问题要你定" },
  unread: 2,
});
const reviewing = group("t-upload", {
  name: "上传大文件失败",
  parentId: "g-topics",
  last: { at: at(9, 47), speaker: "qa", text: "第 3 条在复测" },
  todos: [
    { text: "查日志定位", status: "done" },
    { text: "修合并逻辑", status: "done" },
  ],
});
const closedDone = group("t-export-month", {
  name: "导出加按月筛选",
  parentId: "g-topics",
  closedAt: at(3, 16),
  closeNote: "4 条完成标准都过了，已上线",
  last: { at: at(3, 16), speaker: "po", text: "已上线" },
  todos: [{ text: "加月份筛选", status: "done" }],
});
const closedDropped = group("t-colorway", {
  name: "首页配色改版",
  parentId: "g-topics",
  closedAt: at(5, 11),
  closeNote: "你说先不做了",
});

function setState(groups: GroupSummary[], gsel: string | null = null) {
  state.groups = groups;
  state.assistants = assistants;
  state.gsel = gsel;
}

const render = (node: React.ReactElement) => renderToStaticMarkup(node);

describe("话题的数据", () => {
  it("按关没关分组：进行中最近有消息的在前，关了的最近关的在前", () => {
    const { active, closed } = topicGroups([host, doing, waiting, reviewing, closedDone, closedDropped], "g-topics");
    expect(active.map((g) => g.id)).toEqual(["t-remember", "t-upload", "t-export"]);
    expect(closed.map((g) => g.id)).toEqual(["t-colorway", "t-export-month"]);
    // 群自己的那条不算话题
    expect(topicGroups([host], "g-topics")).toEqual({ active: [], closed: [] });
  });

  it("置顶话题排在最前并按置顶时间倒序，已关闭列表不区分置顶", () => {
    const pinnedOld = { ...waiting, id: "t-pin-old", pinnedAt: at(10, 0), last: { at: at(9, 10), speaker: "po", text: "早期置顶" } };
    const pinnedNew = { ...reviewing, id: "t-pin-new", pinnedAt: at(10, 5), last: { at: at(9, 20), speaker: "qa", text: "刚置顶" } };
    const unpinnedLatest = { ...doing, id: "t-unpinned-latest", last: { at: at(11, 0), speaker: "dev", text: "最新消息但没置顶" } };
    const stalePinnedClosed = { ...closedDone, id: "t-closed-stale-pin", pinnedAt: at(12, 0), closedAt: at(3, 16) };
    const newerClosed = { ...closedDropped, id: "t-closed-newer", closedAt: at(5, 11) };

    const { active, closed } = topicGroups([host, unpinnedLatest, pinnedOld, pinnedNew, stalePinnedClosed, newerClosed], "g-topics");
    expect(active.map((g) => g.id)).toEqual(["t-pin-new", "t-pin-old", "t-unpinned-latest"]);
    expect(closed.map((g) => g.id)).toEqual(["t-closed-newer", "t-closed-stale-pin"]);

    // 通用排序：不依赖 GroupSummary（未来助手话题共用）
    const generic = partitionTopics([
      { id: "a", createdAt: at(8, 0), last: { at: at(9, 30) } },
      { id: "b", createdAt: at(8, 5), pinnedAt: at(9, 0), last: { at: at(8, 10) } },
      { id: "c", createdAt: at(8, 10), pinnedAt: at(9, 15), last: { at: at(8, 20) } },
      { id: "d", createdAt: at(7, 0), closedAt: at(9, 50), pinnedAt: at(9, 40) },
    ]);
    expect(generic.active.map((x) => x.id)).toEqual(["c", "b", "a"]);
    expect(generic.closed.map((x) => x.id)).toEqual(["d"]);
  });

  it("头像取最后一条是助手说的那位，否则取群主", () => {
    const reopened: GroupSummary = { ...doing, last: { at: at(9), text: "该话题已重新打开" } };
    expect(topicFace(doing)).toBe("dev");
    expect(topicFace({ ...doing, last: { at: at(9), speaker: "user", text: "我说的" } })).toBe("po");
    expect(topicFace(reopened)).toBe("po");
    expect(topicFace({ ...doing, last: { at: at(9), speaker: "system", text: "该话题已重新打开" } })).toBe("po");
    expect(topicFace({ ...doing, last: undefined })).toBe("po");
  });

  it("预览：关了的先写关闭时留的结论，系统消息不带发言人前缀", () => {
    expect(topicPreview(closedDone, assistants)).toBe("4 条完成标准都过了，已上线");
    expect(topicPreview({ ...closedDone, closeNote: undefined }, assistants)).toBe("产品负责人：已上线");
    expect(topicPreview(doing, assistants)).toBe("开发：收到，在做了");
    expect(topicPreview({ ...doing, last: { at: at(9), text: "该话题已重新打开" } }, assistants)).toBe("该话题已重新打开");
    expect(topicPreview({ ...doing, last: { at: at(9), speaker: "system", text: "该话题已重新打开" } }, assistants)).toBe("该话题已重新打开");
    expect(spokenPreview({ ...doing, last: { at: at(9), text: "该话题已重新打开" } }, assistants)).toBe("该话题已重新打开");
    expect(spokenPreview({ ...doing, last: { at: at(9), speaker: "system", text: "该话题已重新打开" } }, assistants)).toBe("该话题已重新打开");
    expect(groupPreview({ ...host, last: { at: at(8), text: "已创建群「敏捷团队」" } }, assistants)).toBe("已创建群「敏捷团队」");
    expect(groupPreview({ ...host, last: { at: at(8), speaker: "system", text: "已创建群「敏捷团队」" } }, assistants)).toBe("已创建群「敏捷团队」");
    expect(groupPreview({ ...host, lastTopic: "排障", last: { at: at(9), text: "该话题已重新打开" } }, assistants)).toBe("「排障」该话题已重新打开");
    expect(groupPreview({ ...host, last: { at: at(9), speaker: "user", text: "看下" } }, assistants)).toBe("你：看下");
  });

  it("左栏进不进二级页：选中话题时是它所属的群，返回首页时不是", () => {
    const groups = [host, doing];
    expect(groupSidebarFor("t-remember", false, groups)?.id).toBe("g-topics");
    expect(groupSidebarFor("g-topics", false, groups)?.id).toBe("g-topics");
    expect(groupSidebarFor("g-topics", true, groups)).toBeUndefined();
    expect(groupSidebarFor(null, false, groups)).toBeUndefined();
    expect(groupSidebarFor("hob", false, groups)).toBeUndefined();
  });
});

describe("左栏二级页", () => {
  it("列出综合、进行中的话题和数量、已关闭的数量", () => {
    setState([host, doing, waiting, reviewing, closedDone], "t-remember");
    const html = render(<GroupSidebar />);
    expect(html).toContain("Hob 开发");
    expect(html).toContain("3 位成员");
    expect(html).toContain("综合");
    expect(html).toContain("进行中 3");
    expect(html).toContain("已关闭 1");
    for (const name of ["登录页加「记住我」", "导出月度报表", "上传大文件失败", "导出加按月筛选"]) expect(html).toContain(name);
    // 选中的话题高亮，返回按钮在头部
    expect(html).toMatch(/class="list-row home-row topic-row sel"/);
    expect(html).toContain("返回首页");
    expect(html).toContain("创建新话题");
  });

  it("超过五个已关闭的先列五个，给一个查看全部的入口", () => {
    const many = Array.from({ length: 7 }, (_, i) => group(`c-${i}`, { name: `关掉的 ${i}`, parentId: "g-topics", closedAt: at(1, 7 - i) }));
    setState([host, ...many], "g-topics");
    const html = render(<GroupSidebar />);
    expect(html).toContain("已关闭 7");
    expect(html).toContain("查看全部已关闭的话题");
    expect(html).toContain("关掉的 0");
    expect(html).not.toContain("关掉的 6");
  });

  it("群头部和聊天标题只写人数", () => {
    expect(membersLine(group("g-topics", { members: ["po", "dev", "qa"] }))).toBe("3 位成员");
    setState([group("g-home", { name: "运维", members: ["hob", "house"] })], "g-home");
    const html = render(<GroupSidebar />);
    expect(html).toContain("2 位成员");
  });
});

describe("话题行和话题卡", () => {
  it("行里写待办的小标签、预览和未读数", () => {
    setState([host, waiting], "g-topics");
    const html = render(<TopicRow g={waiting} />);
    expect(html).toContain("导出月度报表");
    expect(html).toContain("产品负责人：有两个问题要你定");
    expect(html).toContain(">2<");
    // 没有待办的话题不写标签
    expect(html).not.toContain("topic-stamp");
    const doingHtml = render(<TopicRow g={doing} />);
    expect(doingHtml).toContain(">1/3<");
    expect(doingHtml).toContain('title="待办 1/3"');
    expect(doingHtml).toContain("开发");
  });

  it("待办都做完了的话题不写标签，关了的行灰一些", () => {
    setState([host, reviewing, closedDone, closedDropped], "g-topics");
    expect(render(<TopicRow g={reviewing} />)).not.toContain("topic-stamp");
    const done = render(<TopicRow g={closedDone} />);
    expect(done).toContain("topic-row closed");
    expect(done).toContain("4 条完成标准都过了，已上线");
    expect(done).not.toContain("topic-stamp");
    expect(render(<TopicRow g={closedDropped} />)).toContain("closed");
  });

  it("置顶的进行中话题显示置顶标识，在左栏排在综合之后、普通进行中之前", () => {
    const pinnedTopic = { ...waiting, pinnedAt: at(10, 0) };
    setState([host, doing, pinnedTopic, closedDone], "g-topics");
    const rowHtml = render(<TopicRow g={pinnedTopic} />);
    expect(rowHtml).toContain("topic-row pinned");
    expect(rowHtml).toContain("topic-pin");
    expect(rowHtml).toContain('aria-label="已置顶"');

    // 已关闭行即使带了旧 pinnedAt 也不展示置顶标识
    expect(render(<TopicRow g={{ ...closedDone, pinnedAt: at(10, 0) }} />)).not.toContain("topic-pin");

    // 综合仍在最前，其次是置顶话题，再其次是普通进行中话题
    const sideHtml = render(<GroupSidebar />);
    const generalIdx = sideHtml.indexOf("综合");
    const pinnedIdx = sideHtml.indexOf("导出月度报表");
    const unpinnedIdx = sideHtml.indexOf("登录页加「记住我」");
    expect(generalIdx).toBeGreaterThan(-1);
    expect(pinnedIdx).toBeGreaterThan(generalIdx);
    expect(unpinnedIdx).toBeGreaterThan(pinnedIdx);
  });

  it("话题卡写名字、最后一条和「进入话题」，关了的写已关闭和结论", () => {
    setState([host, doing], "g-topics");
    selected.length = 0;
    const html = render(<TopicCard topicId="t-remember" fresh={false} itemId="gt-6" />);
    expect(html).toContain("登录页加「记住我」");
    expect(html).toContain("进入话题");
    expect(html).toContain("开发：收到，在做了");
    setState([host, closedDone], "g-topics");
    const closed = render(<TopicCard topicId="t-export-month" fresh={false} itemId="gt-9" />);
    expect(closed).toContain("已关闭");
    expect(closed).toContain("4 条完成标准都过了，已上线");
    expect(closed).not.toContain("进入话题");
  });

  it("话题已经不在了：卡片写一句，不给入口", () => {
    setState([host], "g-topics");
    const html = render(<TopicCard topicId="t-gone" fresh={false} itemId="gt-9" />);
    expect(html).toContain("话题已不存在");
    expect(html).not.toContain("进入话题");
  });

  it("右栏「进行中」：群和各话题里没结束的任务都列出来，写清在哪", () => {
    setState([host, doing], "g-topics");
    const job = (id: string, groupId: string, status: string, title: string) => ({ id, assistantId: "dev", groupId, status, title, instruction: "", createdAt: at(9), startedAt: at(9), stats: { reads: 0, commands: 0, edits: 0 }, activity: [] });
    state.jobs = { a: job("a", "g-topics", "running", "查日志"), b: job("b", "t-remember", "queued", "实现「记住我」"), c: job("c", "t-remember", "done", "定方案") };
    const html = render(<PlaceJobs ids={["g-topics", "t-remember"]} />);
    state.jobs = {};
    expect(html).toContain("进行中 2");
    expect(html).toContain("开发 · 综合");
    expect(html).toContain("开发 · 「登录页加「记住我」」");
    expect(html).not.toContain("定方案");
  });
});

describe("关了的话题", () => {
  it("没有输入框，写清已关闭和结论，给一个重新打开", () => {
    setState([host, closedDone], "t-export-month");
    const html = render(<ClosedTopic g={closedDone} />);
    expect(html).toContain("这个话题已关闭");
    expect(html).toContain("4 条完成标准都过了，已上线");
    expect(html).toContain("重新打开");
    expect(html).not.toContain("<textarea");
  });
});

describe("新建话题弹窗的工作目录", () => {
  const renderDialog = (g: GroupSummary) => {
    vi.stubGlobal("document", { body: null });
    try {
      return render(<NewTopicDialog group={g} onClose={() => undefined} />);
    } finally {
      vi.unstubAllGlobals();
    }
  };

  it("所属群已绑定工作目录时，只读提示跟随群且不渲染工作目录输入框", () => {
    const bound = group("g-bound", { name: "Hob 开发", cwd: "/workspace/hob" });
    const html = renderDialog(bound);
    expect(html).toContain("工作目录");
    expect(html).toContain("跟随群（/workspace/hob）");
    expect(html).toContain('class="field ro"');
    expect(html).not.toContain("工作目录（可选）");
    expect(html.match(/<input\b/g)).toHaveLength(1);
  });

  it("所属群未绑定工作目录时，展示可选工作目录输入框", () => {
    const unbound = group("g-unbound", { name: "运维" });
    const html = renderDialog(unbound);
    expect(html).toContain("工作目录（可选）");
    expect(html).toContain("如 /workspace/app，创建后不可修改");
    expect(html).not.toContain("跟随群（");
    expect(html.match(/<input\b/g)).toHaveLength(2);
  });
});

describe("关闭话题确认框的定时提示", () => {
  it("有启用中的定时任务时提示数量，不计已暂停和综合的定时", () => {
    const mk = (id: string, groupId: string, active: boolean): Routine => ({
      id,
      assistantId: "po",
      groupId,
      name: id,
      instruction: "检查",
      schedules: ["0 9 * * *"],
      active,
      createdAt: at(8),
      runs: [],
    });
    state.routines = [
      mk("r1", "t-remember", true),
      mk("r2", "t-remember", true),
      mk("r3", "t-remember", false),
      mk("r4", "g-topics", true),
    ];
    const withRoutines = render(<TopicClose topic={doing} initialConfirming />);
    expect(withRoutines).toContain("这个话题有 2 个定时任务，关闭后暂停，重新打开时恢复");

    state.routines = [mk("r3", "t-remember", false), mk("r4", "g-topics", true)];
    const withoutActive = render(<TopicClose topic={doing} initialConfirming />);
    expect(withoutActive).not.toContain("关闭后暂停，重新打开时恢复");
    state.routines = [];
  });
});
