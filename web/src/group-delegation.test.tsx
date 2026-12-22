import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { conversations, sessionEndedMark } from "./home.ts";
import type { AssistantSummary, Delegation, GroupSummary } from "../../shared/types.ts";

const assistants: AssistantSummary[] = [
  { id: "po", name: "产品负责人", duty: "统筹", sprite: "po", primary: false, pinned: false, hidden: false, notify: true, createdAt: "2026-12-01T00:00:00Z", unread: 0, busy: false },
  { id: "legal", name: "法务", duty: "合同", sprite: "legal", primary: false, pinned: false, hidden: false, notify: true, createdAt: "2026-12-01T00:00:00Z", unread: 0, busy: false },
];

const groups: GroupSummary[] = [
  { id: "g-1", name: "产品群", purpose: "交付", ownerId: "po", members: ["po"], createdAt: "2026-12-01T00:00:00Z", unread: 0, busy: [] },
  { id: "g-t1", parentId: "g-1", name: "合同评审", purpose: "交付", ownerId: "po", members: ["po"], createdAt: "2026-12-01T00:01:00Z", unread: 0, busy: [] },
];

const mockState = vi.hoisted(() => ({
  sel: "po" as string | null,
  gsel: "g-t1" as string | null,
  tsel: null as string | null,
  panelStack: [] as any[],
  nowWide: false,
  assistants: [
    { id: "po", name: "产品负责人", duty: "统筹", sprite: "po", primary: false, knowledge: [], busy: false } as any,
    { id: "legal", name: "法务", duty: "合同", sprite: "legal", primary: false, knowledge: [], busy: false } as any,
  ],
  assistantTopics: [] as any[],
  groups: [
    { id: "g-1", name: "产品群", purpose: "交付", ownerId: "po", members: ["po"], createdAt: "2026-12-01T00:00:00Z", unread: 0, busy: [] },
    { id: "g-t1", parentId: "g-1", name: "合同评审", purpose: "交付", ownerId: "po", members: ["po"], createdAt: "2026-12-01T00:01:00Z", unread: 0, busy: [] },
  ] as GroupSummary[],
  profiles: {} as Record<string, any>,
  groupProfiles: {} as Record<string, any>,
  jobs: {} as Record<string, any>,
  approvals: {} as Record<string, any>,
  routines: [] as any[],
  delegations: {
    "dg-g": { id: "dg-g", from: "po", to: "legal", fromGroupId: "g-t1", text: "审协议", createdAt: "2026-12-22T01:00:00Z", status: "running", jobIds: [] },
    "dg-1v1": { id: "dg-1v1", from: "po", to: "legal", text: "单聊转交", createdAt: "2026-12-22T01:00:00Z", status: "running", jobIds: [] },
  } as Record<string, Delegation>,
  assistantSkills: {} as Record<string, any>,
  sidebarJobs: {} as Record<string, any>,
  sidebarFiles: {} as Record<string, any>,
  knowledge: { collections: [], collectionsLoaded: true, loading: false, error: null },
  desktop: { profiles: {}, screens: [], users: {} } as any,
  settings: {
    settings: {
      general: { timezone: "Asia/Shanghai" },
      models: { roster: [], conversation: { ref: "", thinking: "off" }, work: { ref: "", thinking: "off" } },
      image: { source: "off" },
      providers: [],
    },
  },
}));

vi.mock("./store.ts", () => ({
  useApp: () => mockState,
  openAssistantPanel: vi.fn(),
  openGroupSettings: vi.fn(),
  openMemberPanel: vi.fn(),
  archiveGroup: vi.fn(),
  archiveAssistant: vi.fn(),
  patchGroup: vi.fn(async () => null),
  patchAssistant: vi.fn(async () => null),
  patchGroupMemberModels: vi.fn(async () => null),
  resetGroupRule: vi.fn(async () => null),
  loadModels: vi.fn(async () => ({ models: [], updatedAt: null, error: null })),
  loadPlugins: vi.fn(async () => undefined),
  loadGroupProfile: vi.fn(async () => undefined),
  loadProfile: vi.fn(async () => undefined),
  loadAssistantSkills: vi.fn(async () => undefined),
  loadKnowledge: vi.fn(async () => undefined),
  loadSidebarCollections: vi.fn(async () => undefined),
  loadSidebarJobs: vi.fn(async () => undefined),
  loadSidebarFiles: vi.fn(async () => undefined),
  collapsePanel: vi.fn(),
  openNewRoutine: vi.fn(),
  openJob: vi.fn(),
  openJobs: vi.fn(),
  openSidebarPage: vi.fn(),
  openFilePreview: vi.fn(),
  openKnowledge: vi.fn(),
  openSettingsSection: vi.fn(),
  focusComposer: vi.fn(),
  jumpToDelegation: vi.fn(),
  setNotice: vi.fn(),
  addRule: vi.fn(async () => null),
  updateRule: vi.fn(async () => null),
  deleteRule: vi.fn(async () => undefined),
  runRoutine: vi.fn(),
  saveRoutine: vi.fn(),
  showNowWide: vi.fn(),
  setNowWide: vi.fn(),
  toggleNowWide: vi.fn(),
  panelLogin: () => null,
  finishLoginDesktop: vi.fn(),
  closeLoginDesktop: vi.fn(),
  closeTopic: vi.fn(async () => null),
  reopenTopic: vi.fn(async () => null),
}));
vi.mock("./desktop-screens.ts", () => ({ useDesktopScreens: () => mockState.desktop }));
vi.mock("./components/PanelHead.tsx", () => ({
  PanelHead: ({ title, children }: { title?: React.ReactNode; children?: React.ReactNode }) => <header>{title}{children}</header>,
  CollapsePanelButton: () => <button title="收起右栏" />,
}));
vi.mock("./components/use-menu.ts", () => ({ useMenu: () => ({ menu: null, box: { current: null }, toggle: vi.fn(), close: vi.fn() }) }));
vi.mock("./sprites.tsx", () => ({ Avatar: () => <span>头像</span> }));

import { Panel } from "./components/Panel.tsx";

describe("群转交与话题互转前端逻辑", () => {
  it("conversations 将带 waiting 群转交的群标为 waiting，sessionEndedMark 忽略群转交", () => {
    const delegations: Record<string, Delegation> = {
      "dg-group-wait": {
        id: "dg-group-wait",
        from: "po",
        to: "legal",
        fromGroupId: "g-t1",
        text: "审协议",
        createdAt: "2026-12-22T01:00:00Z",
        status: "waiting",
        jobIds: [],
      },
      "dg-group-done": {
        id: "dg-group-done",
        from: "po",
        to: "legal",
        fromGroupId: "g-t1",
        text: "已完成的群转交",
        createdAt: "2026-12-22T01:00:00Z",
        endedAt: "2026-12-22T02:00:00Z",
        status: "stuck",
        jobIds: [],
      },
    };
    const rows = conversations(assistants, groups, {}, {}, [], delegations);
    const groupRow = rows.find((row) => row.kind === "group" && row.id === "g-1");
    expect(groupRow?.kind === "group" && groupRow.g.waiting).toBe(true);
    expect(sessionEndedMark("po", undefined, undefined, [], Object.values(delegations))).toBeUndefined();
  });

  it("GroupPanel 展示群对外转交并隔离单聊；AssistantPanel 不展示群转交", () => {
    mockState.gsel = "g-t1";
    mockState.sel = "po";
    const groupHtml = renderToStaticMarkup(<Panel mobile={false} />);
    expect(groupHtml).toContain("sidebar-delegation");
    expect(groupHtml).toContain("法务");
    expect(groupHtml.match(/sidebar-delegation/g)?.length).toBe(1);

    // 综合右栏也展示子话题的进行中对外转交，并带上话题前缀
    mockState.gsel = "g-1";
    const parentHtml = renderToStaticMarkup(<Panel mobile={false} />);
    expect(parentHtml).toContain("sidebar-delegation");
    expect(parentHtml).toContain("合同评审");
    expect(parentHtml).toContain("法务");

    mockState.gsel = null;
    mockState.sel = "po";
    const assistantHtml = renderToStaticMarkup(<Panel mobile={false} />);
    expect(assistantHtml.match(/sidebar-delegation/g)?.length).toBe(1);
    expect(assistantHtml).toContain("法务");
  });
});
