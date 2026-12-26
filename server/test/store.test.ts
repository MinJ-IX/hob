import * as fs from "node:fs";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { userDb } from "../src/db.ts";
import { describe, expect, it, vi } from "vitest";
import { Store } from "../src/store.ts";
import { SettingsStore } from "../src/settings.ts";
import { makeHob } from "./helpers.ts";
import { cronToChinese } from "../../shared/cron-text.ts";
import { createApp } from "../src/http.ts";
import { existsSync, readFileSync, writeFileSync } from "./stored-files.ts";

describe("store", () => {
  it("原子写和读回", () => {
    const hob = makeHob();
    try {
      const store = hob.runtime.store;
      const hobAssistant = store.assistant("hob")!;
      store.saveAssistant({ ...hobAssistant, name: "Hob2" });
      expect(new Store(hob.home).assistant("hob")!.name).toBe("Hob2");
      // 没有残留的临时文件
      const dir = join(hob.home, "assistants", "hob");
      expect(readFileSync(join(dir, "profile.json"), "utf8")).toContain("Hob2");
    } finally {
      hob.close();
    }
  });

  it("委派记录可落盘、读取和更新", () => {
    const hob = makeHob();
    try {
      const record = {
        id: "delegation-1", from: "hob" as const, to: "server", text: "检查服务器",
        createdAt: new Date().toISOString(), status: "running" as const, jobIds: ["t-1"],
      };
      hob.runtime.store.saveDelegation(record);
      const reopened = new Store(hob.home);
      expect(reopened.delegation(record.id)).toEqual(record);
      reopened.saveDelegation({ ...record, status: "done", reply: "完成", endedAt: new Date().toISOString() });
      expect(hob.runtime.store.delegations()).toHaveLength(1);
      expect(hob.runtime.store.delegation(record.id)).toMatchObject({ status: "done", reply: "完成" });
    } finally {
      hob.close();
    }
  });

  it("损坏的单个任务跳过并记录路径；老的待办文件在磁盘上也不报错", () => {
    const hob = makeHob();
    try {
      const group = hob.runtime.groups.create({ name: "群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      // 以前的事项文件：不读、不删、不报错
      const legacy = join(hob.home, "groups", group.id, "projects", "old.json");
      const job = join(hob.home, "assistants", "hob", "jobs", "bad", "job.json");
      mkdirSync(join(hob.home, "groups", group.id, "projects"), { recursive: true });
      mkdirSync(join(hob.home, "assistants", "hob", "jobs", "bad"), { recursive: true });
      fs.writeFileSync(legacy, "{坏掉");
      fs.writeFileSync(job, "{坏掉");
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      new Store(hob.home).init();
      expect(hob.runtime.store.jobs()).toEqual([]);
      expect(errors.mock.calls.flat().map(String).join("\n")).toContain(job);
      expect(errors.mock.calls.flat().map(String).join("\n")).not.toContain(legacy);
      expect(hob.runtime.groups.summary(group).todos).toEqual([]);
      errors.mockRestore();
    } finally { hob.close(); }
  });

  it("跨助手转移审批中途失败：整件事不算，原来那条还在", () => {
    const hob = makeHob();
    try {
      const store = hob.runtime.store;
      store.saveAssistant({ ...store.assistant("hob")!, id: "other", name: "其他", primary: false });
      const approval = { id: "q-move", assistantId: "other", title: "旧", options: [], status: "pending" as const, source: "router" as const, createdAt: new Date().toISOString() };
      store.saveApproval(approval);
      const remove = vi.spyOn(userDb(hob.home), "removeItem").mockImplementation(() => { throw new Error("写入失败"); });
      try { expect(() => store.saveApproval({ ...approval, assistantId: "hob", title: "新" })).toThrow("写入失败"); }
      finally { remove.mockRestore(); }
      expect(store.approvals().filter((item) => item.id === approval.id)).toEqual([approval]);
      store.saveApproval({ ...approval, assistantId: "hob", title: "新" });
      expect(store.approvals().filter((item) => item.id === approval.id)).toEqual([expect.objectContaining({ title: "新", assistantId: "hob" })]);
    } finally { hob.close(); }
  });

  it("升级时旧文件是坏的：停下来说清是哪个文件，文件原样留着", () => {
    for (const path of ["system/settings.json", "assistants/hob/rules.json", "archive/assistants/old/profile.json", "knowledge/entries.json"]) {
      const hob = makeHob();
      try {
        const file = join(hob.home, path);
        mkdirSync(dirname(file), { recursive: true });
        fs.writeFileSync(file, "{坏掉的");
        expect(() => new Store(hob.home).init()).toThrow(file);
        expect(fs.readFileSync(file, "utf8")).toBe("{坏掉的");
      } finally { hob.close(); }
    }
  });

  it("首次启动只建一个主助手", () => {
    const hob = makeHob();
    try {
      const again = hob.runtime.store.ensurePrimary();
      expect(again.id).toBe("hob");
      // 自带的敏捷团队是收起的助手，不算在列表里；另外自带一个置顶的 Hacker，主助手只有一个
      expect(hob.runtime.store.assistants().filter((assistant) => !assistant.hidden).map((assistant) => assistant.id)).toEqual(["hob", "hacker"]);
      expect(hob.runtime.store.assistants().filter((assistant) => assistant.primary).map((assistant) => assistant.id)).toEqual(["hob"]);
      expect(hob.runtime.store.assistant("hob")).toMatchObject({ primary: true, pinned: true, sprite: "hob" });
    } finally {
      hob.close();
    }
  });
});

describe("cron 中文", () => {
  it("常见几种", () => {
    expect(cronToChinese("0 9 * * *")).toBe("每天 09:00");
    expect(cronToChinese("30 17 * * 5")).toBe("每周五 17:30");
    expect(cronToChinese("0 9 L * *")).toBe("每月最后一天 09:00");
    expect(cronToChinese("0 9 1 * *")).toBe("每月 1 日 09:00");
    expect(cronToChinese("*/15 * * * *")).toBe("每 15 分钟");
    expect(cronToChinese("乱七八糟")).toBe("乱七八糟");
  });
});

describe("静态文件", () => {
  it("根目录的 apple-touch-icon 各种名字都给同一张图；带扩展名找不到是 404；其余路径回网页", async () => {
    const hob = makeHob();
    try {
      const webDir = join(hob.home, "web");
      mkdirSync(join(webDir, "icons"), { recursive: true });
      writeFileSync(join(webDir, "index.html"), "<!doctype html><title>Hob</title>");
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
      writeFileSync(join(webDir, "icons", "apple-touch-icon-180.png"), png);
      const app = createApp(hob.runtime, { home: hob.home, webDir });

      for (const path of ["/apple-touch-icon.png", "/apple-touch-icon-precomposed.png", "/apple-touch-icon-180x180.png"]) {
        const res = await app.request(path);
        expect(res.status, path).toBe(200);
        expect(res.headers.get("content-type")).toBe("image/png");
        expect(Buffer.from(await res.arrayBuffer())).toEqual(png);
      }
      expect((await app.request("/icons/apple-touch-icon-180.png?v=3")).status).toBe(200);
      expect((await app.request("/favicon.ico")).status).toBe(404);
      const page = await app.request("/some/page");
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("<title>Hob</title>");
    } finally {
      hob.close();
    }
  });
});

describe("登录和接口鉴权", () => {
  it("密码错了 401，对了发 cookie，没 cookie 401", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home, webDir: join(hob.home, "no-web") });

      const bad = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "nope" }),
      });
      expect(bad.status).toBe(401);
      expect(await bad.json()).toEqual({ error: "密码不正确", code: "auth.wrong_password" });

      const good = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      expect(good.status).toBe(200);
      const cookie = (good.headers.get("set-cookie") ?? "").split(";")[0];
      expect(cookie).toMatch(/^hob=/);
      expect(good.headers.get("set-cookie")).toContain("HttpOnly");

      const noCookie = await app.request("/api/bootstrap");
      expect(noCookie.status).toBe(401);

      const bootstrap = await app.request("/api/bootstrap", { headers: { cookie } });
      expect(bootstrap.status).toBe(200);
      const body = (await bootstrap.json()) as { assistants: { id: string; primary: boolean; hidden: boolean }[] };
      expect(body.assistants.filter((item) => !item.hidden).map((item) => item.id)).toEqual(["hob", "hacker"]);
      expect(body.assistants.find((item) => item.id === "hob")?.primary).toBe(true);
    } finally {
      hob.close();
    }
  });
});

describe("配置", () => {
  it("密码为空时拒绝启动并说清原因；明文密码转成哈希写回", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { loadConfig } = await import("../src/config.ts");
    const { verifyPassword } = await import("../src/password.ts");
    const home = mkdtempSync(join(tmpdir(), "hob-cfg-"));
    try {
      expect(() => loadConfig(home, {} as NodeJS.ProcessEnv)).toThrow(/密码/);
      const config = loadConfig(home, { HOB_PASSWORD: "abc" } as NodeJS.ProcessEnv);
      expect(verifyPassword(config.passwordHash, "abc")).toBe(true);
      expect(config.cookieSecret.length).toBeGreaterThan(20);
      expect(loadConfig(home, {} as NodeJS.ProcessEnv).cookieSecret).toBe(config.cookieSecret);

      // 文件里存的是哈希，没有明文
      const raw = JSON.parse(readFileSync(join(home, "system", "config.json"), "utf8")) as Record<string, unknown>;
      expect(raw.password).toBeUndefined();
      expect(String(raw.passwordHash)).toMatch(/^scrypt\$/);
      // 不再需要明文或环境变量：哈希验得过去
      expect(verifyPassword(String(raw.passwordHash), "abc")).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("host 默认只听本机，HOB_HOST 能覆盖", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { loadConfig } = await import("../src/config.ts");
    const home = mkdtempSync(join(tmpdir(), "hob-cfg-"));
    try {
      expect(loadConfig(home, { HOB_PASSWORD: "abc" } as NodeJS.ProcessEnv).host).toBe("127.0.0.1");
      expect(loadConfig(home, { HOB_PASSWORD: "abc", HOB_HOST: "0.0.0.0" } as NodeJS.ProcessEnv).host).toBe(
        "0.0.0.0",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("设置里的时区默认系统时区，写错时拒绝启动", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { SettingsStore } = await import("../src/settings.ts");
    const home = mkdtempSync(join(tmpdir(), "hob-set-"));
    try {
      const system = Intl.DateTimeFormat().resolvedOptions().timeZone;
      expect(new SettingsStore(home).settings.general.timezone).toBe(system);
      const file = join(home, "system", "settings.json");
      const raw = JSON.parse(readFileSync(file, "utf8")) as { revision: number; settings: { general: { timezone: string } } };
      raw.settings.general.timezone = "Asia/ShangHaii";
      writeFileSync(file, JSON.stringify(raw));
      expect(() => new SettingsStore(home).get()).toThrow(/时区不合法/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("模型：没有服务商时名单是空的；config.json 里的旧字段搬走并从文件里删掉", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { loadConfig } = await import("../src/config.ts");
    const { readLegacyModels, SettingsStore } = await import("../src/settings.ts");
    const home = mkdtempSync(join(tmpdir(), "hob-cfg-"));
    const legacyHome = mkdtempSync(join(tmpdir(), "hob-cfg-"));
    try {
      // 一个服务商都没配：名单是空的，不拿别的工具的默认模型来凑
      const plain = new SettingsStore(home).settings.models;
      expect(plain.roster).toEqual([]);
      expect(plain.conversation.ref).toBe("");
      expect(plain.work.ref).toBe("");

      // 旧 config.json 里的 routerModel/workerModel 搬进设置，搬完从 config.json 删掉
      mkdirSync(join(legacyHome, "system"), { recursive: true });
      writeFileSync(
        join(legacyHome, "system", "config.json"),
        JSON.stringify({ password: "abc", routerModel: "x/fast", routerThinking: "low", workerModel: "x/smart", workerThinking: "high" }),
      );
      const legacy = readLegacyModels(legacyHome);
      loadConfig(legacyHome, {} as NodeJS.ProcessEnv);
      const raw = JSON.parse(readFileSync(join(legacyHome, "system", "config.json"), "utf8")) as Record<string, unknown>;
      expect(raw.routerModel).toBeUndefined();
      expect(raw.workerModel).toBeUndefined();

      const store = new SettingsStore(legacyHome, { legacyModels: legacy });
      const moved = store.settings.models;
      expect(moved.conversation).toEqual({ ref: "x/fast", thinking: "low" });
      expect(moved.work).toEqual({ ref: "x/smart", thinking: "high" });
      expect(moved.roster.map((entry) => entry.ref)).toEqual(["x/fast", "x/smart"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(legacyHome, { recursive: true, force: true });
    }
  });

  it("已有 settings.json 但没有 models 节：搬来的模型马上落盘，重启后还在", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { SettingsStore } = await import("../src/settings.ts");
    const home = mkdtempSync(join(tmpdir(), "hob-set-"));
    try {
      mkdirSync(join(home, "system"), { recursive: true });
      writeFileSync(
        join(home, "system", "settings.json"),
        JSON.stringify({ revision: 2, settings: { general: { timezone: "Europe/Berlin" } } }),
      );
      new SettingsStore(home, { legacyModels: { conversation: "x/fast", work: "x/smart" } });
      // 第二次启动：config.json 里的旧键已经删了，settings.json 里的还在
      const again = new SettingsStore(home).get();
      expect(again.revision).toBe(2);
      expect(again.settings.general.timezone).toBe("Europe/Berlin");
      expect(again.settings.models.conversation.ref).toBe("x/fast");
      expect(again.settings.models.work.ref).toBe("x/smart");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("旧 config.json 里的 theme/timezone/maxJobs/routerStallMs 搬到 settings.json", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { SettingsStore } = await import("../src/settings.ts");
    const home = mkdtempSync(join(tmpdir(), "hob-set-"));
    try {
      mkdirSync(join(home, "system"), { recursive: true });
      writeFileSync(
        join(home, "system", "config.json"),
        JSON.stringify({ theme: "dark", timezone: "Europe/Berlin", maxJobs: 4, routerStallMs: 120_000 }),
      );
      const settings = new SettingsStore(home).settings;
      expect(settings.general.theme).toBe("dark");
      expect(settings.general.timezone).toBe("Europe/Berlin");
      expect(settings.work.maxJobs).toBe(4);
      expect(settings.work.routerStallMinutes).toBe(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("旧格式规则读时就地拼接 mode，保存后不再写 mode（全局、助手、群、助手话题、群话题）", async () => {
    const { assistantTopicRuleOverridesPath, groupDir } = await import("../src/config.ts");
    const hob = makeHob();
    try {
      const store = hob.runtime.store;
      const t0 = "2026-01-01T00:00:00.000Z";
      const t1 = "2026-01-02T00:00:00.000Z";

      // 1. 全局规则：ask / allow / 新格式共存
      const globalPath = join(hob.home, "rules.json");
      writeFileSync(
        globalPath,
        JSON.stringify([
          { id: "g-1", text: "删除备份", mode: "ask", changedAt: t0 },
          { id: "g-2", text: "自动清理缓存", mode: "allow", changedAt: t0 },
          { id: "g-3", text: "日常翻译用便宜模型", changedAt: t0 },
        ]),
      );
      expect(store.globalRules()).toEqual([
        { id: "g-1", text: "执行前确认：删除备份", changedAt: t0 },
        { id: "g-2", text: "直接执行：自动清理缓存", changedAt: t0 },
        { id: "g-3", text: "日常翻译用便宜模型", changedAt: t0 },
      ]);
      store.saveGlobalRules(store.globalRules());
      expect(readFileSync(globalPath, "utf8")).not.toContain('"mode"');

      // 2. 助手规则 + 助手话题覆盖层（含 changed 只改 mode、changed 同时改 text/mode、own 带 mode）
      const dev = { ...store.assistant("hob")!, id: "dev", name: "开发", primary: false, topics: { enabledAt: t0 } };
      store.saveAssistant(dev);
      const assistantRulesPath = join(hob.home, "assistants", "dev", "rules.json");
      writeFileSync(
        assistantRulesPath,
        JSON.stringify([
          { id: "a-1", text: "合并 PR", mode: "ask", changedAt: t0 },
          { id: "a-2", text: "发周报", mode: "allow", changedAt: t0 },
        ]),
      );
      expect(store.rules("dev")).toEqual([
        { id: "a-1", text: "执行前确认：合并 PR", changedAt: t0 },
        { id: "a-2", text: "直接执行：发周报", changedAt: t0 },
      ]);

      const { topic: aTopic } = await hob.runtime.assistantTopics.create("dev", { title: "话题一" });
      const aOverridesPath = assistantTopicRuleOverridesPath(hob.home, "dev", aTopic.id);
      writeFileSync(
        aOverridesPath,
        JSON.stringify({
          own: [{ id: "o-1", text: "发测试版", mode: "allow", changedAt: t1 }],
          changed: {
            "a-1": { mode: "allow", changedAt: t1 },
            "a-2": { text: "发月报", mode: "ask", changedAt: t1 },
          },
          hidden: {},
        }),
      );
      expect(store.topicRules("dev", aTopic.id)).toEqual([
        { id: "a-1", text: "直接执行：合并 PR", changedAt: t1, from: "parent", changed: true },
        { id: "a-2", text: "执行前确认：发月报", changedAt: t1, from: "parent", changed: true },
        { id: "o-1", text: "直接执行：发测试版", changedAt: t1, from: "topic" },
      ]);
      store.saveAssistantTopicRuleOverrides("dev", aTopic.id, store.assistantTopicRuleOverrides("dev", aTopic.id));
      expect(readFileSync(aOverridesPath, "utf8")).not.toContain('"mode"');
      // 覆盖层写回新格式后，即使上级文件仍是旧格式，再次读取不重复拼接前缀
      expect(store.topicRules("dev", aTopic.id)[0]!.text).toBe("直接执行：合并 PR");
      store.saveRules("dev", store.rules("dev"));
      expect(readFileSync(assistantRulesPath, "utf8")).not.toContain('"mode"');

      // 3. 群规则 + 群话题覆盖层（含上级已保存为新格式后，旧话题覆盖层只改了 mode 也能正确用上级原文拼）
      const group = hob.runtime.groups.create({ name: "研发群", purpose: "开发", ownerId: "hob", members: ["hob", "dev"] });
      const gTopic = hob.runtime.groups.createTopic(group.id, "发版");
      const groupRulesPath = join(groupDir(hob.home, group.id), "rules.json");
      writeFileSync(
        groupRulesPath,
        JSON.stringify([
          { id: "gr-1", text: "推送生产环境", mode: "ask", changedAt: t0 },
          { id: "gr-2", text: "更新变更日志", mode: "allow", changedAt: t0 },
        ]),
      );
      const gOverridesPath = join(groupDir(hob.home, gTopic.id), "rule-overrides.json");
      writeFileSync(
        gOverridesPath,
        JSON.stringify({
          own: [{ id: "go-1", text: "回滚镜像", mode: "ask", changedAt: t1 }],
          changed: { "gr-1": { mode: "allow", changedAt: t1 } },
          hidden: {},
        }),
      );
      expect(store.groupParentRules(group.id)).toEqual([
        { id: "gr-1", text: "执行前确认：推送生产环境", changedAt: t0 },
        { id: "gr-2", text: "直接执行：更新变更日志", changedAt: t0 },
      ]);
      expect(store.groupRules(gTopic.id)).toEqual([
        { id: "gr-1", text: "直接执行：推送生产环境", changedAt: t1, from: "parent", changed: true },
        { id: "gr-2", text: "直接执行：更新变更日志", changedAt: t0, from: "parent" },
        { id: "go-1", text: "执行前确认：回滚镜像", changedAt: t1, from: "topic" },
      ]);
      // 上级先写回新格式后，旧话题覆盖层仍能用去掉旧前缀的上级原文拼出正确结果
      store.saveGroupRules(group.id, store.groupParentRules(group.id));
      expect(readFileSync(groupRulesPath, "utf8")).not.toContain('"mode"');
      expect(store.groupRules(gTopic.id)[0]!.text).toBe("直接执行：推送生产环境");
      store.saveGroupRuleOverrides(gTopic.id, store.groupRuleOverrides(gTopic.id));
      expect(readFileSync(gOverridesPath, "utf8")).not.toContain('"mode"');
    } finally {
      hob.close();
    }
  });
});

describe("定时时区", () => {
  it("cron 按设置里的时区算，不看服务器系统时区", async () => {
    const { RoutineScheduler } = await import("../src/routines.ts");
    const hob = makeHob();
    try {
      const routines = new RoutineScheduler(hob.runtime);
      const routine = routines.create({
        assistantId: "hob",
        name: "早报",
        instruction: "给我早报",
        schedules: ["0 9 * * *"],
      });
      // 北京时间 9 点 = UTC 1 点
      expect(routines.nextRuns(routine.id)[0]).toMatch(/T01:00:00\.000Z$/);
      routines.stop();
    } finally {
      hob.close();
    }
  });
});
