import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AssistantSummary,
  AssistantTopicSummary,
  ChannelLineView,
  ChannelPlatformView,
  ChannelsView,
  GroupSummary,
  OwnerNodeRef,
} from "../../../shared/types.ts";
import { ApiError } from "../api.ts";

const PLATFORMS: ChannelPlatformView[] = [
  {
    id: "telegram",
    name: "Telegram",
    config: [{ key: "token", title: "机器人令牌", sensitive: true, required: true }],
  },
  {
    id: "feishu",
    name: "飞书",
    config: [
      { key: "appId", title: "App ID", required: true },
      { key: "appSecret", title: "App Secret", sensitive: true, required: true },
    ],
  },
  {
    id: "discord",
    name: "Discord",
    config: [{ key: "token", title: "机器人令牌", sensitive: true, required: true }],
  },
];

function makeLine(overrides: Partial<ChannelLineView> & { id: string; platform: string }): ChannelLineView {
  return {
    config: {},
    secrets: { token: true },
    createdAt: "2026-12-15T00:00:00Z",
    status: { state: "online" },
    ...overrides,
  };
}

const mockStore = vi.hoisted(() => {
  const state: {
    channels: ChannelsView | null;
    channelsError: string | null;
    assistants: AssistantSummary[];
    assistantTopics: AssistantTopicSummary[];
    groups: GroupSummary[];
  } = {
    channels: null,
    channelsError: null,
    assistants: [],
    assistantTopics: [],
    groups: [],
  };
  return {
    state,
    bindChannel: vi.fn(async (_id: string, _node: OwnerNodeRef | null, _takeover?: boolean) => ({ line: state.channels!.lines[0] })),
    setNotice: vi.fn(),
  };
});

vi.mock("../store.ts", () => ({
  useApp: () => mockStore.state,
  useAppSelect: (pick: (s: unknown) => unknown) => pick(mockStore.state),
  bindChannel: (id: string, node: OwnerNodeRef | null, takeover?: boolean) => mockStore.bindChannel(id, node, takeover),
  setNotice: (msg: string | null) => mockStore.setNotice(msg),
}));

import { ChannelRow } from "./ChannelRow.tsx";

class FakeNode {
  nodeType: number;
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  constructor(nodeType: number, doc: FakeDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = doc;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  appendChild(child: FakeNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as FakeElement;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeNode, ref: FakeNode | null) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as FakeElement;
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: FakeNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.childNodes = value ? [new FakeText(value, this.ownerDocument)] : [];
  }
  contains(node: FakeNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string, doc: FakeDocument) {
    super(3, doc);
    this.data = data;
  }
  get nodeValue() { return this.data; }
  set nodeValue(v: string) { this.data = v; }
  override get textContent() { return this.data; }
  override set textContent(v: string) { this.data = v; }
}

class FakeElement extends FakeNode {
  tagName: string;
  attributes = new Map<string, string>();
  listeners = new Map<string, Set<(e: unknown) => void>>();
  style: Record<string, string> = {};
  disabled = false;
  clientLeft = 0;
  offsetWidth = 220;
  scrollHeight = 160;
  constructor(tag: string, doc: FakeDocument) {
    super(1, doc);
    this.tagName = tag.toUpperCase();
  }
  get nodeName() { return this.tagName; }
  get className() { return this.attributes.get("class") ?? ""; }
  set className(v: string) { this.attributes.set("class", v); }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === "disabled") this.disabled = true;
  }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event: { type: string; bubbles?: boolean; target?: unknown; currentTarget?: unknown; defaultPrevented?: boolean; preventDefault?: () => void; stopPropagation?: () => void }) {
    const ev = {
      ...event,
      target: event.target ?? this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    };
    let cur: FakeNode | null = this;
    while (cur) {
      ev.currentTarget = cur;
      const set = cur instanceof FakeElement ? cur.listeners.get(ev.type) : cur instanceof FakeDocument ? cur.listeners.get(ev.type) : undefined;
      if (set) for (const fn of [...set]) fn(ev);
      if (ev.bubbles === false) break;
      cur = cur.parentNode;
    }
    return !ev.defaultPrevented;
  }
  focus() {}
  getBoundingClientRect() {
    return { left: 100, right: 300, top: 100, bottom: 136, width: 200, height: 36 };
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (matchesSimple(child, selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimple(el: FakeElement, selector: string): boolean {
  if (selector.startsWith("[") && selector.endsWith("]")) {
    const inner = selector.slice(1, -1);
    const eq = inner.indexOf("=");
    if (eq < 0) return el.attributes.has(inner);
    const k = inner.slice(0, eq);
    const v = inner.slice(eq + 1).replace(/^"|"$/g, "");
    return el.getAttribute(k) === v;
  }
  if (selector.startsWith(".")) return el.className.split(/\s+/).includes(selector.slice(1));
  return el.tagName === selector.toUpperCase();
}

class FakeDocument extends FakeNode {
  defaultView: Record<string, unknown> = {};
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  listeners = new Map<string, Set<(e: unknown) => void>>();
  constructor() {
    super(9, null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string) { return new FakeElement(tag, this); }
  createElementNS(_ns: string, tag: string) { return new FakeElement(tag, this); }
  createTextNode(text: string) { return new FakeText(text, this); }
  createComment(_text: string) { return new FakeNode(8, this); }
  addEventListener(type: string, fn: (e: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  querySelectorAll(selector: string) { return this.documentElement.querySelectorAll(selector); }
  querySelector(selector: string) { return this.documentElement.querySelector(selector); }
}

let doc: FakeDocument;
let root: Root | null = null;

async function mount(node: OwnerNodeRef) {
  const { createRoot } = await import("react-dom/client");
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  root = createRoot(container as unknown as Element);
  await act(async () => {
    root!.render(createElement(ChannelRow, { node }));
  });
  return container;
}

beforeEach(() => {
  doc = new FakeDocument();
  const fakeWindow = {
    document: doc,
    innerWidth: 1440,
    innerHeight: 900,
    navigator: { userAgent: "node" },
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLIFrameElement: class {},
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: () => ({ paddingLeft: "8px" }),
  };
  doc.defaultView = fakeWindow;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => setTimeout(() => fn(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("HTMLInputElement", FakeElement);
  vi.stubGlobal("HTMLIFrameElement", fakeWindow.HTMLIFrameElement);
  vi.stubGlobal("getComputedStyle", fakeWindow.getComputedStyle);
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  mockStore.bindChannel.mockReset();
  mockStore.setNotice.mockClear();

  mockStore.state.assistants = [
    { id: "hob", name: "小助", duty: "日常协作", sprite: "hob", primary: true, knowledge: [], busy: false, unread: 0, pinned: false, hidden: false, notify: false, createdAt: "2026-12-01T00:00:00Z" },
    { id: "ops", name: "运维助手", duty: "巡检", sprite: "ops", primary: false, knowledge: [], busy: false, unread: 0, pinned: false, hidden: false, notify: false, topics: { enabledAt: "2026-12-02T00:00:00Z" }, createdAt: "2026-12-01T00:00:00Z" },
  ];
  mockStore.state.assistantTopics = [
    { id: "at-1", assistantId: "ops", name: "发布巡检", busy: false, unread: 0, createdAt: "2026-12-03T00:00:00Z", createdBy: "user" },
  ];
  mockStore.state.groups = [
    { id: "g-1", name: "研发群", purpose: "开发协同", ownerId: "hob", members: ["hob", "ops"], busy: [], unread: 0, createdAt: "2026-12-01T00:00:00Z" },
    { id: "gt-1", parentId: "g-1", name: "架构评审", purpose: "", ownerId: "hob", members: ["hob", "ops"], busy: [], unread: 0, createdAt: "2026-12-02T00:00:00Z" },
  ];
  mockStore.state.channels = {
    publicUrl: "https://hob.example.com",
    platforms: PLATFORMS,
    lines: [
      makeLine({
        id: "ln-tg-ops",
        platform: "telegram",
        botName: "@ops_relay_bot",
        owner: { userId: "1001", name: "Alex", chatId: "1001" },
        node: { kind: "assistant", assistantId: "ops" },
      }),
      makeLine({
        id: "ln-fs-free",
        platform: "feishu",
        botName: "研发通知机器人",
        owner: { userId: "ou_1", name: "Alex", chatId: "oc_1" },
      }),
      makeLine({
        id: "ln-dc-free",
        platform: "discord",
        botName: "TeamBot",
        owner: { userId: "dc_1", name: "Alex", chatId: "dm_1" },
      }),
    ],
  };
});

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount(); });
    root = null;
  }
  vi.unstubAllGlobals();
  delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
});

describe("ChannelRow", () => {
  it("没有线路时不显示渠道行", async () => {
    mockStore.state.channels!.lines = [];
    const container = await mount({ kind: "assistant", assistantId: "hob" });
    expect(container.querySelector(".sidebar-channel-row")).toBeNull();
  });

  it("没接线路：下拉里只有空着的线路", async () => {
    const container = await mount({ kind: "assistant", assistantId: "hob" });
    expect(container.textContent).toContain("渠道");
    expect(container.textContent).toContain("未连接线路");
    expect(container.querySelector(".locked")).toBeNull();

    const trigger = container.querySelector('[aria-haspopup="listbox"]')!;
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger.dispatchEvent({ type: "click", bubbles: true });
    });

    const options = doc.querySelectorAll('[role="option"]').map((el) => el.textContent);
    expect(options[0]).toBe("未连接线路");
    expect(options.some((text) => text.includes("研发通知机器人"))).toBe(true);
    expect(options.some((text) => text.includes("TeamBot"))).toBe(true);
    // 已绑在运维助手上的线路不出现在未绑定列表里
    expect(options.some((text) => text.includes("@ops_relay_bot"))).toBe(false);
  });

  it("接了线路：显示线路名，选「未连接」就解开", async () => {
    mockStore.bindChannel.mockResolvedValue({ line: mockStore.state.channels!.lines[0] });
    const container = await mount({ kind: "assistant", assistantId: "ops" });
    expect(container.textContent).toContain("渠道");
    expect(container.textContent).toContain("@ops_relay_bot");

    const trigger = container.querySelector('[aria-haspopup="listbox"]')!;
    await act(async () => {
      trigger.dispatchEvent({ type: "click", bubbles: true });
    });

    const optionEls = doc.querySelectorAll('[role="option"]');
    expect(optionEls.map((el) => el.textContent).some((text) => text.includes("@ops_relay_bot"))).toBe(true);
    const unbindOpt = optionEls.find((el) => el.textContent === "未连接线路")!;
    await act(async () => {
      unbindOpt.dispatchEvent({ type: "click", bubbles: true });
    });

    expect(mockStore.bindChannel).toHaveBeenCalledWith("ln-tg-ops", null, false);
  });

  it("上级接了线路：话题写着跟谁走，不能选", () => {
    const topicHtml = renderToStaticMarkup(
      createElement(ChannelRow, { node: { kind: "assistantTopic", assistantId: "ops", topicId: "at-1" } }),
    );
    expect(topicHtml).toContain("渠道");
    expect(topicHtml).toContain("跟随「运维助手」");
    expect(topicHtml).toContain('aria-disabled="true"');
    expect(topicHtml).not.toContain('aria-haspopup="listbox"');

    // 群绑定后，群话题也跟随群并锁住
    mockStore.state.channels!.lines[1].node = { kind: "group", groupId: "g-1" };
    const groupTopicHtml = renderToStaticMarkup(
      createElement(ChannelRow, { node: { kind: "groupTopic", topicId: "gt-1" } }),
    );
    expect(groupTopicHtml).toContain("跟随「研发群」");
    expect(groupTopicHtml).toContain('aria-disabled="true"');
    expect(groupTopicHtml).not.toContain('aria-haspopup="listbox"');
  });

  it("下面的话题接着别的线路：先问一句，确定了才接管", async () => {
    // 第一次不带 takeover 返回 409 + takeover 列表；第二次带 takeover=true 成功
    mockStore.bindChannel
      .mockRejectedValueOnce(
        new ApiError(409, "绑定后会接管 1 个话题", {
          takeover: [
            {
              node: { kind: "groupTopic", topicId: "gt-1" },
              topicId: "gt-1",
              name: "架构评审",
              lineId: "ln-dc-free",
              platform: "discord",
              botName: "TeamBot",
            },
          ],
        }),
      )
      .mockResolvedValueOnce({ line: mockStore.state.channels!.lines[1] });

    const container = await mount({ kind: "group", groupId: "g-1" });
    const trigger = container.querySelector('[aria-haspopup="listbox"]')!;
    await act(async () => {
      trigger.dispatchEvent({ type: "click", bubbles: true });
    });

    const feishuOpt = doc.querySelectorAll('[role="option"]').find((el) => el.textContent.includes("研发通知机器人"))!;
    await act(async () => {
      feishuOpt.dispatchEvent({ type: "click", bubbles: true });
    });

    expect(mockStore.bindChannel).toHaveBeenCalledTimes(1);
    expect(mockStore.bindChannel).toHaveBeenNthCalledWith(1, "ln-fs-free", { kind: "group", groupId: "g-1" }, false);

    const dialog = doc.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog!.textContent).toContain("以下话题已单独连接其他线路，确定后将改为跟随「研发群」");
    expect(dialog!.textContent).toContain("架构评审");
    expect(dialog!.textContent).toContain("TeamBot");

    const form = dialog!.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent({ type: "submit", bubbles: true });
    });

    expect(mockStore.bindChannel).toHaveBeenCalledTimes(2);
    expect(mockStore.bindChannel).toHaveBeenNthCalledWith(2, "ln-fs-free", { kind: "group", groupId: "g-1" }, true);
    expect(doc.querySelector('[role="dialog"]')).toBeNull();
  });
});
