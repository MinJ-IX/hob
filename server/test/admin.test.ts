// 票 153：主助手管理助手、群和话题。工具级测试，不走真实模型。
import { createHash } from "node:crypto";
import type { Store } from "../src/store.ts";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { Assistant, Draft, Group } from "../../shared/types.ts";
import { assistantSkillsDir, saveSkill } from "../src/assistant-skills.ts";

const saveAssistantSkill = (home: string, assistantId: string, skillInput: Parameters<typeof saveSkill>[1]) =>
  saveSkill(assistantSkillsDir(home, assistantId), skillInput);
import { buildRouterTools } from "../src/router-tools.ts";
import { ADMIN_LINE, MEMBER_ADMIN_LINE, buildSystemPrompt, buildWorkerPrompt } from "../src/prompt.ts";
import { archiveAssistant, createFromDraft, updateAssistant } from "../src/actions.ts";
import { makeHob, text, type TestHob } from "./helpers.ts";
import { existsSync, readFileSync } from "./stored-files.ts";

interface Result {
  content: { type: string; text: string }[];
  isError?: boolean;
  terminate?: boolean;
}

function addAssistant(hob: TestHob, id: string, name: string, duty: string, extra: Partial<Assistant> = {}): Assistant {
  const base = hob.runtime.store.assistant("hob")!;
  const assistant: Assistant = {
    ...base,
    id,
    name,
    duty,
    primary: false,
    pinned: false,
    sprite: "page",
    createdAt: "2026-02-01T00:00:00.000Z",
    ...extra,
  };
  hob.runtime.store.saveAssistant(assistant);
  return assistant;
}

/** 一个群「交付小组」：Hob 是群主，成员还有服务器和写作。首次启动自带的敏捷团队和收起的助手不影响这些断言。 */
function setup(): { hob: TestHob; group: Group } {
  const hob = makeHob({}, { memory: "off" });
  addAssistant(hob, "ops", "服务器", "机器");
  addAssistant(hob, "write", "写作", "周报和文章");
  const group = hob.runtime.groups.create({ name: "交付小组", purpose: "一起做软件", ownerId: "hob", members: ["hob", "ops", "write"] });
  return { hob, group };
}

async function run(hob: TestHob, assistantId: string, name: string, args: Record<string, unknown>, groupId?: string): Promise<Result> {
  const tool = buildRouterTools(hob.runtime, assistantId, groupId ? { groupId } : undefined).find((item) => item.name === name);
  if (!tool) throw new Error(`没有工具：${name}`);
  return (await tool.execute("call", args)) as Result;
}

const said = (result: Result) => result.content[0].text;

/** 往群的时间线里直接写一条，不跑模型。 */
function say(hob: TestHob, gid: string, text: string) {
  return hob.runtime.groups.appendItem(gid, "user", { kind: "user", text });
}

const notesOf = (hob: TestHob, gid: string) =>
  hob.runtime.groups.timeline(gid).flatMap((item) => (item.kind === "note" ? [item.text] : []));

/** Hob 单聊里落的提示行。 */
const hobNotes = (hob: TestHob) =>
  hob.runtime.router.items("hob").items.flatMap((item) => (item.kind === "note" ? [item.text] : []));

describe("只有主助手有管理工具", () => {
  it("普通助手在单聊里有建、查看、转交和自我修改工具，不能修改其他助手或能力", () => {
    const { hob } = setup();
    try {
      const primary = buildRouterTools(hob.runtime, "hob").map((tool) => tool.name);
      for (const name of ["show_assistant", "show_group", "create_assistant", "update_assistant", "create_group", "update_group", "manage_topic", "overview", "message_assistant", "message_group"]) expect(primary).toContain(name);
      const other = buildRouterTools(hob.runtime, "ops");
      for (const name of ["show_assistant", "show_group", "create_assistant", "update_assistant", "create_group", "overview", "message_assistant", "message_group"]) expect(other.map((tool) => tool.name), name).toContain(name);
      for (const name of ["update_group", "manage_topic"]) expect(other.map((tool) => tool.name), name).not.toContain(name);
      const selfUpdate = other.find((tool) => tool.name === "update_assistant")!;
      const properties = (selfUpdate.parameters as { properties: Record<string, unknown> }).properties;
      expect(properties.assistantId).toBeUndefined();
      expect(properties.abilities).toBeUndefined();
      expect(properties.name).toBeDefined();
      // 七个老工具还在，但没有 assistantId 参数
      for (const name of ["set_rule", "remove_rule", "create_routine", "update_routine", "delete_routine", "save_skill", "delete_skill"]) {
        const tool = other.find((item) => item.name === name)!;
        expect(tool, name).toBeTruthy();
        expect((tool.parameters as { properties: Record<string, unknown> }).properties.assistantId, name).toBeUndefined();
      }
      // 主助手的这七个都有
      for (const name of ["set_rule", "remove_rule", "create_routine", "update_routine", "delete_routine", "save_skill", "delete_skill"]) {
        const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === name)!;
        expect((tool.parameters as { properties: Record<string, unknown> }).properties.assistantId, name).toBeTruthy();
      }
    } finally { hob.close(); }
  });

  it("主助手在群里能管理助手和群，成员都能管理群规则", async () => {
    const { hob, group } = setup();
    try {
      const primary = await hob.runtime.router.ensure("hob", { groupId: group.id });
      const names = primary.session!.getActiveToolNames();
      for (const name of ["show_assistant", "show_group", "create_assistant", "update_assistant", "create_group", "update_group", "manage_topic", "set_rule", "create_routine", "save_skill", "delete_skill"]) {
        expect(names, name).toContain(name);
      }
      expect(names).toContain("message_assistant");
      const member = await hob.runtime.router.ensure("ops", { groupId: group.id });
      const memberNames = member.session!.getActiveToolNames();
      expect(memberNames).not.toContain("message_assistant");
      expect(memberNames).toContain("set_rule");
      expect(memberNames).toContain("remove_rule");
      expect(memberNames).toContain("create_routine");
      expect(memberNames).toContain("save_skill");
      expect(memberNames).toContain("delete_skill");
      for (const name of ["show_assistant", "create_group", "manage_topic"]) {
        expect(memberNames, name).not.toContain(name);
      }
    } finally { hob.close(); }
  });
});

describe("show_assistant", () => {
  it("列出全部助手（含收起的），按左栏顺序，带在哪些群", async () => {
    const { hob, group } = setup();
    try {
      addAssistant(hob, "net", "网络", "家庭网络", { hidden: true });
      addAssistant(hob, "pin", "笔记本", "记笔记", { pinned: true, pinOrder: 0, createdAt: "2026-01-04T00:00:00.000Z" });
      const lines = said(await run(hob, "hob", "show_assistant", {})).split("\n");
      const at = (line: string) => lines.indexOf(line);
      expect(at("笔记本（pin）：记笔记")).toBe(0);
      expect(at("服务器（ops）：机器；在群：交付小组")).toBeGreaterThan(0);
      expect(at("写作（write）：周报和文章；在群：交付小组")).toBeGreaterThan(0);
      // 收起的排在最后，并在行尾标出来
      expect(at("网络（net）：家庭网络（收起）")).toBeGreaterThan(at("服务器（ops）：机器；在群：交付小组"));
      expect(lines.at(-1)).toBe(`共 ${hob.runtime.store.assistants().length} 个`);
      expect(lines.filter((line) => line.endsWith("（收起）")).length).toBeGreaterThanOrEqual(6);
    } finally { hob.close(); }
  });

  it("分页 20 条：第一页、最后一页、超出页数", async () => {
    const { hob } = setup();
    try {
      for (let i = 0; i < 21; i += 1) addAssistant(hob, `a${i}`, `助手${i}`, "做事");
      const total = hob.runtime.store.assistants().length;
      const pages = Math.ceil(total / 20);
      expect(total).toBeGreaterThan(21);
      const first = said(await run(hob, "hob", "show_assistant", {})).split("\n");
      expect(first).toHaveLength(21);
      expect(first.at(-1)).toBe(`第 1/${pages} 页，共 ${total} 个；查看下一页填 page=2`);
      const last = said(await run(hob, "hob", "show_assistant", { page: pages })).split("\n");
      expect(last).toHaveLength(total - (pages - 1) * 20 + 1);
      expect(last.at(-1)).toBe(`共 ${total} 个`);
      // 超出页数按最后一页给
      expect(said(await run(hob, "hob", "show_assistant", { page: 99 }))).toBe(last.join("\n"));
    } finally { hob.close(); }
  });

  it("query 匹配名字、id、职责和详细职责，不分大小写；找不到写清楚", async () => {
    const { hob } = setup();
    try {
      const write = hob.runtime.store.assistant("write")!;
      hob.runtime.store.saveAssistant({ ...write, dutyLong: "标题不超过 20 字" });
      expect(said(await run(hob, "hob", "show_assistant", { query: "OPS" }))).toContain("服务器（ops）：机器");
      expect(said(await run(hob, "hob", "show_assistant", { query: "周报" }))).toContain("写作（write）");
      expect(said(await run(hob, "hob", "show_assistant", { query: "标题" }))).toContain("写作（write）");
      expect(said(await run(hob, "hob", "show_assistant", { query: "没有这个东西" }))).toBe("没有找到含「没有这个东西」的助手");
    } finally { hob.close(); }
  });

  it("完整资料后翻单聊，只列用户和助手消息", async () => {
    const { hob } = setup();
    try {
      hob.faux.setResponses(Array.from({ length: 12 }, (_, index) => text(`回复 ${index}`)));
      for (let index = 0; index < 12; index += 1) {
        await hob.runtime.router.send("write", { text: `用户 ${index}` });
        await hob.runtime.router.waitIdle("write");
      }
      const first = said(await run(hob, "hob", "show_assistant", { assistantId: "write" }));
      expect(first).toContain("单聊：");
      expect(first).toContain("用户 11");
      expect(first).not.toContain("用户 0");
      expect(first).toContain("回复 11");
      expect(first).toContain("第 1/2 页，共 24 条；查看下一页填 page=2");
      const older = said(await run(hob, "hob", "show_assistant", { assistantId: "write", page: 2 }));
      expect(older).toContain("用户 0");
      expect(older).toContain("回复 0");
      expect(older).not.toContain("用户 11");
      expect(older).toContain("共 24 条");
    } finally { hob.close(); }
  });

  it("看完整资料：职责、模型、能力、知识库、规则、定时、技能", async () => {
    const { hob } = setup();
    try {
      const collection = await hob.runtime.knowledge.createCollection("产品文档");
      const write = hob.runtime.store.assistant("write")!;
      hob.runtime.store.saveAssistant({
        ...write,
        dutyLong: "每周写周报。",
        models: { conversation: { ref: "hob-faux/faux-1", thinking: "off" } },
        abilities: { exec: false, write: true, image: true },
        knowledge: [collection.id],
      });
      hob.runtime.store.saveRules("write", [{ id: "r-1", text: "执行前确认：发公众号", changedAt: write.createdAt }, { id: "r-2", text: "直接执行：查日志", changedAt: write.createdAt }]);
      const routine = hob.runtime.routines.create({ assistantId: "write", name: "周报", instruction: "写本周周报", schedules: ["0 17 * * 5"] });
      hob.runtime.routines.update(routine.id, { active: false });
      saveAssistantSkill(hob.home, "write", { name: "weekly", title: "每周周报", description: "写周报", content: "步骤" });

      const text = said(await run(hob, "hob", "show_assistant", { assistantId: "write" }));
      expect(text).toContain("写作（write）");
      expect(text).toContain("职责：周报和文章");
      expect(text).toContain("详细职责：每周写周报。");
      expect(text).not.toContain("补充提示词：");
      expect(text).toContain("对话模型：hob-faux/faux-1 · 思考 关闭");
      expect(text).toContain("任务模型：跟随设置");
      expect(text).toContain("能力：修改文件、图像生成");
      expect(text).toContain(`知识库：产品文档（${collection.id}）`);
      expect(text).toContain("- r-1 · 执行前确认：发公众号");
      expect(text).toContain("- r-2 · 直接执行：查日志");
      expect(text).toContain(`- ${routine.id} · 周报 · 每周五 17:00 · 已暂停 · 写本周周报`);
      expect(text).toContain("- weekly「每周周报」· 已启用");
      expect(said(await run(hob, "hob", "show_assistant", { assistantId: "nope" }))).toBe("没有这个助手：nope");
      const plain = said(await run(hob, "hob", "show_assistant", { assistantId: "ops" }));
      expect(plain).toContain("规则：没有");
      expect(plain).toContain("定时任务：没有");
      expect(plain).toContain("技能：没有");
    } finally { hob.close(); }
  });
});

describe("show_group", () => {
  it("非主助手群主在群和话题会话中获得 show_group，仅能查看本群与所属话题", async () => {
    const { hob, group } = setup();
    try {
      const { groups } = hob.runtime;
      groups.update(group.id, { ownerId: "ops" });
      const current = groups.createTopic(group.id, "当前话题", "user");
      const previous = groups.createTopic(group.id, "上次交付", "user");
      say(hob, previous.id, "第一版已交付");

      // 群主会话里包含 show_group，普通成员不包含
      const ownerSession = await hob.runtime.router.ensure("ops", { groupId: current.id });
      expect(ownerSession.session!.getActiveToolNames()).toContain("show_group");
      const memberSession = await hob.runtime.router.ensure("write", { groupId: current.id });
      expect(memberSession.session!.getActiveToolNames()).not.toContain("show_group");

      const show = (args: Record<string, unknown>) => run(hob, "ops", "show_group", args, current.id);
      const listed = said(await show({})).split("\n");
      expect(listed).toEqual([expect.stringContaining(group.name), "共 1 个"]);
      expect(said(await show({ groupId: previous.id }))).toContain("第一版已交付");
      const other = groups.create({ name: "另一组", purpose: "独立工作", ownerId: "hob", members: ["hob"] });
      expect((await show({ groupId: other.id })).isError).toBe(true);
      expect((await show({ groupId: groups.createTopic(other.id, "另一话题", "user").id, query: "交付" })).isError).toBe(true);
      // 非群主成员即使直接调用也被拒绝
      expect((await run(hob, "write", "show_group", {}, current.id)).isError).toBe(true);
    } finally { hob.close(); }
  });

  it("列出全部群，带群主、成员和进行中的话题数；query 按群名、成员和话题名找", async () => {
    const { hob, group } = setup();
    try {
      const topic = hob.runtime.groups.createTopic(group.id, "导出筛选", "user");
      hob.runtime.groups.closeByOwner(topic.id, undefined);
      hob.runtime.groups.createTopic(group.id, "相册备份", "user");
      const lines = said(await run(hob, "hob", "show_group", {})).split("\n");
      expect(lines).toContain(`交付小组（${group.id}）：群主 Hob；成员 Hob、服务器、写作；进行中的话题 1 个`);
      expect(lines.at(-1)).toMatch(/^共 \d+ 个$/);
      expect(said(await run(hob, "hob", "show_group", { query: "服务器" }))).toContain("交付小组");
      expect(said(await run(hob, "hob", "show_group", { query: "相册" }))).toContain("交付小组");
      expect(said(await run(hob, "hob", "show_group", { query: "不存在的" }))).toBe("没有找到含「不存在的」的群");
      // 没有进行中的话题，就不写那一段
      hob.runtime.groups.create({ name: "闲聊", purpose: "闲聊", ownerId: "hob", members: ["hob"] });
      expect(said(await run(hob, "hob", "show_group", { query: "闲聊" }))).toMatch(/^闲聊（g-\w+）：群主 Hob；成员 Hob\n共 1 个$/);
    } finally { hob.close(); }
  });

  it("群详情：负责什么、群主、成员、话题、消息", async () => {
    const { hob, group } = setup();
    try {
      const topic = hob.runtime.groups.createTopic(group.id, "导出筛选", "user");
      say(hob, topic.id, "导出要能按月筛选");
      say(hob, group.id, "大家好");
      say(hob, group.id, "这个月先做导出");
      const text = said(await run(hob, "hob", "show_group", { groupId: group.id }));
      expect(text).toContain(`交付小组（${group.id}）`);
      expect(text).toContain("职责：一起做软件");
      expect(text).toContain("群主：Hob");
      expect(text).toContain("成员：Hob、服务器、写作");
      expect(text).toContain(`- 导出筛选（${topic.id}）· 进行中`);
      expect(text).toContain("消息：");
      expect(text).toMatch(/\[\d+月\d+日 \d{2}:\d{2}\] 用户：这个月先做导出/);
      expect(text.split("\n").at(-1)).toBe("共 3 条");
      // 话题详情
      const topicText = said(await run(hob, "hob", "show_group", { groupId: topic.id }));
      expect(topicText).toContain(`导出筛选（${topic.id}）`);
      expect(topicText).toContain(`所属的群：交付小组（${group.id}）`);
      expect(topicText).toContain("状态：进行中");
      expect(topicText).toContain("用户：导出要能按月筛选");
      expect(said(await run(hob, "hob", "show_group", { groupId: "nope" }))).toBe("没有这个群：nope");
    } finally { hob.close(); }
  });

  it("消息第 1 页是最近的 20 条，往后越来越早", async () => {
    const { hob, group } = setup();
    try {
      for (let i = 0; i < 25; i += 1) say(hob, group.id, `第 ${i} 条`);
      const first = said(await run(hob, "hob", "show_group", { groupId: group.id })).split("\n");
      expect(first.at(-1)).toBe("第 1/2 页，共 25 条；查看下一页填 page=2");
      expect(first.join("\n")).toContain("用户：第 24 条");
      expect(first.join("\n")).toContain("用户：第 5 条");
      expect(first.join("\n")).not.toContain("用户：第 4 条");
      const older = said(await run(hob, "hob", "show_group", { groupId: group.id, page: 2 })).split("\n");
      expect(older.join("\n")).toContain("用户：第 0 条");
      expect(older.join("\n")).not.toContain("用户：第 24 条");
      expect(older.at(-1)).toBe("共 25 条");
    } finally { hob.close(); }
  });

  it("跨话题搜消息：新的在前，每行带综合或话题名", async () => {
    const { hob, group } = setup();
    try {
      const topic = hob.runtime.groups.createTopic(group.id, "相册备份", "user");
      say(hob, group.id, "综合里提的备份");
      await new Promise((resolve) => setTimeout(resolve, 5));
      say(hob, topic.id, "话题里的备份");
      await new Promise((resolve) => setTimeout(resolve, 5));
      say(hob, topic.id, "别的话");
      const lines = said(await run(hob, "hob", "show_group", { groupId: group.id, query: "备份" })).split("\n");
      expect(lines).toHaveLength(4);
      expect(lines[0]).toMatch(/\] 用户（相册备份）：话题里的备份$/);
      expect(lines[1]).toMatch(/\] 用户（综合）：综合里提的备份$/);
      // 卡片类条目写一句它是什么
      expect(lines[2]).toMatch(/\] 用户（综合）：创建了话题「相册备份」$/);
      expect(lines[3]).toBe("共 3 条");
      expect(said(await run(hob, "hob", "show_group", { groupId: group.id, query: "没有" }))).toBe("没有找到含「没有」的消息");
      // 话题 id 只找这个话题
      const only = said(await run(hob, "hob", "show_group", { groupId: topic.id, query: "备份" }));
      expect(only).toContain("（相册备份）");
      expect(only).not.toContain("（综合）");
    } finally { hob.close(); }
  });
});

describe("助手说明", () => {
  it("没有说明的主助手提示词保持本版快照", () => {
    const assistant = { id: "hob", name: "Hob", duty: "主助手", primary: true };
    const store = { assistant: () => assistant, rules: () => [], globalRules: () => [], routines: () => [], assistants: () => [assistant], groups: () => [] } as unknown as Store;
    const prompt = buildSystemPrompt(store, "hob", { timezone: "UTC", aboutYou: { name: "", language: "", notes: "" }, memory: "off" });
    expect(createHash("sha256").update(prompt).digest("hex")).toBe("4827f853d1aecd376a126f070c2484821a05a9cd51c6c1e86408e93e4f89dc0e");
  });
  it("创建、查看、替换和清空说明，长文本在重启迁移后保留", async () => {
    const { hob } = setup();
    try {
      const instructions = `第一行\n${"格式要求与写作方法。".repeat(4000)}\n末行`;
      await run(hob, "hob", "create_assistant", { name: "插画顾问", duty: "插画", dutyLong: "审阅插画", sprite: "page", instructions: `  ${instructions}  ` });
      const draft = hob.runtime.store.drafts().find((item) => item.name === "插画顾问")!;
      const id = draft.createdAssistantId!;
      expect(draft.instructions).toBe(instructions);
      expect(hob.runtime.store.assistant(id)?.instructions).toBe(instructions);
      hob.runtime.store.migrateInstructions();
      expect(hob.runtime.store.assistant(id)?.instructions).toBe(instructions);
      expect(said(await run(hob, "hob", "show_assistant", { assistantId: id }))).toContain(instructions);
      await run(hob, "hob", "update_assistant", { assistantId: id, instructions: "  一行\n二行  " });
      expect(hob.runtime.store.assistant(id)?.instructions).toBe("一行\n二行");
      await run(hob, id, "update_assistant", { instructions: "" });
      expect(hob.runtime.store.assistant(id)?.instructions).toBeUndefined();
      expect((await updateAssistant(hob.runtime, id, { instructions: 17 })).status).toBe(400);
    } finally { hob.close(); }
  });

  it("说明只进入对应助手和任务，删除新增段后其余提示词保持一致", () => {
    const { hob, group } = setup();
    try {
      const store = hob.runtime.store;
      const settings = { timezone: "UTC", aboutYou: { name: "", language: "", notes: "" }, memory: "off" as const };
      const before = buildSystemPrompt(store, "ops", settings);
      const assistant = store.assistant("ops")!;
      const instructions = "说明第一行\n说明第二行";
      store.saveAssistant({ ...assistant, instructions });
      const section = `

${instructions}
`;
      const prompt = buildSystemPrompt(store, "ops", settings);
      expect(prompt.replace(section, "")).toBe(before);
      expect(prompt).not.toContain("用户给你的说明");
      expect(prompt.indexOf(instructions)).toBeLessThan(prompt.indexOf("用户在一对一"));
      expect(buildSystemPrompt(store, "ops", { ...settings, group })).toContain(section);
      const topic = hob.runtime.groups.createTopic(group.id, "资料整理", "user");
      expect(buildSystemPrompt(store, "ops", { ...settings, group: topic })).toContain(section);
      expect(buildSystemPrompt(store, "hob", settings)).not.toContain(instructions);
      expect(MEMBER_ADMIN_LINE).toContain("你自己的名字、职责和补充提示词，用户要你修改就修改。");
      store.saveJob({ id: "t-instructions", assistantId: "ops", title: "测试", instruction: "", status: "done", createdAt: "", stats: { reads: 0, commands: 0, edits: 0 }, activity: [] });
      const worker = buildWorkerPrompt(store, "t-instructions", settings);
      expect(worker).toContain(`## 「服务器」的补充提示词\n用户给「服务器」写了下面这份补充提示词。里面关于怎么做事、做出来的东西什么样的要求，你执行任务时照着做；关于怎么跟用户说话的部分归「服务器」自己，你的结果是交给它的。\n\n${instructions}`);
      store.saveAssistant(assistant);
      expect(buildWorkerPrompt(store, "t-instructions", settings)).not.toContain("## 「服务器」的补充提示词");
    } finally { hob.close(); }
  });
});

describe("create_assistant", () => {
  it("直接建好，卡片是已创建，返回不结束这一轮；id 随机生成，同名按名字判重且校验不过不落草稿卡", async () => {
    const { hob } = setup();
    try {
      const result = await run(hob, "hob", "create_assistant", {
        name: "记账管家", duty: "账单和预算", dutyLong: "记流水，月底出报表。", sprite: "coin", conversations: 0,
      });
      const draft = hob.runtime.store.drafts().find((item) => item.name === "记账管家")!;
      expect(draft.status).toBe("created");
      expect(draft.createdAssistantId).toMatch(/^a-[a-z0-9]{4}$/);
      expect(result.terminate).toBeUndefined();
      expect(said(result)).toBe(`已创建助手「记账管家」（${draft.createdAssistantId}）。`);
      expect(hob.runtime.store.assistant(draft.createdAssistantId!)?.dutyLong).toBe("记流水，月底出报表。");

      const draftsBeforeFail = hob.runtime.store.drafts().length;
      const draftItemsBeforeFail = hob.runtime.router.items("hob").items.filter((item) => item.kind === "draft").length;
      // 真同名（与已有助手「写作」同名）：直接拒绝，提示换名字，不落草稿、不落卡
      const dup = await run(hob, "hob", "create_assistant", { name: "写作", duty: "周报", dutyLong: "写周报。", sprite: "page" });
      expect(dup.isError).toBe(true);
      expect(said(dup)).toContain("已经有叫「写作」的助手了");
      expect(said(dup)).toContain("换个名字");
      expect(hob.runtime.store.drafts()).toHaveLength(draftsBeforeFail);
      expect(hob.runtime.router.items("hob").items.filter((item) => item.kind === "draft")).toHaveLength(draftItemsBeforeFail);
      const draftsFile = join(hob.home, "assistants", "hob", "drafts.json");
      const persistedDrafts = JSON.parse(readFileSync(draftsFile, "utf8")) as Draft[];
      expect(persistedDrafts.some((item) => item.name === "写作")).toBe(false);
    } finally { hob.close(); }
  });

  it("英文前缀撞主助手 id、全英文名、英文部分相同的多个名字都能建成且 id 为随机", async () => {
    const { hob } = setup();
    try {
      // 1. 名字带英文且英文部分等于主助手 id（hob）
      const hobLike = await run(hob, "hob", "create_assistant", {
        name: "Hob 研报", duty: "研报整理", dutyLong: "整理行业研报。", sprite: "page",
      });
      expect(hobLike.isError).toBeUndefined();
      const hobLikeDraft = hob.runtime.store.drafts().find((item) => item.name === "Hob 研报")!;
      expect(hobLikeDraft.status).toBe("created");
      expect(hobLikeDraft.createdAssistantId).toMatch(/^a-[a-z0-9]{4}$/);
      expect(hobLikeDraft.createdAssistantId).not.toBe("hob");
      expect(hob.runtime.store.assistant(hobLikeDraft.createdAssistantId!)?.name).toBe("Hob 研报");

      // 2. 全英文名字（含与已有助手 id "ops" 相同但名字不同的情况）
      const eng = await run(hob, "hob", "create_assistant", {
        name: "Release Bot", duty: "发布跟进", dutyLong: "跟进版本发布。", sprite: "page",
      });
      expect(eng.isError).toBeUndefined();
      const engDraft = hob.runtime.store.drafts().find((item) => item.name === "Release Bot")!;
      expect(engDraft.status).toBe("created");
      expect(engDraft.createdAssistantId).toMatch(/^a-[a-z0-9]{4}$/);

      const sameAsId = await run(hob, "hob", "create_assistant", {
        name: "ops", duty: "值班记录", dutyLong: "记录值班日志。", sprite: "page",
      });
      expect(sameAsId.isError).toBeUndefined();
      const sameAsIdDraft = hob.runtime.store.drafts().find((item) => item.name === "ops")!;
      expect(sameAsIdDraft.status).toBe("created");
      expect(sameAsIdDraft.createdAssistantId).toMatch(/^a-[a-z0-9]{4}$/);
      expect(sameAsIdDraft.createdAssistantId).not.toBe("ops");

      // 3. 两个英文部分相同的名字都能建成，且 id 互不相同
      const ai1 = await run(hob, "hob", "create_assistant", {
        name: "AI 写手", duty: "撰写文章", dutyLong: "撰写技术文章。", sprite: "page",
      });
      const ai2 = await run(hob, "hob", "create_assistant", {
        name: "AI 助理", duty: "日常协助", dutyLong: "处理日常事务。", sprite: "notes",
      });
      expect(ai1.isError).toBeUndefined();
      expect(ai2.isError).toBeUndefined();
      const ai1Id = hob.runtime.store.drafts().find((item) => item.name === "AI 写手")!.createdAssistantId!;
      const ai2Id = hob.runtime.store.drafts().find((item) => item.name === "AI 助理")!.createdAssistantId!;
      expect(ai1Id).toMatch(/^a-[a-z0-9]{4}$/);
      expect(ai2Id).toMatch(/^a-[a-z0-9]{4}$/);
      expect(ai1Id).not.toBe(ai2Id);
    } finally { hob.close(); }
  });

  it("含归档助手的真同名和非法定时均在落卡前拦截，不留草稿和自定义头像", async () => {
    const { hob } = setup();
    try {
      const archived = await archiveAssistant(hob.runtime, "write");
      expect(archived.status).toBe(200);
      const facesBefore = hob.runtime.faces.list().length;
      const draftsFile = join(hob.home, "assistants", "hob", "drafts.json");

      // 1. 与已归档助手「写作」同名（并传合法 prop_art，验证不泄漏自定义头像）
      const dupArchived = await run(hob, "hob", "create_assistant", {
        name: "写作",
        duty: "新写作",
        dutyLong: "写文章。",
        sprite: "custom",
        prop_art: { art: ["....kkkk........", "...khhhhk.......", "....kkkk........"], pal: { h: "#ffc21a" }, dx: 2 },
      });
      expect(dupArchived.isError).toBe(true);
      expect(said(dupArchived)).toContain("已经有叫「写作」的助手了");
      expect(said(dupArchived)).toContain("换个名字");
      expect(hob.runtime.faces.list()).toHaveLength(facesBefore);

      // 2. 与主助手「Hob」同名（不区分大小写）
      const dupPrimary = await run(hob, "hob", "create_assistant", {
        name: "hob", duty: "协调", dutyLong: "协调事务。", sprite: "page",
      });
      expect(dupPrimary.isError).toBe(true);
      expect(said(dupPrimary)).toContain("已经有叫「hob」的助手了");
      expect(said(dupPrimary)).toContain("换个名字");

      // 3. 定时表达式非法
      const badRoutine = await run(hob, "hob", "create_assistant", {
        name: "巡检助手",
        duty: "巡检",
        dutyLong: "定时巡检。",
        sprite: "page",
        routines: [{ name: "早检", instruction: "检查状态", schedule: "not a cron" }],
      });
      expect(badRoutine.isError).toBe(true);
      expect(said(badRoutine)).toContain("早检");

      // 失败的调用不存草稿、不在对话里落草稿卡
      expect(hob.runtime.store.drafts()).toHaveLength(0);
      expect(existsSync(draftsFile)).toBe(false);
      expect(hob.runtime.router.items("hob").items.some((item) => item.kind === "draft")).toBe(false);
    } finally { hob.close(); }
  });

  it("createFromDraft 按名字拦重名并支持中英文错误提示", async () => {
    const { hob } = setup();
    try {
      const pending: Draft = {
        id: "d-dup-name",
        assistantId: "hob",
        status: "pending",
        name: "写作",
        sprite: "page",
        duty: "写作",
        dutyLong: "写文章。",
        routines: [],
        routinesText: "",
        askFirst: [],
        createdAt: new Date().toISOString(),
      };
      hob.runtime.store.saveDraft(pending);

      const zh = await createFromDraft(hob.runtime, pending.id);
      expect(zh.status).toBe(409);
      expect(zh.body).toEqual({ error: "已经有叫「写作」的助手了" });

      setLocale("en");
      try {
        const en = await createFromDraft(hob.runtime, pending.id);
        expect(en.status).toBe(409);
        expect(en.body).toEqual({ error: "An assistant named “写作” already exists." });
      } finally {
        setLocale("zh-CN");
      }
    } finally { hob.close(); }
  });
});

describe("update_assistant", () => {
  it("只改填了的项，返回改了哪几项，对话里落一行", async () => {
    const { hob } = setup();
    try {
      const result = await run(hob, "hob", "update_assistant", {
        assistantId: "write",
        name: "写稿搭子",
        duty: "写稿和文章一样长的小字",
        pinned: true,
        hidden: false,
        notify: false,
      });
      expect(said(result)).toBe("已修改助手「写稿搭子」：名字、职责、置顶、需要确认时通知。");
      expect(hob.runtime.store.assistant("write")).toMatchObject({ name: "写稿搭子", duty: "写稿和文章一样长", pinned: true, notify: false });
      expect(hobNotes(hob)).toContain("已修改助手「写稿搭子」：名字、职责、置顶、需要确认时通知");
      // 没填、或者和现在一样的项不算改动
      expect(said(await run(hob, "hob", "update_assistant", { assistantId: "write", name: "写稿搭子" }))).toBe("没有要改的项：至少填一项和现在不一样的。");
      expect(said(await run(hob, "hob", "update_assistant", { assistantId: "nope", name: "x" }))).toBe("没有这个助手：nope");
    } finally { hob.close(); }
  });

  it("模型填 ref 沿用现在的思考档，default 跟随设置；不在名单里的列出能填的", async () => {
    const { hob } = setup();
    try {
      const release = vi.spyOn(hob.runtime.router, "releaseSessions");
      expect(said(await run(hob, "hob", "update_assistant", { assistantId: "write", conversationModel: "hob-faux/faux-1" }))).toBe("已修改助手「写作」：对话模型。");
      expect(hob.runtime.store.assistant("write")?.models?.conversation).toEqual({ ref: "hob-faux/faux-1", thinking: "off" });
      expect(release).toHaveBeenCalled();
      expect(said(await run(hob, "hob", "update_assistant", { assistantId: "write", conversationModel: "default" }))).toBe("已修改助手「写作」：对话模型。");
      expect(hob.runtime.store.assistant("write")?.models?.conversation).toBeUndefined();
      const bad = await run(hob, "hob", "update_assistant", { assistantId: "write", workModel: "nope/nope" });
      expect(bad.isError).toBe(true);
      expect(said(bad)).toBe("模型 nope/nope 不在模型列表中。能填的模型：hob-faux/faux-1");
    } finally { hob.close(); }
  });

  it("知识库整体替换；普通助手不能通过工具改能力", async () => {
    const { hob } = setup();
    try {
      const collection = await hob.runtime.knowledge.createCollection("产品文档");
      expect(said(await run(hob, "hob", "update_assistant", { assistantId: "write", knowledge: [collection.id] }))).toBe("已修改助手「写作」：知识库。");
      expect(hob.runtime.store.assistant("write")).toMatchObject({ knowledge: [collection.id] });
      expect(hob.runtime.store.assistant("write")?.abilities).toBeUndefined();
      expect(said(await run(hob, "hob", "update_assistant", { assistantId: "write", knowledge: ["kc-nope"] }))).toBe("知识库不存在。");
      expect(hob.runtime.store.assistant("write")?.knowledge).toEqual([collection.id]);
    } finally { hob.close(); }
  });

  it("普通助手的 update_assistant 只能改自己", async () => {
    const { hob } = setup();
    try {
      expect(said(await run(hob, "ops", "update_assistant", { name: "设备管家", duty: "设备维护", dutyLong: "维护办公设备。" }))).toBe("已修改自己的资料：名字、职责、详细职责。");
      expect(hob.runtime.store.assistant("ops")).toMatchObject({ name: "设备管家", duty: "设备维护", dutyLong: "维护办公设备。" });
      expect(hob.runtime.store.assistant("write")?.name).toBe("写作");
      expect(hob.runtime.router.items("ops").items.flatMap((item) => (item.kind === "note" ? [item.text] : []))).toContain("修改了自己的资料：名字、职责、详细职责");
    } finally { hob.close(); }
  });
});

describe("create_group", () => {
  it("建好群，返回名字和 id；校验报错原话照旧", async () => {
    const { hob } = setup();
    try {
      const result = await run(hob, "hob", "create_group", { name: "设备运维", purpose: "NAS 和设备", members: ["ops"], ownerId: "ops", workflow: "software" });
      const created = hob.runtime.store.groups().find((group) => group.name === "设备运维")!;
      expect(said(result)).toBe(`已创建群「设备运维」（${created.id}）。`);
      expect(created).toMatchObject({ ownerId: "ops", members: ["ops"] });
      expect((JSON.parse(readFileSync(join(hob.home, "groups", created.id, "group.json"), "utf8")) as Record<string, unknown>).workflow).toBeUndefined();
      expect(hobNotes(hob)).toContain("已创建群「设备运维」");
      expect(hob.runtime.router.items("hob").items).toContainEqual(expect.objectContaining({ kind: "note", text: "已创建群「设备运维」", targetGroupId: created.id }));
      expect(said(await run(hob, "hob", "create_group", { name: "空群", purpose: "没人", members: [], ownerId: "ops" }))).toBe("群里至少要有一个助手");
      expect(said(await run(hob, "hob", "create_group", { name: "错群主", purpose: "不在里面", members: ["ops"], ownerId: "write" }))).toBe("群主必须是成员之一");
    } finally { hob.close(); }
  });
  it("模型把没用的项填成空串或 none：当没填，建成普通群；旧字段不改变群", async () => {
    const { hob } = setup();
    try {
      for (const [name, workflow] of [["空串群", ""], ["无群", "none"]] as const) {
        expect(said(await run(hob, "hob", "create_group", { name, purpose: "试试", members: ["ops"], ownerId: "ops", workflow }))).toContain("已创建群");
        expect(hob.runtime.store.groups().find((group) => group.name === name)?.workflow).toBeUndefined();
      }
      expect(said(await run(hob, "hob", "create_group", { name: "错的", purpose: "试试", members: ["ops"], ownerId: "ops", workflow: "agile" }))).toContain("已创建群");
      const plain = hob.runtime.store.groups().find((group) => group.name === "无群")!;
      const result = await run(hob, "hob", "update_group", { groupId: plain.id, name: "", purpose: "", addMembers: [], removeMembers: [], ownerId: "", workflow: "software" });
      expect(said(result)).toBe("没有要改的项：至少填一项和现在不一样的。");
      expect(said(await run(hob, "hob", "update_group", { groupId: plain.id, name: "", workflow: "" }))).toBe("没有要改的项：至少填一项和现在不一样的。");
    } finally { hob.close(); }
  });
});

describe("update_group", () => {
  it("加减成员、换群主：返回改了哪几项，对话和群各落一行", async () => {
    const { hob, group } = setup();
    try {
      expect(said(await run(hob, "hob", "update_group", { groupId: group.id, addMembers: ["net"], removeMembers: ["write"], ownerId: "ops" }))).toBe("助手不存在或已归档：net");
      addAssistant(hob, "net", "网络", "家庭网络");
      expect(said(await run(hob, "hob", "update_group", { groupId: group.id, addMembers: ["net"], removeMembers: ["write"], ownerId: "ops" }))).toBe("已修改群「交付小组」：成员、群主。");
      expect(hob.runtime.store.group(group.id)).toMatchObject({ members: ["hob", "ops", "net"], ownerId: "ops" });
      expect(hobNotes(hob)).toContain("已把网络拉进交付小组；把写作移出交付小组；把交付小组的群主换成服务器");
      expect(notesOf(hob, group.id)).toContain("Hob 把网络拉进了群；把写作移出了群；群主换成服务器");
      expect(hob.runtime.router.items("hob").items).toContainEqual(expect.objectContaining({ kind: "note", targetGroupId: group.id, text: "已把网络拉进交付小组；把写作移出交付小组；把交付小组的群主换成服务器" }));
      expect(hob.runtime.store.groupItems(group.id)).toContainEqual(expect.objectContaining({ kind: "note", targetGroupId: group.id, text: "Hob 把网络拉进了群；把写作移出了群；群主换成服务器" }));
    } finally { hob.close(); }
  });

  it("同一条时间线只落一行：在本群会话说改这个群", async () => {
    const { hob, group } = setup();
    try {
      await run(hob, "hob", "update_group", { groupId: group.id, name: "敏捷小团队" }, group.id);
      expect(hobNotes(hob).filter((text) => text.includes("群名改成"))).toHaveLength(0);
      expect(notesOf(hob, group.id).filter((text) => text.includes("群名改成"))).toEqual(["Hob 把群名改成「敏捷小团队」"]);
      expect(hob.runtime.store.groupItems(group.id)).toContainEqual(expect.objectContaining({ kind: "note", text: "Hob 把群名改成「敏捷小团队」", targetGroupId: group.id }));
      // 在群会话里改群：只有群时间线那一行；在自己的对话里改：两边各一行，对话那行带群名
      addAssistant(hob, "net", "网络", "家庭网络");
      await run(hob, "hob", "update_group", { groupId: group.id, addMembers: ["net"] });
      expect(hobNotes(hob)).toEqual(["已把网络拉进敏捷小团队"]);
      expect(notesOf(hob, group.id)).toContain("Hob 把网络拉进了群");
      // 改负责什么：对话那行也带群名，不然读着像改了自己的
      await run(hob, "hob", "update_group", { groupId: group.id, purpose: "做软件" });
      expect(hobNotes(hob).at(-1)).toBe("已修改了敏捷小团队的职责");
      expect(notesOf(hob, group.id)).toContain("Hob 修改了职责");
    } finally { hob.close(); }
  });

  it("话题 id 说清楚不是群；旧 workflow 入参不会改变群", async () => {
    const { hob, group } = setup();
    try {
      const topic = hob.runtime.groups.createTopic(group.id, "导出筛选", "user");
      expect(said(await run(hob, "hob", "update_group", { groupId: topic.id, name: "改名" }))).toBe(`${topic.id} 是话题，不是群；改话题名用 manage_topic。`);
      expect(said(await run(hob, "hob", "update_group", { groupId: group.id, workflow: "none" }))).toBe("没有要改的项：至少填一项和现在不一样的。");
      expect(hob.runtime.store.group(group.id)?.workflow).toBeUndefined();
      expect(said(await run(hob, "hob", "update_group", { groupId: "nope", name: "x" }))).toBe("没有这个群：nope");
    } finally { hob.close(); }
  });
});

describe("manage_topic", () => {
  it("open：不是群主也能开，不转消息；在本群会话说开这个群的话题时让用 open_topic", async () => {
    const { hob, group } = setup();
    try {
      const other = hob.runtime.groups.create({ name: "设备运维", purpose: "设备", ownerId: "ops", members: ["ops"] });
      const result = await run(hob, "hob", "manage_topic", { action: "open", groupId: other.id, title: "NAS 备份" });
      const topic = hob.runtime.store.groups().find((item) => item.name === "NAS 备份")!;
      expect(said(result)).toBe(`已创建话题「NAS 备份」（${topic.id}）。`);
      expect(topic.parentId).toBe(other.id);
      // 没有把用户的话转进去
      expect(hob.runtime.groups.timeline(other.id).filter((item) => item.kind === "user")).toHaveLength(0);
      expect(notesOf(hob, other.id)).toContain("Hob创建了话题「NAS 备份」");
      expect(hobNotes(hob)).toContain("已在设备运维创建了话题「NAS 备份」");
      expect(hob.runtime.router.items("hob").items).toContainEqual(expect.objectContaining({ kind: "note", text: "已在设备运维创建了话题「NAS 备份」", targetGroupId: other.id }));
      expect(hob.runtime.store.groupItems(other.id)).toContainEqual(expect.objectContaining({ kind: "note", text: "Hob创建了话题「NAS 备份」", targetGroupId: other.id }));
      // Hob 是这个群的群主，又在这个群的会话里
      expect(said(await run(hob, "hob", "manage_topic", { action: "open", groupId: group.id, title: "新话题" }, group.id))).toBe("在这个群创建话题用 open_topic，它会把你的交接说明放进话题。");
    } finally { hob.close(); }
  });

  it("close / reopen / rename", async () => {
    const { hob, group } = setup();
    try {
      const topic = hob.runtime.groups.createTopic(group.id, "导出筛选", "user");
      expect(said(await run(hob, "hob", "manage_topic", { action: "close", topicId: topic.id }))).toBe("已关闭话题「导出筛选」。");
      // 助手在别处关话题、没写结论：关闭说明写清是助手关的，不写「你」
      expect(hob.runtime.store.group(topic.id)).toMatchObject({ closeNote: "「Hob」关闭了这个话题" });
      expect(said(await run(hob, "hob", "manage_topic", { action: "close", topicId: topic.id, note: "筛选做完了" }))).toBe("已关闭话题「导出筛选」。");
      expect(hob.runtime.store.group(topic.id)).toMatchObject({ closeNote: "筛选做完了" });
      expect(notesOf(hob, group.id)).toContain("Hob关闭了话题「导出筛选」");
      expect(said(await run(hob, "hob", "manage_topic", { action: "reopen", topicId: topic.id }))).toBe("已重新打开话题「导出筛选」。");
      expect(hob.runtime.store.group(topic.id)?.closedAt).toBeUndefined();
      expect(notesOf(hob, group.id)).toContain("Hob重新打开了话题「导出筛选」");
      expect(said(await run(hob, "hob", "manage_topic", { action: "rename", topicId: topic.id, title: "导出按月筛选" }))).toBe("已把话题改名为「导出按月筛选」。");
      expect(hob.runtime.store.group(topic.id)?.name).toBe("导出按月筛选");
      expect(notesOf(hob, group.id)).toContain("Hob将话题改名为「导出按月筛选」");
      for (const text of ["已关闭交付小组的话题「导出筛选」", "已重新打开交付小组的话题「导出筛选」", "已将交付小组的话题「导出筛选」改名为「导出按月筛选」"]) {
        expect(hob.runtime.router.items("hob").items).toContainEqual(expect.objectContaining({ kind: "note", text, targetGroupId: group.id }));
      }
      for (const text of ["Hob关闭了话题「导出筛选」", "Hob重新打开了话题「导出筛选」", "Hob将话题改名为「导出按月筛选」"]) {
        expect(hob.runtime.store.groupItems(group.id)).toContainEqual(expect.objectContaining({ kind: "note", text, targetGroupId: group.id }));
      }
      expect(said(await run(hob, "hob", "manage_topic", { action: "close", topicId: "nope" }))).toBe("没有这个话题：nope");
      expect(said(await run(hob, "hob", "manage_topic", { action: "open", groupId: "nope", title: "x" }))).toBe("没有这个群：nope");
      expect(said(await run(hob, "hob", "manage_topic", { action: "rename", topicId: group.id, title: "改名" }))).toBe(`${group.id} 是群，不是话题；改群名用 update_group。`);
      expect(said(await run(hob, "hob", "manage_topic", { action: "啥", topicId: topic.id }))).toBe("action 要填 open、close、reopen 或 rename，收到「啥」。");
    } finally { hob.close(); }
  });
});

describe("七个老工具带 assistantId", () => {
  it("规则、定时、技能改的是那个助手的", async () => {
    const { hob } = setup();
    try {
      expect(said(await run(hob, "hob", "set_rule", { text: "发公众号前先问我", assistantId: "write" }))).toMatch(/^已记录规则。.*设置没有变.*后台功能.*update_settings/);
      expect(hob.runtime.store.rules("write")).toMatchObject([{ text: "发公众号前先问我" }]);
      expect(hob.runtime.store.rules("hob")).toEqual([]);
      expect(hobNotes(hob)).toContain("已记入写作的规则 · 发公众号前先问我");

      const setRuleTool = buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "set_rule")!;
      expect(setRuleTool.parameters.properties).not.toHaveProperty("mode");
      expect(setRuleTool.parameters.properties.text.description).toBe("规则原文，一行完整的话");
      expect(setRuleTool.description).toBe(
        "记下用户定的一条规则。text 写成一行完整的话，照用户的原意写：要怎么做、什么情况下先问他，单独读这一行也明白该怎么做，比如「发布公众号前先问我」「BUG 修好、验证通过后直接合并 PR」。",
      );

      await run(hob, "hob", "create_routine", { name: "周报", instruction: "写周报", schedules: ["0 17 * * 5"], assistantId: "write" });
      const created = hob.runtime.store.routines().find((item) => item.name === "周报")!;
      expect(created.assistantId).toBe("write");
      // id 填错了：失败里列出现有的，带 id
      expect(said(await run(hob, "hob", "update_routine", { routineId: "r-周报", name: "每周周报", assistantId: "write" }))).toContain(`没有这个定时任务：r-周报。「写作」现在的定时任务：「周报」（${created.id}）。`);
      expect(said(await run(hob, "hob", "update_routine", { routineId: created.id, name: "每周周报", assistantId: "write" }))).toContain("已修改");
      expect(hob.runtime.store.routine(created.id)?.name).toBe("每周周报");
      expect(said(await run(hob, "hob", "delete_routine", { routineId: created.id, assistantId: "write" }))).toBe("已删除「每周周报」。「写作」现在没有定时任务。");
      expect(hob.runtime.store.routine(created.id)).toBeUndefined();

      saveAssistantSkill(hob.home, "write", { name: "weekly", title: "每周周报", description: "写周报", content: "步骤一" });
      expect(said(await run(hob, "hob", "save_skill", { name: "weekly", edits: [{ old: "步骤一", new: "步骤二" }], assistantId: "write" }))).toBe("已存技能「每周周报」（weekly），第 2 版，是你的。");
      expect(said(await run(hob, "hob", "delete_skill", { name: "weekly", assistantId: "write" }))).toContain("已删除技能");
      expect(await run(hob, "hob", "set_rule", { text: "别的", assistantId: "nope" })).toMatchObject({ isError: true, content: [{ text: "没有这个助手：nope" }] });
      expect(said(await run(hob, "hob", "remove_rule", { ruleId: "r-x", assistantId: "write" }))).toBe("没有这条规则。");
    } finally { hob.close(); }
  });

  it("不填 assistantId 还是自己的", async () => {
    const { hob } = setup();
    try {
      await run(hob, "hob", "set_rule", { text: "重启服务后直接验证状态" });
      expect(hob.runtime.store.rules("hob")).toMatchObject([{ text: "重启服务后直接验证状态" }]);
      expect(hob.runtime.store.rules("write")).toEqual([]);
      expect(hobNotes(hob)).toContain("已记入Hob的规则 · 重启服务后直接验证状态");
    } finally { hob.close(); }
  });
});

describe("系统提示词", () => {
  it("「助手」每行不带详细职责，管理那段后面接挑群主；「群」一节写负责什么、群主和成员", () => {
    const { hob, group } = setup();
    try {
      const write = hob.runtime.store.assistant("write")!;
      hob.runtime.store.saveAssistant({ ...write, dutyLong: "每周写周报。" });
      const { timezone, aboutYou } = hob.runtime.settings.settings.general;
      const prompt = buildSystemPrompt(hob.runtime.store, "hob", { timezone, aboutYou, memory: "off" });
      expect(prompt).toContain("\n- 服务器（ops）：机器\n");
      expect(prompt).toContain("\n- 写作（write）：周报和文章\n");
      expect(prompt).not.toContain("周报和文章。每周写周报。");
      expect(prompt).toContain(ADMIN_LINE);
      expect(ADMIN_LINE).toBe("助手、群和话题，你都能直接创建和修改，和用户在界面上操作一样。用户要你修改的，直接修改，完成后说一句修改了什么。你自己觉得该修改的，比如同类的事反复出现又没有合适的助手管、某个群缺了该在的成员，先跟用户说你的想法，用户同意了再修改。归档助手和群、助手能用的能力（运行命令、修改文件、生成图片），由用户在界面上操作。");
      expect(prompt).toContain(`\n## 群\n`);
      expect(prompt).toContain(`- 交付小组（${group.id}）：职责：一起做软件；群主 Hob；成员 Hob、服务器、写作`);
      expect(prompt).not.toContain("propose_assistant");
      // 话题不列；所有助手的单聊都能看到群概况
      hob.runtime.groups.createTopic(group.id, "导出筛选", "user");
      expect(buildSystemPrompt(hob.runtime.store, "hob", { timezone, aboutYou, memory: "off" })).not.toContain("导出筛选");
      expect(buildSystemPrompt(hob.runtime.store, "ops", { timezone, aboutYou, memory: "off" })).toContain("## 群");
      // 群会话不带单聊的助手转交区，群主带有群外助手转交提示，普通成员没有
      expect(buildSystemPrompt(hob.runtime.store, "hob", { timezone, aboutYou, memory: "off", group })).not.toContain("\n## 助手\n");
      expect(buildSystemPrompt(hob.runtime.store, "hob", { timezone, aboutYou, memory: "off", group })).toContain("## 群外助手");
      expect(buildSystemPrompt(hob.runtime.store, "hob", { timezone, aboutYou, memory: "off", group })).toContain("message_assistant");
      expect(buildSystemPrompt(hob.runtime.store, "ops", { timezone, aboutYou, memory: "off", group })).not.toContain("\n## 助手\n");
      expect(buildSystemPrompt(hob.runtime.store, "ops", { timezone, aboutYou, memory: "off", group })).not.toContain("## 群外助手");
    } finally { hob.close(); }
  });
});
