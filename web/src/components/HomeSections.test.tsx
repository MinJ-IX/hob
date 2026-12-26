import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSummary, AssistantTopicSummary, JobStatus } from "../../../shared/types.ts";
import type { AssistantRowData } from "../home.ts";

const state = vi.hoisted(() => ({
  query: "",
  menu: null,
  assistants: [] as AssistantSummary[],
  assistantTopics: [] as AssistantTopicSummary[],
  jobs: {} as Record<string, { assistantId: string; status: JobStatus; endedAt?: string; groupId?: string; topicId?: string }>,
  approvals: {} as Record<string, { assistantId: string; status: string; groupId?: string; topicId?: string }>,
  delegations: {} as Record<string, { from: string; to: string; status: string; endedAt?: string; fromTopicId?: string }>,
}));
vi.mock("../store.ts", () => ({ useApp: () => state, useAppSelect: (pick: (s: unknown) => unknown) => pick(state), shallow: () => false }));
vi.mock("./AssistantMenu.tsx", () => ({ useAssistantMenu: () => ({ handlers: {}, takeHeld: () => false }) }));
vi.mock("./Panel.tsx", () => ({ activityParts: () => [] }));

import { AssistantRow, Pin } from "./HomeSections.tsx";

const assistant = { id: "a", name: "助手", duty: "测试", sprite: "hob", unread: 1, busy: false } as AssistantRowData;
const render = (a: AssistantRowData = assistant) => [renderToStaticMarkup(<Pin a={a} />), renderToStaticMarkup(<AssistantRow a={a} />)];

describe("首页头像状态", () => {
  beforeEach(() => {
    state.assistants = [assistant];
    state.assistantTopics = [];
    state.jobs = { done: { assistantId: "a", status: "done", endedAt: "2026-01-02" } };
    state.approvals = {};
    state.delegations = {};
  });

  it("最近结束的任务完成且有未读时：列表行显示 SVG 对勾，置顶头像只留数字", () => {
    const [pin, row] = render();
    expect(pin).not.toContain("av-mark present");
    expect(pin).toContain("条未读");
    expect(row).toMatch(/class="av-mark present done" aria-label="已完成，未读"[^>]*><span[^>]*><svg[^>]*><path/);
  });

  it("上次看过之前就结束的任务不挂标记，也没有数字角标", () => {
    state.jobs = { old: { assistantId: "a", status: "stuck", endedAt: "2026-01-02T01:00:00Z" } };
    const [pin] = render({ ...assistant, readAt: "2026-01-02T02:00:00Z" });
    expect(pin).not.toContain("av-mark present");
    expect(pin).not.toContain('class="badge"');
  });

  it("没有任务结束、只有新消息时也显示未读条数，看过就没有", () => {
    state.jobs = {};
    for (const html of render({ ...assistant, unread: 3 })) {
      expect(html).not.toContain("av-mark present");
      expect(html).toContain('aria-label="3 条未读">3<');
    }
    for (const html of render({ ...assistant, unread: 0 })) expect(html).not.toContain("条未读");
  });

  it("未读清零后不显示完成状态", () => {
    for (const html of render({ ...assistant, unread: 0 })) expect(html).not.toContain("av-mark present done");
  });

  it("忙碌时优先显示 busy", () => {
    const busy = { ...assistant, busy: true };
    state.assistants = [busy];
    const [pin, row] = render(busy);
    for (const html of [pin, row]) {
      expect(html).toContain('class="av-mark present busy"');
      expect(html).not.toContain('class="av-mark present done"');
    }
    expect(pin).not.toContain('class="badge"');
  });

  it("忙碌标记是三个独立的点，供依次跳动的动画使用", () => {
    const busy = { ...assistant, busy: true };
    state.assistants = [busy];
    for (const html of render(busy)) {
      const icon = html.slice(html.indexOf('class="av-mark present busy"'));
      expect(icon.match(/class="av-dot"/g)).toHaveLength(3);
    }
  });

  it("以最近结束任务为准，受阻优先于忙碌", () => {
    state.jobs.failed = { assistantId: "a", status: "failed", endedAt: "2026-01-03" };
    const busy = { ...assistant, busy: true };
    state.assistants = [busy];
    for (const html of render(busy)) expect(html).toContain('class="av-mark present stuck"');
  });

  it("任务提了问在等助手回，不算等你处理，算在办", () => {
    state.jobs.asking = { assistantId: "a", status: "waiting" };
    for (const html of render(assistant)) {
      expect(html).not.toContain('class="av-mark present ask"');
      expect(html).toContain('class="av-mark present busy"');
    }
  });

  it("转交出去的活还在对方那儿跑时，自己的头像不转圈", () => {
    state.jobs = {};
    state.delegations = { dg: { from: "a", to: "b", status: "running" } };
    for (const html of render()) {
      expect(html).not.toContain('class="av-mark present busy"');
      expect(html).not.toContain('class="av-mark present done"');
    }
  });

  it("自己转交的活干完且有未读时，列表行显示对勾", () => {
    state.jobs = {};
    state.delegations = { dg: { from: "a", to: "b", status: "done", endedAt: "2026-01-05" } };
    expect(render()[1]).toContain('class="av-mark present done"');
  });

  it("转交被退回或中断时显示受阻", () => {
    state.jobs = {};
    state.delegations = { dg: { from: "a", to: "b", status: "returned", endedAt: "2026-01-05" } };
    for (const html of render()) expect(html).toContain('class="av-mark present stuck"');
  });

  it("待确认优先于受阻和忙碌", () => {
    state.jobs.failed = { assistantId: "a", status: "stuck", endedAt: "2026-01-03" };
    state.approvals.ask = { assistantId: "a", status: "pending" };
    const busy = { ...assistant, busy: true };
    state.assistants = [busy];
    for (const html of render(busy)) expect(html).toContain('class="av-mark present ask"');
  });

  it("群里受阻的任务不串到个人助手头像上", () => {
    state.jobs = { groupStuck: { assistantId: "a", groupId: "g-team", status: "stuck", endedAt: "2026-01-05T10:00:00.000Z" } };
    for (const html of render({ ...assistant, unread: 2, readAt: "2026-01-05T09:00:00.000Z" })) {
      expect(html).not.toContain("av-mark present");
    }
  });

  it("多话题助手：话题内已看过的受阻任务不会因任意话题新回复再次亮红叹号", () => {
    const multi: AssistantRowData = {
      ...assistant,
      id: "planner",
      topics: { enabledAt: "2026-01-01T00:00:00.000Z" },
      readAt: "2026-01-01T08:00:00.000Z", // 主对话很久以前看过
      mainUnread: 0,
      unread: 1,
    };
    state.assistants = [multi];
    state.assistantTopics = [
      {
        id: "tp-a",
        assistantId: "planner",
        name: "搬家比价",
        createdAt: "2026-01-02T00:00:00.000Z",
        createdBy: "user",
        unread: 1,
        readAt: "2026-01-05T10:05:00.000Z",
        busy: false,
      },
      {
        id: "tp-b",
        assistantId: "planner",
        name: "报税核对",
        createdAt: "2026-01-02T00:00:00.000Z",
        createdBy: "user",
        unread: 0,
        readAt: "2026-01-05T09:00:00.000Z",
        busy: false,
      },
    ];
    state.jobs = {
      oldStuck: { assistantId: "planner", topicId: "tp-a", status: "stuck", endedAt: "2026-01-05T10:00:00.000Z" },
    };

    // 话题 A 本身有新回复：旧受阻任务早于 topicA.readAt，不亮红 !
    for (const html of render(multi)) expect(html).not.toContain("av-mark present");

    // 换作话题 B 来新回复：同样不亮红 !
    state.assistantTopics[0]!.unread = 0;
    state.assistantTopics[1]!.unread = 1;
    for (const html of render(multi)) expect(html).not.toContain("av-mark present");
  });

  it("多话题助手：话题内未看受阻亮红叹号，跨话题汇总 stuck 优先于 done，已看受阻不压过另一话题未看完成", () => {
    const multi: AssistantRowData = {
      ...assistant,
      id: "planner",
      topics: { enabledAt: "2026-01-01T00:00:00.000Z" },
      readAt: "2026-01-01T08:00:00.000Z",
      mainUnread: 0,
      unread: 2,
    };
    state.assistants = [multi];
    state.assistantTopics = [
      {
        id: "tp-a",
        assistantId: "planner",
        name: "采购比价",
        createdAt: "2026-01-02T00:00:00.000Z",
        createdBy: "user",
        unread: 1,
        readAt: "2026-01-05T09:00:00.000Z",
        busy: false,
      },
      {
        id: "tp-b",
        assistantId: "planner",
        name: "行程整理",
        createdAt: "2026-01-02T00:00:00.000Z",
        createdBy: "user",
        unread: 1,
        readAt: "2026-01-05T09:00:00.000Z",
        busy: false,
      },
    ];
    state.jobs = {
      stuckA: { assistantId: "planner", topicId: "tp-a", status: "stuck", endedAt: "2026-01-05T10:00:00.000Z" },
      doneB: { assistantId: "planner", topicId: "tp-b", status: "done", endedAt: "2026-01-05T10:10:00.000Z" },
    };

    // 话题 A 未看 stuck + 话题 B 未看 done -> stuck 优先
    for (const html of render(multi)) expect(html).toContain('class="av-mark present stuck"');

    // 看完话题 A（unread 归零、readAt 推进），话题 B 仍有未看 done -> 退为绿色对勾
    state.assistantTopics[0] = { ...state.assistantTopics[0]!, unread: 0, readAt: "2026-01-05T10:05:00.000Z" };
    const [pin, row] = render({ ...multi, unread: 1 });
    expect(pin).not.toContain("av-mark present");
    expect(row).toContain('class="av-mark present done"');
    expect(row).not.toContain('class="av-mark present stuck"');

    // 话题 B 也看完 -> 标记消失
    state.assistantTopics[1] = { ...state.assistantTopics[1]!, unread: 0, readAt: "2026-01-05T10:15:00.000Z" };
    for (const html of render({ ...multi, unread: 0 })) expect(html).not.toContain("av-mark present");
  });

  it("多话题助手：转交按 fromTopicId 隔离，不串主对话或别的话题", () => {
    const multi: AssistantRowData = {
      ...assistant,
      id: "planner",
      topics: { enabledAt: "2026-01-01T00:00:00.000Z" },
      readAt: "2026-01-01T08:00:00.000Z",
      mainUnread: 1,
      unread: 1,
    };
    state.assistants = [multi];
    state.jobs = {};
    state.assistantTopics = [
      {
        id: "tp-a",
        assistantId: "planner",
        name: "租房合同",
        createdAt: "2026-01-02T00:00:00.000Z",
        createdBy: "user",
        unread: 0,
        readAt: "2026-01-05T10:05:00.000Z",
        busy: false,
      },
      {
        id: "tp-b",
        assistantId: "planner",
        name: "体检预约",
        createdAt: "2026-01-02T00:00:00.000Z",
        createdBy: "user",
        unread: 1,
        readAt: "2026-01-05T09:00:00.000Z",
        busy: false,
      },
    ];
    state.delegations = {
      dgA: { from: "planner", to: "other", fromTopicId: "tp-a", status: "returned", endedAt: "2026-01-05T10:00:00.000Z" },
    };

    // 主对话和话题 B 有未读，但退回转交属于已看的话题 A -> 不挂红 !
    for (const html of render({ ...multi, unread: 2 })) expect(html).not.toContain("av-mark present");

    // 话题 A 本身有未读且 readAt 早于转交结束 -> 挂红 !
    state.assistantTopics[0] = { ...state.assistantTopics[0]!, unread: 1, readAt: "2026-01-05T09:00:00.000Z" };
    for (const html of render({ ...multi, unread: 3 })) expect(html).toContain('class="av-mark present stuck"');
  });
});
