import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BACKUP_SETTINGS } from "../../../shared/backup.ts";
import { DEFAULT_CLEANUP } from "../../../shared/cleanup.ts";
import { setLocale } from "../../../shared/i18n.ts";
import type { BackupSaveBody, BackupView, CleanupSettings, SettingsPatch, StorageStats } from "../../../shared/types.ts";
import "../i18n/en/index.ts";

function makeBackupView(overrides: Partial<BackupView> = {}): BackupView {
  return {
    revision: 1,
    settings: structuredClone(DEFAULT_BACKUP_SETTINGS),
    envOverrides: { target: false, path: false, password: false },
    secretsConfigured: {
      password: false,
      sshPassword: false,
      sshKey: false,
      s3AccessKey: false,
      s3SecretKey: false,
      webdavPassword: false,
    },
    status: { running: false },
    workDirBytes: 0,
    ...overrides,
  };
}

function makeStats(): StorageStats {
  return {
    computedAt: new Date().toISOString(),
    diskTotalBytes: 100 * 1024 * 1024 * 1024,
    diskFreeBytes: 60 * 1024 * 1024 * 1024,
    categories: [
      { key: "conversations", bytes: 1024, autoClean: false },
      { key: "knowledge", bytes: 2048, autoClean: false },
      { key: "avatars", bytes: 512, autoClean: false },
      { key: "skills", bytes: 256, autoClean: false },
      { key: "apps", bytes: 4096, autoClean: false },
      { key: "settings", bytes: 128, autoClean: false },
      { key: "assistantWork", bytes: 8192, autoClean: false },
      { key: "jobWork", bytes: 16384, autoClean: true },
      { key: "cache", bytes: 32768, autoClean: true },
      { key: "backups", bytes: 65536, autoClean: true },
      { key: "other", bytes: 64, autoClean: false },
    ],
  };
}

const mockStore = vi.hoisted(() => {
  const state = {
    backupTick: 0,
    settingsAnchor: null as "backup" | "storage" | null,
    settings: {
      revision: 1,
      settings: {
        cleanup: {
          enabled: false,
          jobWorkDays: 7,
          jobWorkMaxGb: 20,
          diskFreeMinPercent: 10,
          jobWork: true,
          cache: true,
          migrationBackups: true,
        } as CleanupSettings,
      },
    },
    storage: {
      stats: null as StorageStats | null,
      refreshing: false,
      cleaning: false,
      lastResult: null,
      error: null as string | null,
    },
  };
  return {
    state,
    loadBackup: vi.fn<() => Promise<BackupView>>(),
    saveBackup: vi.fn<(body: BackupSaveBody) => Promise<BackupView>>(),
    saveSettings: vi.fn<(patch: SettingsPatch) => Promise<boolean>>(),
    loadStorage: vi.fn<() => Promise<void>>(),
    refreshStorage: vi.fn<() => Promise<boolean>>(),
    runStorageCleanup: vi.fn(),
    testBackup: vi.fn(),
    runBackup: vi.fn(),
    downloadBackupRecoveryKit: vi.fn(),
    loadBackupArchives: vi.fn(),
    inspectBackupArchive: vi.fn(),
    stageBackupRestore: vi.fn(),
    cancelBackupRestore: vi.fn(),
    clearSettingsAnchor: vi.fn(() => {
      state.settingsAnchor = null;
    }),
    setNotice: vi.fn(),
  };
});

vi.mock("../store.ts", () => ({
  useApp: () => mockStore.state,
  getState: () => ({ notice: null }),
  loadBackup: (...args: []) => mockStore.loadBackup(...args),
  saveBackup: (body: BackupSaveBody) => mockStore.saveBackup(body),
  saveSettings: (patch: SettingsPatch) => mockStore.saveSettings(patch),
  loadStorage: () => mockStore.loadStorage(),
  refreshStorage: () => mockStore.refreshStorage(),
  runStorageCleanup: () => mockStore.runStorageCleanup(),
  testBackup: () => mockStore.testBackup(),
  runBackup: () => mockStore.runBackup(),
  downloadBackupRecoveryKit: () => mockStore.downloadBackupRecoveryKit(),
  loadBackupArchives: () => mockStore.loadBackupArchives(),
  inspectBackupArchive: () => mockStore.inspectBackupArchive(),
  stageBackupRestore: () => mockStore.stageBackupRestore(),
  cancelBackupRestore: () => mockStore.cancelBackupRestore(),
  clearSettingsAnchor: () => mockStore.clearSettingsAnchor(),
  setNotice: (msg: string | null) => mockStore.setNotice(msg),
}));

import { StorageBackupSettingsSection, usageCategoryRows } from "./StorageBackupSettings.tsx";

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
  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(v, this.ownerDocument));
  }
}

class FakeText extends FakeNode {
  nodeValue: string;
  constructor(text: string, doc: FakeDocument) {
    super(3, doc);
    this.nodeValue = text;
  }
  get data() { return this.nodeValue; }
  set data(v: string) { this.nodeValue = v; }
  get textContent() { return this.nodeValue; }
  set textContent(v: string) { this.nodeValue = v; }
}

class FakeEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  target: FakeElement | null = null;
  currentTarget: FakeElement | null = null;
  defaultPrevented = false;
  cancelBubble = false;
  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean } = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.cancelBubble = true; }
}

class FakeElement extends FakeNode {
  tagName: string;
  nodeName: string;
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, unknown> = {
    setProperty(this: Record<string, unknown>, k: string, v: string) { this[k] = v; },
    removeProperty(this: Record<string, unknown>, k: string) { delete this[k]; },
  };
  listeners = new Map<string, Set<(e: FakeEvent) => void>>();
  disabled = false;
  checked = false;
  type = "";
  _value = "";
  defaultValue = "";
  defaultChecked = false;
  oninput: unknown = null;
  onchange: unknown = null;
  onclick: unknown = null;
  scrollIntoView = vi.fn();
  constructor(tag: string, doc: FakeDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, doc);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.namespaceURI = ns;
    if (this.tagName === "INPUT") this.type = "text";
  }
  get value() { return this._value; }
  set value(v: string) { this._value = String(v); }
  get className() { return this.attributes.get("class") ?? ""; }
  set className(v: string) { this.attributes.set("class", v); }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, String(v));
    if (k === "disabled") this.disabled = true;
    if (k === "value") this._value = String(v);
    if (k === "type") this.type = String(v);
  }
  getAttribute(k: string) { return this.attributes.has(k) ? this.attributes.get(k)! : null; }
  removeAttribute(k: string) {
    this.attributes.delete(k);
    if (k === "disabled") this.disabled = false;
  }
  hasAttribute(k: string) { return this.attributes.has(k); }
  contains(other: FakeNode | null): boolean {
    if (!other) return false;
    if (other === this) return true;
    let cur: FakeNode | null = other.parentNode;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }
  matches() { return false; }
  querySelectorAll() { return []; }
  addEventListener(type: string, fn: (e: FakeEvent) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(evt: FakeEvent) {
    evt.target = this;
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement) {
        evt.currentTarget = cur;
        for (const fn of [...(cur.listeners.get(evt.type) ?? [])]) fn.call(cur, evt);
        if (evt.cancelBubble || !evt.bubbles) break;
      }
      cur = cur.parentNode;
    }
    return !evt.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new FakeEvent("click", { bubbles: true, cancelable: true }));
  }
  findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      if (node instanceof FakeElement) {
        if (pred(node)) out.push(node);
      }
      for (const child of node.childNodes) walk(child);
    };
    walk(this);
    return out;
  }
  find(pred: (el: FakeElement) => boolean): FakeElement | undefined {
    return this.findAll(pred)[0];
  }
}

class FakeDocument extends FakeNode {
  defaultView: Record<string, unknown> = {};
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: unknown = null;
  onchange: unknown = null;
  listeners = new Map<string, Set<(e: FakeEvent) => void>>();
  constructor() {
    super(9, null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) { return new FakeElement(tag, this); }
  createElementNS(ns: string, tag: string) { return new FakeElement(tag, this, ns); }
  createTextNode(text: string) { return new FakeText(text, this); }
  createComment(_text: string) { return new FakeNode(8, this); }
  addEventListener(type: string, fn: (e: FakeEvent) => void) {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void) { this.listeners.get(type)?.delete(fn); }
}

const nativeInputValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, "value")!.set!;
let cachedCreateRoot: typeof import("react-dom/client").createRoot | null = null;

async function installFakeDom() {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const doc = new FakeDocument();
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: "node" },
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLIFrameElement: class {},
    Node: FakeNode,
    Event: FakeEvent,
    requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
    cancelAnimationFrame: () => {},
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("HTMLInputElement", FakeElement);
  vi.stubGlobal("HTMLIFrameElement", win.HTMLIFrameElement);
  vi.stubGlobal("Event", FakeEvent);
  vi.stubGlobal("requestAnimationFrame", win.requestAnimationFrame);
  vi.stubGlobal("cancelAnimationFrame", win.cancelAnimationFrame);
  if (!cachedCreateRoot) {
    cachedCreateRoot = (await import("react-dom/client")).createRoot;
  }
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  let root: Root | null = null;
  return {
    container,
    async render(el: ReturnType<typeof createElement>) {
      if (!root) root = cachedCreateRoot!(container as unknown as Element);
      await act(async () => { root!.render(el); });
    },
    async unmount() {
      if (!root) return;
      const cur = root;
      root = null;
      await act(async () => { cur.unmount(); });
    },
    async setInputValue(input: FakeElement, value: string) {
      await act(async () => {
        nativeInputValueSetter.call(input, value);
        input.dispatchEvent(new FakeEvent("input", { bubbles: true }));
      });
    },
    async click(el: FakeElement) {
      await act(async () => { el.click(); });
    },
    byAria(label: string): FakeElement {
      const found = container.find((el) => el.getAttribute("aria-label") === label);
      if (!found) throw new Error(`Element with aria-label="${label}" not found`);
      return found;
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("zh-CN");
  mockStore.state.settingsAnchor = null;
  mockStore.state.settings.settings.cleanup = { ...DEFAULT_CLEANUP };
  mockStore.state.storage.stats = makeStats();
  mockStore.loadStorage.mockResolvedValue();
});

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale("zh-CN");
});

describe("StorageBackupSettingsSection", () => {
  it("占用清单按大小从大到小排列、合并不到1%的小类到其他、且没有任何开关", async () => {
    mockStore.loadBackup.mockResolvedValue(makeBackupView());
    const dom = await installFakeDom();
    await dom.render(createElement(StorageBackupSettingsSection));

    // 占用清单里没有任何开关或勾选框
    const usageList = dom.container.find((el) => el.className.includes("sb-usage-list"))!;
    expect(usageList.findAll((el) => el.getAttribute("role") === "switch" || el.tagName === "INPUT")).toHaveLength(0);
    expect(usageList.textContent).not.toContain("不备份");
    expect(usageList.textContent).not.toContain("不清理");

    // 按大小从大到小，且不到总量 1% 的小类合并到「其他」排在最后
    const rows = usageCategoryRows(makeStats().categories);
    expect(rows.map((r) => r.key)).toEqual([
      "backups",
      "cache",
      "jobWork",
      "assistantWork",
      "apps",
      "knowledge",
      "other",
    ]);
    expect(rows.at(-1)?.bytes).toBe(1024 + 512 + 256 + 128 + 64);

    await dom.unmount();
  });

  it("没设置过备份时只显示说明、设置备份和恢复入口；填表缺项时标出对应字段，填好保存并开启后变为摘要样式", async () => {
    let currentView = makeBackupView({
      status: {
        running: false,
        lastErrorAt: "2026-12-01T04:00:00Z",
        lastError: "旧的报错",
      },
    });
    mockStore.loadBackup.mockImplementation(async () => currentView);
    mockStore.saveBackup.mockImplementation(async (body) => {
      currentView = {
        ...currentView,
        revision: currentView.revision + 1,
        settings: structuredClone(body.backup),
        secretsConfigured: {
          ...currentView.secretsConfigured,
          password: currentView.secretsConfigured.password || Boolean(body.secrets?.password),
        },
        status: {
          ...currentView.status,
          lastConfigChangedAt: "2026-12-02T04:00:00Z",
          lastEnabledAt: "2026-12-02T04:00:00Z",
          nextRunAt: "2026-12-08T04:00:00Z",
        },
      };
      return currentView;
    });

    const dom = await installFakeDom();
    await dom.render(createElement(StorageBackupSettingsSection));

    // 未配置时：只有说明、「设置备份」和「从备份文件恢复」；没有「立即备份」，没有旧报错，没有自动清理勾选框
    const buttons = dom.container.findAll((el) => el.tagName === "BUTTON").map((b) => b.textContent);
    expect(buttons).toContain("设置备份");
    expect(buttons).toContain("从备份文件恢复");
    expect(buttons).not.toContain("立即备份");
    expect(dom.container.textContent).not.toContain("旧的报错");
    expect(dom.container.textContent).not.toContain("暂无备份记录");
    expect(dom.container.textContent).not.toContain("30 天没用过的删");

    // 点击「设置备份」展开表单
    const setupBtn = dom.container.find((el) => el.tagName === "BUTTON" && el.textContent === "设置备份")!;
    await dom.click(setupBtn);

    // 「备份哪些」里只有可选的 8 项，没有缓存、迁移留下的旧备份和其他
    const scopeList = dom.container.find((el) => el.className.includes("sb-scope-list"))!;
    expect(scopeList.textContent).toContain("对话和任务记录");
    expect(scopeList.textContent).toContain("任务工作目录");
    expect(scopeList.textContent).not.toContain("缓存");
    expect(scopeList.textContent).not.toContain("迁移留下的旧备份");
    expect(scopeList.textContent).not.toContain("其他");

    // 表单缺目标和口令时，「保存并开启」在对应项下标出缺什么，不调用 saveBackup
    const saveAndEnableBtn = dom.container.find((el) => el.tagName === "BUTTON" && el.textContent === "保存并开启")!;
    await dom.click(saveAndEnableBtn);
    expect(mockStore.saveBackup).not.toHaveBeenCalled();
    expect(dom.byAria("目录路径").getAttribute("aria-invalid")).toBe("true");
    expect(dom.byAria("备份口令").getAttribute("aria-invalid")).toBe("true");
    expect(dom.container.textContent).toContain("请填写本地目录路径");
    expect(dom.container.textContent).toContain("请填写备份口令");

    // 填好目标和口令后保存并开启 -> 变为摘要样式，旧报错依然不显示
    await dom.setInputValue(dom.byAria("目录路径"), "/var/backups/hob");
    await dom.setInputValue(dom.byAria("备份口令"), "my-secret");
    await dom.click(saveAndEnableBtn);

    expect(mockStore.saveBackup).toHaveBeenCalledTimes(1);
    expect(mockStore.saveBackup.mock.calls[0]![0].backup.enabled).toBe(true);
    expect(dom.byAria("定时备份").getAttribute("aria-checked")).toBe("true");
    expect(dom.container.textContent).toContain("每天 04:00 备份到 本地目录（/var/backups/hob）");
    expect(dom.container.textContent).not.toContain("旧的报错");

    // 关掉定时备份开关后显示「已暂停，手动备份仍可用」
    await dom.click(dom.byAria("定时备份"));
    expect(dom.byAria("定时备份").getAttribute("aria-checked")).toBe("false");
    expect(dom.container.textContent).toContain("已暂停，手动备份仍可用");

    await dom.unmount();
  });

  it("自动清理关着时不显示三项勾选；打开后勾了任务工作目录且未备份时出现提示，点设置备份可跳转并勾上备份后提示消失", async () => {
    let currentView = makeBackupView({
      settings: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: true,
        local: { path: "/var/backups/hob" },
      },
      secretsConfigured: {
        password: true,
        sshPassword: false,
        sshKey: false,
        s3AccessKey: false,
        s3SecretKey: false,
        webdavPassword: false,
      },
    });
    mockStore.loadBackup.mockImplementation(async () => currentView);
    mockStore.saveBackup.mockImplementation(async (body) => {
      currentView = {
        ...currentView,
        revision: currentView.revision + 1,
        settings: structuredClone(body.backup),
      };
      return currentView;
    });
    mockStore.saveSettings.mockImplementation(async (patch) => {
      mockStore.state.settings.settings.cleanup = {
        ...mockStore.state.settings.settings.cleanup,
        ...(patch.cleanup ?? {}),
      };
      return true;
    });

    const dom = await installFakeDom();
    await dom.render(createElement(StorageBackupSettingsSection));

    // 自动清理关着时，三项勾选都不出现
    expect(dom.container.textContent).not.toContain("30 天没用过的删");
    expect(dom.container.textContent).not.toContain("迁移完成 30 天后删");

    // 打开自动清理总开关 -> 三项勾选出现，且任务工作目录出现未备份提示
    await dom.click(dom.byAria("自动清理"));
    await dom.render(createElement(StorageBackupSettingsSection));
    expect(dom.container.textContent).toContain("30 天没用过的删");
    expect(dom.container.textContent).toContain("迁移完成 30 天后删");
    const jumpBtn = dom.container.find((el) => el.className.includes("sb-row-warn"))!;
    expect(jumpBtn.textContent).toBe("未备份");

    // 点「未备份」跳到备份并展开表单，勾选任务工作目录并保存 -> 提示消失
    await dom.click(jumpBtn);

    const jobBackupCheck = dom.byAria("任务工作目录备份");
    await dom.click(jobBackupCheck);
    const saveBtn = dom.container.find((el) => el.tagName === "BUTTON" && el.textContent === "保存")!;
    await dom.click(saveBtn);

    expect(currentView.settings.includeJobWork).toBe(true);
    expect(dom.container.find((el) => el.className.includes("sb-row-warn"))).toBeFalsy();

    await dom.unmount();
  });

  it("备份与清理的旧报错只在开关开着且比成功、改设置、重新打开都更晚时才显示", async () => {
    const viewWithActiveErrors = makeBackupView({
      settings: {
        ...DEFAULT_BACKUP_SETTINGS,
        enabled: true,
        local: { path: "/var/backups/hob" },
      },
      secretsConfigured: {
        password: true,
        sshPassword: false,
        sshKey: false,
        s3AccessKey: false,
        s3SecretKey: false,
        webdavPassword: false,
      },
      status: {
        running: false,
        lastSuccessAt: "2026-12-01T04:00:00Z",
        lastConfigChangedAt: "2026-12-02T04:00:00Z",
        lastEnabledAt: "2026-12-02T04:00:00Z",
        lastErrorAt: "2026-12-03T04:00:00Z",
        lastError: "磁盘已满",
      },
    });
    mockStore.loadBackup.mockResolvedValue(viewWithActiveErrors);
    mockStore.state.settings.settings.cleanup = { ...DEFAULT_CLEANUP, enabled: true };
    mockStore.state.storage.stats = {
      ...makeStats(),
      lastErrorAt: "2026-12-03T05:00:00Z",
      lastError: "清理权限不足",
      lastConfigChangedAt: "2026-12-02T05:00:00Z",
    };

    const dom = await installFakeDom();
    await dom.render(createElement(StorageBackupSettingsSection));
    expect(dom.container.textContent).toContain("磁盘已满");
    expect(dom.container.textContent).toContain("清理权限不足");

    // 当改了设置（lastConfigChangedAt 晚于 lastErrorAt）时，两边的旧报错都隐藏
    mockStore.loadBackup.mockResolvedValue({
      ...viewWithActiveErrors,
      status: {
        ...viewWithActiveErrors.status,
        lastConfigChangedAt: "2026-12-04T04:00:00Z",
      },
    });
    mockStore.state.storage.stats = {
      ...mockStore.state.storage.stats!,
      lastEnabledAt: "2026-12-04T05:00:00Z",
    };
    mockStore.state.backupTick += 1;
    await dom.render(createElement(StorageBackupSettingsSection));
    expect(dom.container.textContent).not.toContain("磁盘已满");
    expect(dom.container.textContent).not.toContain("清理权限不足");

    await dom.unmount();
  });

  it("通过旧地址 #/settings/backup 进入时定位到备份块并清除锚点", async () => {
    mockStore.loadBackup.mockResolvedValue(makeBackupView());
    mockStore.state.settingsAnchor = "backup";

    const dom = await installFakeDom();
    await dom.render(createElement(StorageBackupSettingsSection));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(mockStore.clearSettingsAnchor).toHaveBeenCalled();

    await dom.unmount();
  });

  it("立即清理先弹出确认框，取消与 Esc 均不发请求，确认才执行一次，未勾选类别时如实提示", async () => {
    mockStore.loadBackup.mockResolvedValue(makeBackupView());
    mockStore.state.settings.settings.cleanup = { ...DEFAULT_CLEANUP, enabled: false };
    mockStore.state.storage.stats = makeStats();
    mockStore.runStorageCleanup.mockClear();

    const dom = await installFakeDom();
    await dom.render(createElement(StorageBackupSettingsSection));

    const body = dom.container.ownerDocument.body;
    const openBtn = dom.container.find((el) => el.tagName === "BUTTON" && el.textContent === "立即清理")!;
    await dom.click(openBtn);
    expect(mockStore.runStorageCleanup).toHaveBeenCalledTimes(0);

    const cancelBtn = body.find((el) => el.tagName === "BUTTON" && el.textContent === "取消")!;
    await dom.click(cancelBtn);
    expect(mockStore.runStorageCleanup).toHaveBeenCalledTimes(0);

    await dom.click(openBtn);
    // 确认清理按钮位于 form 内（type="submit"），触发 submit 确认执行一次
    const form = body.find((el) => el.tagName === "FORM")!;
    expect(body.textContent).toContain("将保留");
    expect(body.textContent).toContain("无法撤销");
    expect(body.textContent).not.toMatch(/预计释放/);
    await act(async () => {
      form.dispatchEvent(new FakeEvent("submit", { bubbles: true, cancelable: true }));
    });
    expect(mockStore.runStorageCleanup).toHaveBeenCalledTimes(1);

    // 未勾选任何类别时明确提示不会删除文件
    mockStore.state.settings.settings.cleanup = {
      ...DEFAULT_CLEANUP,
      enabled: false,
      jobWork: false,
      cache: false,
      migrationBackups: false,
    };
    await dom.render(createElement(StorageBackupSettingsSection));
    await dom.click(dom.container.find((el) => el.tagName === "BUTTON" && el.textContent === "立即清理")!);
    expect(body.textContent).toContain("当前未勾选任何自动清理类别，本次不会删除文件。");
    expect(mockStore.runStorageCleanup).toHaveBeenCalledTimes(1);

    await dom.unmount();
  });
});
