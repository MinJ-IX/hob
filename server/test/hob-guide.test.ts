import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  BACKGROUND_MODEL_CATEGORIES,
  BACKGROUND_MODEL_FALLBACK,
  BACKGROUND_MODEL_LABELS,
} from "../../shared/background.ts";
import { PLUGIN_HOOK_EVENTS, PLUGIN_HOOK_FIELDS } from "../../shared/plugin-hooks.ts";
import { SETTINGS_SECTIONS } from "../../web/src/route.ts";
import { sectionLabel } from "../../web/src/settings-nav.ts";
import { SETTINGS_AREAS } from "../src/settings-areas.ts";
import { STATIC_KIOKU_TOOLS } from "../src/memory/providers/kioku-tools.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { READ_TOOL_OUTPUT_TOOL_NAME } from "../src/compaction/index.ts";
import { DesktopToolSession } from "../src/desktop-tools.ts";
import { searchTools } from "../src/search.ts";
import { hobBuiltinSkillFile, hobBuiltinSkillsDir, visibleSkills } from "../src/skills.ts";
import { makeHob } from "./helpers.ts";

const GUIDE_DIR = join(hobBuiltinSkillsDir(), "hob-guide");
const REFERENCES_DIR = join(GUIDE_DIR, "references");

/** 文档中以反引号出现的非工具名下划线标识符（如工具参数名 prop_art）。 */
const KNOWN_NON_TOOL_TOKENS = new Set(["prop_art"]);

const REQUIRED_SECTIONS = ["## 是什么", "## 在哪", "## 怎么用", "## 助手能代办什么", "## 常见情况"];

const REQUIRED_ENTRANCES = [
  "nav/home",
  "nav/feed",
  "nav/apps",
  "nav/stars",
  "nav/knowledge",
  "nav/plugins",
  "nav/settings",
  "nav/chats",
  "panel/assistant",
  "panel/group",
  "panel/routines",
  "panel/jobs",
  "auth/login",
];

const REQUIRED_AREAS = SETTINGS_AREAS.map((area) => area.id);

function parseCovers(content: string): string[] {
  const firstLine = content.split("\n", 1)[0] ?? "";
  const match = /^<!--\s*covers:\s*(.+?)\s*-->$/.exec(firstLine.trim());
  if (!match) return [];
  return match[1]!.split(",").map((item) => item.trim()).filter(Boolean);
}

describe("自带技能 hob-guide", () => {
  it("SKILL.md 在自带清单中，字数在 2000 以内，且无能力限制", () => {
    const file = hobBuiltinSkillFile("hob-guide");
    expect(existsSync(file)).toBe(true);
    const raw = readFileSync(file, "utf8");
    // 元数据列全来源路径；导航正文的长度约束不计算 frontmatter。
    expect([...raw.replace(/^---\n[\s\S]*?\n---\n/, "")].length).toBeLessThanOrEqual(2000);

    const parsed = parseFrontmatter<{ name?: string; description?: string; metadata?: { title?: string; requires?: unknown } }>(raw);
    expect(parsed.frontmatter.name).toBe("hob-guide");
    expect(parsed.frontmatter.metadata?.title).toBe("Hob 使用手册");
    expect(parsed.frontmatter.metadata?.requires).toBeUndefined();
    expect(parsed.frontmatter.description).toContain("用户问 Hob 自己的功能怎么用、在哪设置");

    const hob = makeHob();
    try {
      const store = hob.runtime.store;
      const base = store.assistant("hob")!;
      store.saveAssistant({
        ...base,
        id: "reader",
        name: "只读助手",
        duty: "测试",
        primary: false,
        pinned: false,
        abilities: { exec: false, write: false, image: false },
      });
      const primarySkills = visibleSkills(hob.runtime, "hob");
      const readerSkills = visibleSkills(hob.runtime, "reader");
      expect(primarySkills).toContainEqual(
        expect.objectContaining({ name: "hob-guide", title: "Hob 使用手册", source: "builtin", editable: false, path: file }),
      );
      expect(readerSkills).toContainEqual(expect.objectContaining({ name: "hob-guide", source: "builtin" }));
    } finally {
      hob.close();
    }
  });

  it("SKILL.md 与 references 目录双向对齐，read 工具可读取每一篇", async () => {
    const indexRaw = readFileSync(hobBuiltinSkillFile("hob-guide"), "utf8");
    const linkedFiles = new Set(
      [...indexRaw.matchAll(/references\/([a-z0-9-]+\.md)/g)].map((match) => match[1]!),
    );
    const actualFiles = readdirSync(REFERENCES_DIR).filter((name) => name.endsWith(".md")).sort();

    expect(actualFiles.length).toBeGreaterThan(0);
    expect([...linkedFiles].sort()).toEqual(actualFiles);

    const hob = makeHob();
    try {
      const tools = buildRouterTools(hob.runtime, "hob");
      const readTool = tools.find((tool) => tool.name === "read") as {
        execute: (id: string, params: { path: string; offset?: number }) => Promise<{ content: Array<{ type: string; text?: string }> }>;
      };
      expect(readTool).toBeDefined();

      const indexRes = await readTool.execute("r-index", { path: hobBuiltinSkillFile("hob-guide") });
      expect(indexRes.content[0]?.text).toContain("Hob 使用手册");

      for (const name of actualFiles) {
        const refPath = join(REFERENCES_DIR, name);
        let text = "";
        let offset = 1;
        while (true) {
          const res = await readTool.execute(`r-${name}-${offset}`, { path: refPath, offset });
          const page = res.content[0]?.text ?? "";
          text += page;
          const next = /接着读用 offset=(\d+)/.exec(page);
          if (!next) break;
          expect(Number(next[1])).toBeGreaterThan(offset);
          offset = Number(next[1]);
        }
        expect(text.length, `${name} should not be empty`).toBeGreaterThan(100);
        for (const section of REQUIRED_SECTIONS) {
          expect(text, `${name} missing section ${section}`).toContain(section);
        }
      }
    } finally {
      hob.close();
    }
  });

  it("覆盖全部设置页分区、导航入口与设置区域", () => {
    const actualFiles = readdirSync(REFERENCES_DIR).filter((name) => name.endsWith(".md"));
    const covered = new Set<string>();
    for (const name of actualFiles) {
      const text = readFileSync(join(REFERENCES_DIR, name), "utf8");
      const tags = parseCovers(text);
      expect(tags.length, `${name} must start with <!-- covers: ... -->`).toBeGreaterThan(0);
      for (const tag of tags) covered.add(tag);
    }

    // 没有名字的是托管服务才有的那一页，讲它的在那边自己的技能里
    for (const section of SETTINGS_SECTIONS.filter((id) => sectionLabel(id))) {
      expect(covered.has(`settings/${section}`), `missing coverage for settings/${section}`).toBe(true);
    }
    for (const entrance of REQUIRED_ENTRANCES) {
      expect(covered.has(entrance), `missing coverage for ${entrance}`).toBe(true);
    }
    for (const area of REQUIRED_AREAS) {
      expect(covered.has(`area:${area}`), `missing coverage for area:${area}`).toBe(true);
    }
  });

  it("手册和设置登记表里写的「设置 → 某一块」都是界面上真有的名字", () => {
    const labels = new Set(SETTINGS_SECTIONS.map((id) => sectionLabel(id)));
    const firstSegment = (text: string) => [...text.matchAll(/设置 → ([^\s，。、：；「」『』（）()→`*]+)/g)].map((match) => match[1]!);
    const files = [hobBuiltinSkillFile("hob-guide"), ...readdirSync(REFERENCES_DIR).filter((name) => name.endsWith(".md")).map((name) => join(REFERENCES_DIR, name))];
    for (const file of files) {
      for (const name of firstSegment(readFileSync(file, "utf8"))) expect(labels.has(name), `${file} 写了「设置 → ${name}」，设置页没有这一块`).toBe(true);
    }
    for (const area of SETTINGS_AREAS) {
      for (const name of firstSegment(area.where)) expect(labels.has(name), `设置块 ${area.id} 的 where 写了「设置 → ${name}」`).toBe(true);
    }
  });

  it("手册中提到的工具名均为真实存在的工具", async () => {
    const hob = makeHob();
    try {
      const store = hob.runtime.store;
      const base = store.assistant("hob")!;
      store.saveAssistant({
        ...base,
        id: "worker",
        name: "助手",
        duty: "执行",
        primary: false,
        pinned: false,
        topics: { enabledAt: "2026-12-01T00:00:00Z" },
      });
      const topic = { id: "t-test", assistantId: "worker", name: "测试话题", createdAt: "2026-12-01T00:00:00Z" };
      store.saveAssistantTopic(topic);
      const group = hob.runtime.groups.create({
        name: "测试群",
        purpose: "测试",
        ownerId: "hob",
        members: ["hob", "worker"],
      });
      const groupTopic = hob.runtime.groups.createTopic(group.id, "群话题", "user");
      // 让条件开启的工具（如 fill_new_password、generate_image、web_search、web_fetch）也真实产出来核对
      hob.runtime.desktop.view = () => ({ revision: 1, enabled: true, url: "http://127.0.0.1:6080", deployed: false, tokenConfigured: true });
      hob.runtime.plugins.hasCredentialProvider = () => true;
      hob.runtime.plugins.hasPasswordGenerator = () => true;
      // 399：开了「代填两步验证码」的凭据插件在场时才有 save_2fa_secret
      hob.runtime.plugins.credentialProviders = (_assistant: string, role?: string) => role === "save" || role === "list" ? [{ pluginId: "vault", providerName: "密码库", service: "vault", tool: `credentials_${role}`, role: role as "save" | "list" }] : [];
      hob.runtime.plugins.fillsTotp = () => true;
      // 400：有声明了能存取通行密钥的插件在场时才有 add_passkey
      hob.runtime.plugins.credentialRolesForPlugin = () => ["list", "secret", "save"];
      hob.runtime.plugins.supportsPasskeys = () => true;
      hob.runtime.settings.setImage(hob.runtime.settings.get().revision, { source: "openai", baseUrl: "http://127.0.0.1:8080/v1", model: "gpt-image-1" });

      const desktopSession = new DesktopToolSession(hob.runtime, "hob");
      const realTools = new Set<string>([
        "copy_files", // 接入了电脑才有，见 computer-tools.test.ts
        ...buildRouterTools(hob.runtime, "hob").map((t) => t.name),
        ...buildRouterTools(hob.runtime, "worker").map((t) => t.name),
        ...buildRouterTools(hob.runtime, "worker", { topicId: topic.id }).map((t) => t.name),
        ...buildRouterTools(hob.runtime, "hob", { groupId: group.id }).map((t) => t.name),
        ...buildRouterTools(hob.runtime, "hob", { groupId: groupTopic.id }).map((t) => t.name),
        ...desktopSession.tools().map((t) => t.name),
        desktopSession.appTool().name,
        ...searchTools(hob.home, () => [{ name: "searxng", enabled: true, baseUrl: "http://127.0.0.1:8888" }]).map((t) => t.name),
        ...STATIC_KIOKU_TOOLS.map((t) => t.name),
        READ_TOOL_OUTPUT_TOOL_NAME,
      ]);
      await desktopSession.dispose();

      const files = [
        hobBuiltinSkillFile("hob-guide"),
        ...readdirSync(REFERENCES_DIR)
          .filter((name) => name.endsWith(".md"))
          .map((name) => join(REFERENCES_DIR, name)),
      ];

      for (const file of files) {
        const text = readFileSync(file, "utf8");
        for (const match of text.matchAll(/`([a-z][a-z0-9_]+)`/g)) {
          const token = match[1]!;
          if (!token.includes("_")) continue;
          if (KNOWN_NON_TOOL_TOKENS.has(token)) continue;
          expect(realTools.has(token), `unknown tool name "${token}" in ${file}`).toBe(true);
        }
        if (text.includes("`login`")) {
          expect(realTools.has("login")).toBe(true);
        }
      }
    } finally {
      hob.close();
    }
  });

  it("系统提示词在主助手单聊与其他会话中分别给出对应说明", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const store = hob.runtime.store;
      const base = store.assistant("hob")!;
      store.saveAssistant({
        ...base,
        id: "ops",
        name: "运维",
        duty: "运维",
        primary: false,
        pinned: false,
      });
      const group = hob.runtime.groups.create({
        name: "协同群",
        purpose: "协同",
        ownerId: "hob",
        members: ["hob", "ops"],
      });
      const opts = { timezone: "Asia/Shanghai", aboutYou: { name: "", language: "", notes: "" }, memory: "off" as const };
      const primaryPrompt = buildSystemPrompt(store, "hob", opts);
      const otherPrompt = buildSystemPrompt(store, "ops", opts);
      const groupPrompt = buildSystemPrompt(store, "hob", { ...opts, group });

      const expectedPrimary = "用户问 Hob 自己的功能怎么用、在哪设置，或者要你帮他调整、操作 Hob 本身（比如备份恢复、改密码、更新），先读技能「Hob 使用手册」（hob-guide）：每项功能是什么、在界面哪里、你能直接代办哪些，都在里面。Hob 的设置你能直接看和改（show_settings、update_settings），用户说了要怎么改，就替他改好，改完告诉他改了什么。";
      const expectedOther = "用户问 Hob 自己的功能怎么用、在哪设置，先读技能「Hob 使用手册」（hob-guide）再回答。要改 Hob 的设置，告诉用户在界面哪里改，或者请他找主助手代办。";

      expect(primaryPrompt).toContain(expectedPrimary);
      expect(otherPrompt).toContain(expectedOther);
      expect(otherPrompt).not.toContain("show_settings、update_settings");
      expect(groupPrompt).toContain(expectedOther);
      expect(groupPrompt).not.toContain("show_settings、update_settings");
    } finally {
      hob.close();
    }
  });

  it("models-and-providers.md 中的后台功能模型分类清单与代码一致", () => {
    const text = readFileSync(join(REFERENCES_DIR, "models-and-providers.md"), "utf8");
    const listedKeys = [...text.matchAll(/- \*\*([^*]+)\*\*（`([a-z]+)`）：([^\n]+)/g)].map((match) => ({
      label: match[1]!,
      key: match[2]!,
      body: match[3]!,
    }));
    expect(listedKeys.map((item) => item.key)).toEqual([...BACKGROUND_MODEL_CATEGORIES]);
    for (const item of listedKeys) {
      expect(item.label).toBe(BACKGROUND_MODEL_LABELS[item.key as keyof typeof BACKGROUND_MODEL_LABELS]);
      const fallbackRole = BACKGROUND_MODEL_FALLBACK[item.key as keyof typeof BACKGROUND_MODEL_FALLBACK];
      expect(item.body).toContain(
        fallbackRole === "work"
          ? "跟随任务执行模型"
          : fallbackRole === "session"
            ? "跟随当前会话模型"
            : "对话模型",
      );
    }
  });

  // 用户问「这一版更新了什么」时助手读的是这一篇：发版忘了写，它就只会讲上一版
  it("changelog.md 最上面一节是当前版本", () => {
    const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "../../package.json"), "utf8")) as { version: string };
    const text = readFileSync(join(REFERENCES_DIR, "changelog.md"), "utf8");
    expect(/^## (\d+\.\d+(?:\.\d+)?)$/m.exec(text)?.[1]).toBe(version);
  });

  it("plugin-hooks.md 里的时机和清单字段与代码一致", () => {
    const text = readFileSync(join(REFERENCES_DIR, "plugin-hooks.md"), "utf8");
    const rows = (heading: string) => [...text.split(`### ${heading}`)[1]!.split("\n### ")[0]!.matchAll(/^\| (`[^|]+) \|/gm)].flatMap((row) => [...row[1]!.matchAll(/`([^`]+)`/g)].map((name) => name[1]!));
    expect(rows("时机")).toEqual([...PLUGIN_HOOK_EVENTS]);
    expect(rows("清单").sort()).toEqual([...PLUGIN_HOOK_FIELDS].sort());
  });

  it("home-and-nav.md 里写的进行中说法与上下文进度条和代码一致", () => {
    const text = readFileSync(join(REFERENCES_DIR, "home-and-nav.md"), "utf8");
    const processLine = text.split("\n").find((line) => line.startsWith("- **查看过程**"));
    expect(processLine).toBeTruthy();
    // 举例的说法真在轮换的这组里；已删掉的提醒不再出现在手册里
    expect(processLine).toContain("正在分析…");
    expect(processLine).not.toContain("还在想");
    expect(processLine).not.toContain("想得比较久");
    // 进度条和压缩提示照代码里的字写
    expect(processLine).toContain("已用 N% 上下文");
    expect(processLine).toContain("正在压缩上下文…");
    expect(readFileSync(join(REFERENCES_DIR, "assistants.md"), "utf8")).not.toContain("正在整理对话…");
  });
});
