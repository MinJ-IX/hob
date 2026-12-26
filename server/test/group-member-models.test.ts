import { describe, expect, it, vi } from "vitest";
import { groupModelPick } from "../src/models.ts";
import { createApp } from "../src/http.ts";
import { updateAssistant } from "../src/actions.ts";
import { makeHob } from "./helpers.ts";
import { readFileSync, writeFileSync } from "./stored-files.ts";

describe("群成员模型", () => {
  it("没有可用模型时群资料显示全局设置", async () => {
    const hob = makeHob();
    try {
      const group = hob.runtime.groups.create({ name: "群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      const pick = { ref: "missing/model", thinking: "off" as const };
      const modified = { ...group, models: { default: pick } };
      vi.spyOn(hob.runtime.models, "find").mockReturnValue(undefined);
      const settings = hob.runtime.settings.settings.models;
      expect(groupModelPick(hob.runtime.store.assistant("hob")!, modified, hob.runtime.models, settings)).toMatchObject({ source: "global", pick: settings.conversation });
    } finally { hob.close(); }
  });
  it("群和成员的模型覆盖复用字段解析", () => {
    const source = readFileSync(new URL("../src/groups.ts", import.meta.url), "utf8");
    expect(source.match(/checkAssistantModels\(\{ models:/g)).toHaveLength(1);
  });
  it("冷缓存下群资料和实际任务使用相同模型", async () => {
    const hob = makeHob({}, { memory: "off", models: [{ id: "base" }, { id: "group" }], settings: { models: { roster: ["base", "group"].map((id) => ({ ref: `hob-faux/${id}`, note: "" })) } } });
    try {
      const group = hob.runtime.groups.create({ name: "群", purpose: "测试", members: ["hob"], ownerId: "hob" });
      await hob.runtime.groups.updateModels(group.id, { default: { ref: "hob-faux/group", thinking: "off" } });
      hob.runtime.models.reset();
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const response = await app.request(`/api/groups/${group.id}/profile`, { headers: { cookie } });
      const profile = await response.json() as import("../../shared/types.ts").GroupProfile;
      const job = await hob.runtime.jobs.start("hob", { title: "测试", instruction: "测试", groupId: group.id });
      expect(profile.memberModels.hob!).toMatchObject({ source: "group", pick: { ref: job.model } });
      expect((await hob.runtime.router.ensure("hob", { groupId: group.id })).session?.model?.id).toBe("group");
    } finally { hob.close(); }
  });
  it("单聊、两个群及话题隔离会话和任务模型", async () => {
    const picks = ["fast", "smart", "eyes"];
    const hob = makeHob({}, { memory: "off", models: picks.map((id) => ({ id, input: ["text"] })), settings: { models: { roster: picks.map((id) => ({ ref: `hob-faux/${id}`, note: "" })) } } });
    try {
      const a = hob.runtime.groups.create({ name: "甲", purpose: "测试", members: ["hob"], ownerId: "hob" });
      const b = hob.runtime.groups.create({ name: "乙", purpose: "测试", members: ["hob"], ownerId: "hob" });
      const topic = hob.runtime.groups.createTopic(a.id, "话题", "user");
      const pick = (ref: string) => ({ ref: `hob-faux/${ref}`, thinking: "off" });
      await hob.runtime.groups.updateModels(a.id, { default: pick("smart") });
      await hob.runtime.groups.updateMemberModels(a.id, "hob", { model: pick("smart") });
      await hob.runtime.groups.updateModels(b.id, { default: pick("eyes") });
      await hob.runtime.groups.updateMemberModels(b.id, "hob", { model: pick("eyes") });
      const direct = await hob.runtime.router.ensure("hob");
      const first = await hob.runtime.router.ensure("hob", { groupId: a.id });
      const second = await hob.runtime.router.ensure("hob", { groupId: b.id });
      const topicState = await hob.runtime.router.ensure("hob", { groupId: topic.id });
      expect([direct, first, second, topicState].map((state) => state.session?.model?.id)).toEqual(["fast", "smart", "eyes", "smart"]);
      const jobA = await hob.runtime.jobs.start("hob", { title: "甲任务", instruction: "测试", groupId: a.id });
      const jobB = await hob.runtime.jobs.start("hob", { title: "乙任务", instruction: "测试", groupId: b.id });
      expect([jobA.model, jobB.model]).toEqual(["hob-faux/smart", "hob-faux/eyes"]);
      const directSession = direct.session;
      const secondSession = second.session;
      await hob.runtime.groups.updateModels(a.id, { default: pick("eyes") });
      await hob.runtime.groups.updateMemberModels(a.id, "hob", { model: pick("eyes") });
      expect((await hob.runtime.router.ensure("hob")).session).toBe(directSession);
      expect((await hob.runtime.router.ensure("hob", { groupId: b.id })).session).toBe(secondSession);
      expect((await hob.runtime.router.ensure("hob", { groupId: a.id })).session?.model?.id).toBe("eyes");
      expect(hob.runtime.store.job(jobA.id)?.model).toBe("hob-faux/smart");
      const other = { ...hob.runtime.store.assistant("hob")!, id: "other", name: "其他", primary: false };
      hob.runtime.store.saveAssistant(other);
      hob.runtime.groups.update(a.id, { members: ["hob", "other"] });
      await hob.runtime.groups.updateMemberModels(a.id, "other", { model: pick("smart") });
      hob.runtime.groups.update(a.id, { members: ["hob"] });
      expect(hob.runtime.store.group(a.id)?.memberModels?.other).toBeUndefined();
    } finally { hob.close(); }
  });

  it("群模型按话题、群、助手、全局取值并只释放对应会话", async () => {
    const picks = ["fast", "smart", "eyes"];
    const hob = makeHob({}, { memory: "off", models: picks.map((id) => ({ id, input: ["text"] })), settings: { models: { roster: picks.map((id) => ({ ref: `hob-faux/${id}`, note: "" })) } } });
    try {
      const a = hob.runtime.groups.create({ name: "甲", purpose: "测试", members: ["hob"], ownerId: "hob" });
      const b = hob.runtime.groups.create({ name: "乙", purpose: "测试", members: ["hob"], ownerId: "hob" });
      const topic = hob.runtime.groups.createTopic(a.id, "话题", "user");
      const pick = (id: string) => ({ ref: `hob-faux/${id}`, thinking: "off" });
      const direct = await hob.runtime.router.ensure("hob");
      const groupSession = await hob.runtime.router.ensure("hob", { groupId: a.id });
      const other = await hob.runtime.router.ensure("hob", { groupId: b.id });
      await hob.runtime.router.ensure("hob", { groupId: topic.id });
      // 改话题模型只释放这个话题的会话，综合、单聊和其他群不受影响
      await hob.runtime.groups.updateModels(topic.id, { default: pick("smart") });
      expect((await hob.runtime.router.ensure("hob", { groupId: topic.id })).session?.model?.id).toBe("smart");
      expect((await hob.runtime.router.ensure("hob")).session).toBe(direct.session);
      expect((await hob.runtime.router.ensure("hob", { groupId: a.id })).session).toBe(groupSession.session);
      expect((await hob.runtime.router.ensure("hob", { groupId: b.id })).session).toBe(other.session);
      // 改群默认模型，群和未覆盖的话题都跟着变
      await hob.runtime.groups.updateModels(a.id, { default: pick("eyes") });
      expect((await hob.runtime.router.ensure("hob", { groupId: a.id })).session?.model?.id).toBe("eyes");
      expect((await hob.runtime.router.ensure("hob", { groupId: topic.id })).session?.model?.id).toBe("smart");
      await hob.runtime.groups.updateModels(a.id, { default: null });
      const assistant = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...assistant, models: { conversation: pick("eyes") as any } });
      expect((await hob.runtime.router.ensure("hob", { groupId: a.id })).session?.model?.id).toBe("eyes");
      hob.runtime.store.saveAssistant({ ...assistant });
      await hob.runtime.groups.updateModels(a.id, { default: null });
      expect((await hob.runtime.router.ensure("hob", { groupId: a.id })).session?.model?.id).toBe("fast");
    } finally { hob.close(); }
  });

  it("群资料返回移除成员覆盖后的模型来源", async () => {
    const ids = ["fast", "smart", "eyes"];
    const hob = makeHob({}, { memory: "off", models: ids.map((id) => ({ id, input: ["text"] })), settings: { models: { roster: ids.map((id) => ({ ref: `hob-faux/${id}`, note: "" })) } } });
    try {
      const group = hob.runtime.groups.create({ name: "测试群", purpose: "测试", members: ["hob"], ownerId: "hob" });
      const topic = hob.runtime.groups.createTopic(group.id, "话题", "user");
      const pick = (id: string) => ({ ref: `hob-faux/${id}`, thinking: "off" as const });
      const assistant = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...assistant, models: { conversation: pick("fast"), work: pick("eyes") } });
      await hob.runtime.groups.updateModels(group.id, { default: pick("smart") });
      await hob.runtime.groups.updateMemberModels(group.id, "hob", { model: pick("eyes") });
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const profile = async (id = topic.id) => (await (await app.request(`/api/groups/${id}/profile`, { headers: { cookie } })).json() as import("../../shared/types.ts").GroupProfile);
      expect((await profile()).memberModels.hob!).toEqual({ source: "member", pick: pick("eyes"), inherited: { source: "member", pick: pick("eyes") } });
      expect((await profile(group.id)).memberModels.hob!).toEqual({ source: "member", pick: pick("eyes"), inherited: { source: "group", pick: pick("smart") } });
      expect((await profile(group.id)).defaultModel).toEqual({ source: "group", pick: pick("smart") });
      await hob.runtime.groups.updateModels(group.id, { default: null });
      expect((await profile(group.id)).memberModels.hob!.inherited).toEqual({ source: "assistant", pick: pick("fast") });
      expect((await profile(group.id)).defaultModel).toEqual({ source: "eachMember" });
      hob.runtime.store.saveAssistant({ ...assistant, models: undefined });
      expect((await profile(group.id)).memberModels.hob!.inherited).toEqual({ source: "global", pick: hob.runtime.settings.settings.models.conversation });
      await hob.runtime.groups.updateMemberModels(group.id, "hob", { model: null });
      const following = await profile(group.id);
      expect(following.memberModels.hob!.inherited).toEqual({ source: following.memberModels.hob!.source, pick: following.memberModels.hob!.pick });
    } finally { hob.close(); }
  });

  it("话题成员模型独立于所属群，只收 model，清除和非成员校验", async () => {
    const hob = makeHob({}, { models: [{ id: "fast", input: ["text"] }, { id: "smart", input: ["text"] }], settings: { models: { roster: [{ ref: "hob-faux/fast", note: "" }, { ref: "hob-faux/smart", note: "" }] } } });
    try {
      const group = hob.runtime.groups.create({ name: "测试群", purpose: "测试", members: ["hob"], ownerId: "hob" });
      const topic = hob.runtime.groups.createTopic(group.id, "话题", "user");
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const patch = (id: string, assistant: string, body: unknown) => app.request(`/api/groups/${id}/members/${assistant}/models`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
      const badConv = await patch(topic.id, "hob", { conversation: { ref: "hob-faux/smart", thinking: "off" } });
      expect(badConv.status).toBe(400);
      const badWork = await patch(topic.id, "hob", { work: { ref: "hob-faux/smart", thinking: "off" } });
      expect(badWork.status).toBe(400);
      expect((await patch(topic.id, "hob", { model: { ref: "hob-faux/smart", thinking: "off" } })).status).toBe(200);
      expect(hob.runtime.store.group(group.id)?.memberModels?.hob?.model).toBeUndefined();
      expect(hob.runtime.store.group(topic.id)?.memberModels?.hob?.model?.ref).toBe("hob-faux/smart");
      expect((await patch(group.id, "other", { model: null })).status).toBe(400);
      expect((await patch(topic.id, "hob", { model: null })).status).toBe(200);
      expect(hob.runtime.store.group(topic.id)?.memberModels?.hob).toBeUndefined();
    } finally { hob.close(); }
  });

  it("成员单设模型后回复和派任务都用同一个模型，且 6 层顺序与单聊分离一致", async () => {
    const ids = ["globalChat", "globalWork", "asstChat", "asstWork", "group", "topic", "member", "topicMember"];
    const hob = makeHob({}, {
      memory: "off",
      models: ids.map((id) => ({ id, input: ["text"] })),
      settings: {
        models: {
          conversation: { ref: "hob-faux/globalChat", thinking: "off" },
          work: { ref: "hob-faux/globalWork", thinking: "off" },
          roster: ids.map((id) => ({ ref: `hob-faux/${id}`, note: "" })),
        },
      },
    });
    try {
      vi.spyOn(hob.runtime.jobs, "pump").mockImplementation(() => {});
      const pick = (id: string) => ({ ref: `hob-faux/${id}`, thinking: "off" as const });
      const assistant = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...assistant, models: { conversation: pick("asstChat"), work: pick("asstWork") } });
      const group = hob.runtime.groups.create({ name: "协作群", purpose: "测试", members: ["hob"], ownerId: "hob" });
      const topic = hob.runtime.groups.createTopic(group.id, "话题", "user");

      // 单聊照旧分对话和任务
      expect((await hob.runtime.router.ensure("hob")).session?.model?.id).toBe("asstChat");
      const directJob = await hob.runtime.jobs.start("hob", { title: "单聊任务", instruction: "测试" });
      expect(directJob.model).toBe("hob-faux/asstWork");

      // 群与话题 6 层逐层验证：会话模型与派任务默认模型始终一致
      const checkBoth = async (gid: string, expectedId: string, expectedSource: string) => {
        const s = hob.runtime.settings.settings.models;
        const g = hob.runtime.store.group(gid)!;
        const parent = g.parentId ? hob.runtime.store.group(g.parentId)! : g;
        const ov = g.parentId ? g.overrides : undefined;
        const picked = groupModelPick(hob.runtime.store.assistant("hob")!, parent, hob.runtime.models, s, ov);
        expect(picked).toMatchObject({ source: expectedSource, pick: { ref: `hob-faux/${expectedId}` } });
        const routerState = await hob.runtime.router.ensure("hob", { groupId: gid });
        expect(routerState.session?.model?.id).toBe(expectedId);
        const job = await hob.runtime.jobs.start("hob", { title: `任务-${expectedId}`, instruction: "测试", groupId: gid });
        expect(job.model).toBe(`hob-faux/${expectedId}`);
      };

      // 1. topicMember
      await hob.runtime.groups.updateMemberModels(topic.id, "hob", { model: pick("topicMember") });
      await hob.runtime.groups.updateMemberModels(group.id, "hob", { model: pick("member") });
      await hob.runtime.groups.updateModels(topic.id, { default: pick("topic") });
      await hob.runtime.groups.updateModels(group.id, { default: pick("group") });
      await checkBoth(topic.id, "topicMember", "topicMember");

      // 2. member
      await hob.runtime.groups.updateMemberModels(topic.id, "hob", { model: null });
      await checkBoth(topic.id, "member", "member");

      // 3. topic
      await hob.runtime.groups.updateMemberModels(group.id, "hob", { model: null });
      await checkBoth(topic.id, "topic", "topic");

      // 4. group
      await hob.runtime.groups.updateModels(topic.id, { default: null });
      await checkBoth(topic.id, "group", "group");

      // 5. assistant.models.conversation
      await hob.runtime.groups.updateModels(group.id, { default: null });
      await checkBoth(topic.id, "asstChat", "assistant");

      // 6. global.conversation（通过 updateAssistant 清除助手模型并释放会话，走真实更新路径）
      await updateAssistant(hob.runtime, "hob", { models: {} });
      await checkBoth(topic.id, "globalChat", "global");
    } finally { hob.close(); }
  });

  it("成员单设模型不在 allowed 名单时顺着规则往下找，老数据读不出来也不报错", async () => {
    const ids = ["allowedA", "allowedB", "blocked"];
    const hob = makeHob({}, {
      memory: "off",
      models: ids.map((id) => ({ id, input: ["text"] })),
      settings: {
        models: {
          conversation: { ref: "hob-faux/allowedA", thinking: "off" },
          work: { ref: "hob-faux/allowedA", thinking: "off" },
          roster: ids.map((id) => ({ ref: `hob-faux/${id}`, note: "" })),
        },
      },
    });
    try {
      const { join } = await import("node:path");
      const { groupDir } = await import("../src/config.ts");

      const assistant = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({
        ...assistant,
        models: { allowed: ["hob-faux/allowedA", "hob-faux/allowedB"] },
      });
      const group = hob.runtime.groups.create({ name: "受限群", purpose: "测试", members: ["hob"], ownerId: "hob" });
      await hob.runtime.groups.updateModels(group.id, { default: { ref: "hob-faux/allowedB", thinking: "off" } });
      await hob.runtime.groups.updateMemberModels(group.id, "hob", { model: { ref: "hob-faux/blocked", thinking: "off" } });

      // blocked 不在 allowed 里：往下找到群默认 allowedB
      expect((await hob.runtime.router.ensure("hob", { groupId: group.id })).session?.model?.id).toBe("allowedB");
      expect((await hob.runtime.jobs.start("hob", { title: "受限", instruction: "测试", groupId: group.id })).model).toBe("hob-faux/allowedB");

      // 老数据读不出来（坏格式）：不报错，退到全局 allowedA
      const p = join(groupDir(hob.home, group.id), "group.json");
      const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      raw.models = { conversation: "broken-string" };
      raw.memberModels = { hob: { work: { ref: "" } } };
      writeFileSync(p, JSON.stringify(raw, null, 2));
      hob.runtime.router.releaseGroupMemberSessions("hob", [group.id]);
      expect((await hob.runtime.router.ensure("hob", { groupId: group.id })).session?.model?.id).toBe("allowedA");
      expect((await hob.runtime.jobs.start("hob", { title: "坏数据", instruction: "测试", groupId: group.id })).model).toBe("hob-faux/allowedA");
    } finally { hob.close(); }
  });

  it("兼容老数据：只有 memberModels[id].work 时回复也用它；只有 models.conversation 时任务默认也用它", async () => {
    const ids = ["fast", "legacyMemberWork", "legacyGroupConv"];
    const hob = makeHob({}, {
      memory: "off",
      models: ids.map((id) => ({ id, input: ["text"] })),
      settings: { models: { roster: ids.map((id) => ({ ref: `hob-faux/${id}`, note: "" })) } },
    });
    try {
      const { join } = await import("node:path");
      const { groupDir } = await import("../src/config.ts");

      // 场景 A：群里只有 memberModels.hob.work
      const g1 = hob.runtime.groups.create({ name: "老群A", purpose: "测试", members: ["hob"], ownerId: "hob" });
      const p1 = join(groupDir(hob.home, g1.id), "group.json");
      const raw1 = JSON.parse(readFileSync(p1, "utf8")) as Record<string, unknown>;
      raw1.memberModels = { hob: { work: { ref: "hob-faux/legacyMemberWork", thinking: "off" } } };
      writeFileSync(p1, JSON.stringify(raw1, null, 2));
      expect((await hob.runtime.router.ensure("hob", { groupId: g1.id })).session?.model?.id).toBe("legacyMemberWork");
      expect((await hob.runtime.jobs.start("hob", { title: "A", instruction: "测试", groupId: g1.id })).model).toBe("hob-faux/legacyMemberWork");

      // 场景 B：群里只有 models.conversation
      const g2 = hob.runtime.groups.create({ name: "老群B", purpose: "测试", members: ["hob"], ownerId: "hob" });
      const p2 = join(groupDir(hob.home, g2.id), "group.json");
      const raw2 = JSON.parse(readFileSync(p2, "utf8")) as Record<string, unknown>;
      raw2.models = { conversation: { ref: "hob-faux/legacyGroupConv", thinking: "off" } };
      writeFileSync(p2, JSON.stringify(raw2, null, 2));
      expect((await hob.runtime.router.ensure("hob", { groupId: g2.id })).session?.model?.id).toBe("legacyGroupConv");
      expect((await hob.runtime.jobs.start("hob", { title: "B", instruction: "测试", groupId: g2.id })).model).toBe("hob-faux/legacyGroupConv");
    } finally { hob.close(); }
  });
});
