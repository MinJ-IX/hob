import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { McpError } from "@earendil-works/pi-mcp";
import type { CardRecord } from "../../shared/types.ts";
import { answerApproval, answerCard, retirePluginCards } from "../src/actions.ts";
import { validateCard } from "simple-intelligent-ui";
import { buildElicitationCard, parseElicitationRequest, resolveElicitationAction } from "../src/mcp-elicitation.ts";
import { PluginHost, pluginToolsForAssistant } from "../src/plugin-host.ts";
import { call, makeHob, seedPluginSource, text, waitFor, type TestHob } from "./helpers.ts";
import { readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

const ELICITATION_FIXTURE = fileURLToPath(new URL("./fixtures/mcp-elicitation-fixture.mjs", import.meta.url));

/** 还开着的确认卡 */
const openElicitations = (hob: TestHob) => hob.runtime.store.cards().filter((card) => card.status === "open" && card.plugin?.elicitation);
/** 进程还在不在：只看，不杀 */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const bareHosts: PluginHost[] = [];
const bareHomes: string[] = [];
afterEach(async () => {
  await Promise.all(bareHosts.splice(0).map((host) => host.close()));
  for (const home of bareHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});
/** 一个只装了假 MCP 服务的 PluginHost，用来数连接、看进程 */
function bareHost(spareIdleMs: number): PluginHost {
  const home = mkdtempSync(join(tmpdir(), "hob-elicit-pool-"));
  bareHomes.push(home);
  seedPluginSource(home);
  const host = new PluginHost(home, undefined, undefined, spareIdleMs);
  bareHosts.push(host);
  host.store.addCustom("sample", { command: process.execPath, args: [ELICITATION_FIXTURE] });
  return host;
}

async function setupElicitationPlugin(hob: ReturnType<typeof makeHob>, service: Record<string, unknown> = {}) {
  seedPluginSource(hob.home);
  const host = hob.runtime.plugins;
  host.store.install("github");
  host.store.saveConfig("github", { GITHUB_PERSONAL_ACCESS_TOKEN: "fixture-token" });
  writeFileSync(
    join(hob.home, "plugins/github/mcp.json"),
    JSON.stringify({ mcpServers: { ops: { command: process.execPath, args: [ELICITATION_FIXTURE], ...service } } }),
  );
  await host.start();
  return host;
}

describe("mcp elicitation parser and card builder", () => {
  it("parses form and url elicitation requests and generates valid plugin cards", () => {
    const formParsed = parseElicitationRequest({
      message: "请填写变更信息",
      requestedSchema: {
        type: "object",
        properties: {
          title: { type: "string", title: "标题", minLength: 2, maxLength: 20 },
          env: { type: "string", title: "环境", enum: ["dev", "prod"], enumNames: ["开发", "生产"], default: "dev" },
          count: { type: "integer", title: "实例数", minimum: 1, maximum: 10 },
          confirm: { type: "boolean", title: "二次确认", default: true },
          day: { type: "string", title: "日期", format: "date", default: "2026-11-27" },
          tags: { type: "array", title: "标签", items: { type: "string", enum: ["a", "b"] } },
          token: { type: "string", title: "口令", format: "password" },
        },
        required: ["title", "count"],
      },
    });
    const formCard = buildElicitationCard(formParsed, "OrbitKit");
    expect(validateCard(formCard, { mode: "plugin" }).ok).toBe(true);
    // 拒绝/取消按钮在 form 外面，不阻塞必填校验
    expect(formCard.body.elements.some((el) => el.tag === "form")).toBe(true);
    expect(formCard.body.elements.filter((el) => el.tag === "button")).toHaveLength(2);

    const urlParsed = parseElicitationRequest({
      message: "请完成 SSO 认证",
      url: "https://sso.example.com/login",
      elicitationId: "sso-1",
    });
    expect(urlParsed.mode).toBe("url");
    const urlCard = buildElicitationCard(urlParsed, "OrbitKit");
    expect(validateCard(urlCard, { mode: "plugin" }).ok).toBe(true);
    expect(urlCard.header?.subtitle).toBe("目标网站：sso.example.com");
    expect(urlCard.body.elements.filter((el) => el.tag === "button")).toHaveLength(4);

    // 单个必填 oneOf 字段（比如审批类工具的 允许一次 / 本会话允许 / 拒绝）直接渲染成一键按钮，避免“选 chip + 点提交 + 两个拒绝”
    const singleChoiceParsed = parseElicitationRequest({
      message: "在 demo-host 上清理临时目录 /tmp/cache",
      requestedSchema: {
        type: "object",
        properties: {
          decision: {
            type: "string",
            title: "决定",
            oneOf: [
              { const: "allow", title: "允许一次" },
              { const: "allowAll", title: "本会话允许" },
              { const: "deny", title: "拒绝" },
            ],
          },
        },
        required: ["decision"],
      },
    });
    const singleCard = buildElicitationCard(singleChoiceParsed, "OrbitKit");
    expect(validateCard(singleCard, { mode: "plugin" }).ok).toBe(true);
    expect(singleCard.body.elements.some((el) => el.tag === "form")).toBe(false);
    const singleButtons = singleCard.body.elements.filter((el) => el.tag === "button");
    expect(singleButtons).toHaveLength(4);
    expect(singleButtons.map((b) => b.type)).toEqual(["primary_filled", "default", "danger", "default"]);
    const picked = resolveElicitationAction(singleChoiceParsed, {
      action: { tag: "button", elicitation_action: "accept", elicitation_choice_field: "decision", elicitation_choice_value: "allowAll" },
      button_text: "本会话允许",
    });
    expect(picked).toEqual({
      ok: true,
      mcpResult: { action: "accept", content: { decision: "allowAll" } },
      cardResult: {
        action: { tag: "button", elicitation_action: "accept", elicitation_choice_field: "decision", elicitation_choice_value: "allowAll" },
        buttonText: "本会话允许",
      },
    });

    // 校验非法输入
    const invalid = resolveElicitationAction(formParsed, {
      action: { tag: "button", elicitation_action: "accept" },
      form_value: { title: "a", count: 1.5 },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors.title).toContain("2");
      expect(invalid.errors.count).toBe("请输入整数");
    }

    // 校验合法输入与密码脱敏
    const valid = resolveElicitationAction(formParsed, {
      action: { tag: "button", elicitation_action: "accept" },
      form_value: { title: "重启服务", env: "prod", count: "3", confirm: true, tags: ["a"], token: "s3cr3t" },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.mcpResult).toEqual({
        action: "accept",
        content: { title: "重启服务", env: "prod", count: 3, confirm: true, day: "2026-11-27", tags: ["a"], token: "s3cr3t" },
      });
      expect(valid.cardResult.fields?.token).toBe("••••••");
      expect(valid.cardResult.fields?.env).toBe("生产");
      expect(valid.cardResult.values?.env).toBe("prod");
      expect(valid.cardResult.values?.token).toBe("••••••");
    }
  });

  it("rejects malformed elicitation params and unsupported required fields with McpError, leaves format checks to the server", () => {
    expect(() => parseElicitationRequest(null)).toThrow(McpError);
    expect(() => parseElicitationRequest({ message: "   " })).toThrow(McpError);
    expect(() => parseElicitationRequest({ mode: "url", message: "open", url: "javascript:alert(1)" })).toThrow(McpError);
    expect(() => parseElicitationRequest({ mode: "url", message: "phish", url: "https://github.com@evil.com/auth" })).toThrow(McpError);
    expect(() => parseElicitationRequest({ mode: "unknown", message: "hi" })).toThrow(McpError);
    expect(() => parseElicitationRequest({
      message: "bad schema",
      requestedSchema: { type: "object", properties: { nested: { type: "object" } }, required: ["nested"] },
    })).toThrow(McpError);
    expect(() => parseElicitationRequest({
      message: "bad array",
      requestedSchema: { type: "object", properties: { items: { type: "array", items: { type: "string" } } }, required: ["items"] },
    })).toThrow(McpError);

    // 空白枚举值会被过滤、date-time 默认值会被归一化
    const dateParsed = parseElicitationRequest({
      message: "执行命令含 secret-abc",
      requestedSchema: {
        type: "object",
        properties: {
          day: { type: "string", format: "date" },
          at: { type: "string", format: "date-time", default: "2026-11-27T19:00:00Z" },
          choice: { type: "string", enum: ["   ", "ok"] },
        },
        required: ["day", "at"],
      },
    });
    const dateCard = buildElicitationCard(dateParsed, "OrbitKit", (str) => str.replace("secret-abc", "[已隐藏]"));
    expect(validateCard(dateCard, { mode: "plugin" }).ok).toBe(true);
    expect(JSON.stringify(dateCard)).not.toContain("secret-abc");
    expect(JSON.stringify(dateCard)).toContain("2026-11-27T19:00:00");
    expect(JSON.stringify(dateCard)).not.toContain("2026-11-27T19:00:00Z");

    // 邮箱、网址、日期、正则这些格式由服务端校验 content，这里原样交过去
    const anyFormat = resolveElicitationAction(dateParsed, {
      action: { tag: "button", elicitation_action: "accept" },
      form_value: { day: "2026-02-30", at: "whenever" },
    });
    expect(anyFormat).toEqual({
      ok: true,
      mcpResult: { action: "accept", content: { day: "2026-02-30", at: "whenever" } },
      cardResult: { action: { tag: "button", elicitation_action: "accept" }, buttonText: "已提交", fields: { day: "2026-02-30", at: "whenever" } },
    });

    // exclusiveMinimum/Maximum 与 default 回退校验
    const strictParsed = parseElicitationRequest({
      message: "严格参数",
      requestedSchema: {
        type: "object",
        properties: {
          ratio: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
          region: { type: "string", default: "cn-east" },
        },
        required: ["ratio", "region"],
      },
    });
    const strictBad = resolveElicitationAction(strictParsed, {
      action: { tag: "button", elicitation_action: "accept" },
      form_value: { ratio: 0 },
    });
    expect(strictBad.ok).toBe(false);
    if (!strictBad.ok) expect(strictBad.errors.ratio).toBe("必须大于 0");
    const strictGood = resolveElicitationAction(strictParsed, {
      action: { tag: "button", elicitation_action: "accept" },
      form_value: { ratio: 0.5 },
    });
    expect(strictGood.ok).toBe(true);
    if (strictGood.ok) {
      expect(strictGood.mcpResult).toEqual({
        action: "accept",
        content: { ratio: 0.5, region: "cn-east" },
      });
    }
  });

  it("url 模式的说明按纯文本显示，纯 http 的地址在主机名那一行标明没有加密", () => {
    const https = buildElicitationCard(
      parseElicitationRequest({ mode: "url", message: "请到 [登录页](https://looks-harmless.example) 完成验证", url: "https://sso.example.com/login" }),
      "OrbitKit",
    );
    expect(https.header?.subtitle).toBe("目标网站：sso.example.com");
    // 说明不按 markdown 渲染：链接文字伪装不成别的网址
    expect(https.body.elements[0]).toEqual({ tag: "div", text: "请到 [登录页](https://looks-harmless.example) 完成验证" });
    const http = buildElicitationCard(parseElicitationRequest({ mode: "url", message: "打开页面", url: "http://portal.example.com/setup" }), "OrbitKit");
    expect(http.header?.subtitle).toBe("目标网站：portal.example.com（没有加密）");
    expect(validateCard(http, { mode: "plugin" }).ok).toBe(true);
  });

  it("敏感字段的默认值不进卡片，敏感的数字、多选在结果里和字符串一样打码", () => {
    const parsed = parseElicitationRequest({
      message: "填写凭据",
      requestedSchema: {
        type: "object",
        properties: {
          pin: { type: "integer", title: "数字口令", writeOnly: true, default: 1234 },
          token: { type: "string", title: "令牌", format: "password", default: "abcd" },
          scopes: { type: "array", title: "范围", writeOnly: true, items: { type: "string", enum: ["read", "write"] }, default: ["read"] },
          retries: { type: "integer", title: "重试次数", default: 3 },
        },
      },
    });
    const [pin, token, scopes, retries] = buildElicitationCard(parsed, "OrbitKit").body.elements.find((el) => el.tag === "form")!.elements as Record<string, unknown>[];
    // 卡片会存盘：敏感字段的默认值不写进去，默认值只在服务端解析时用
    expect(pin).not.toHaveProperty("default_value");
    expect(token).not.toHaveProperty("default_value");
    expect(scopes).not.toHaveProperty("initial_options");
    expect(retries).toMatchObject({ name: "retries", default_value: 3 });
    const outcome = resolveElicitationAction(parsed, { action: { tag: "button", elicitation_action: "accept" }, form_value: { pin: "2468" } });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.mcpResult).toEqual({ action: "accept", content: { pin: 2468, token: "abcd", scopes: ["read"], retries: 3 } });
      expect(outcome.cardResult.fields).toEqual({ pin: "••••••", token: "••••••", scopes: "••••••", retries: 3 });
    }
  });
});

describe("mcp elicitation runtime flow", () => {
  it("advertises elicitation capability and resolves pure approval cards in main chat", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const host = await setupElicitationPlugin(hob);
      const capTool = pluginToolsForAssistant(host, "hob").find((tool) => tool.name === "github_capabilities")!;
      const capResult = await capTool.execute("cap-1", {}) as { content: { text?: string }[] };
      expect(JSON.parse(capResult.content[0]?.text ?? "{}")).toMatchObject({ elicitation: { form: {}, url: {} } });

      // 无交互上下文的直接工具调用应礼貌 decline
      const directConfirm = pluginToolsForAssistant(host, "hob").find((tool) => tool.name === "github_confirm_exec")!;
      const declined = await directConfirm.execute("direct-1", { command: "ls" }) as { content: { text?: string }[] };
      expect(JSON.parse(declined.content[0]?.text ?? "{}")).toEqual({ command: "ls", elicit: { action: "decline" } });

      // 主对话触发 elicitation 卡片 -> 用户点允许 -> 同一次 tool call 直接拿到结果
      let confirmResultText = "";
      hob.faux.setResponses([
        call("github_confirm_exec", { command: "systemctl restart nginx" }),
        (context) => {
          const last = context.messages.findLast((m) => m.role === "toolResult");
          confirmResultText = last && "content" in last ? (last.content as { text?: string }[]).map((b) => b.text ?? "").join("") : "";
          return text("已重启完成");
        },
      ]);
      const sendPromise = hob.runtime.router.send("hob", { text: "帮我重启 nginx" });
      await vi.waitFor(() => expect(hob.runtime.store.cards().some((c) => c.status === "open" && c.plugin?.elicitation)).toBe(true), { timeout: 5000 });
      const card = hob.runtime.store.cards().find((c) => c.status === "open" && c.plugin?.elicitation)!;
      expect(card.owner).toEqual({ type: "plugin", pluginId: "github", assistantId: "hob" });

      const answer = await answerCard(hob.runtime, card.id, {
        action: { tag: "button", elicitation_action: "accept" },
        button_text: "允许",
      });
      expect(answer.status).toBe(200);
      expect(hob.runtime.store.card(card.id)).toMatchObject({ status: "done", result: { buttonText: "允许" } });

      await sendPromise;
      await hob.runtime.router.waitIdle("hob");
      expect(JSON.parse(confirmResultText)).toEqual({ command: "systemctl restart nginx", elicit: { action: "accept", content: {} } });
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("validates form elicitation in-place, masks secrets on disk, and supports url and chained elicitations", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await setupElicitationPlugin(hob);

      // 1. 表单校验报错 -> 修正后提交 -> 密码不落盘
      let formToolText = "";
      hob.faux.setResponses([
        call("github_form_exec", {}),
        (context) => {
          const last = context.messages.findLast((m) => m.role === "toolResult");
          formToolText = last && "content" in last ? (last.content as { text?: string }[]).map((b) => b.text ?? "").join("") : "";
          return text("发布完成");
        },
      ]);
      const formTurn = hob.runtime.router.send("hob", { text: "执行发布" });
      await vi.waitFor(() => expect(hob.runtime.store.cards().some((c) => c.status === "open" && c.plugin?.elicitation)).toBe(true), { timeout: 5000 });
      const formCard = hob.runtime.store.cards().find((c) => c.status === "open" && c.plugin?.elicitation)!;

      const badSubmit = await answerCard(hob.runtime, formCard.id, {
        action: { tag: "button", elicitation_action: "accept" },
        button_text: "提交",
        form_value: { reason: "x", env: "prod", retries: "99" },
      });
      expect(badSubmit.status).toBe(200);
      expect(hob.runtime.store.card(formCard.id)).toMatchObject({
        status: "open",
        feedback: { errors: { reason: "至少 3 个字", retries: "不能大于 5" } },
      });

      const goodSubmit = await answerCard(hob.runtime, formCard.id, {
        action: { tag: "button", elicitation_action: "accept" },
        button_text: "提交",
        form_value: { reason: "紧急修复线上问题", env: "prod", retries: "3", dryRun: true, tags: ["canary", "notify"], secret: "super-secret-pass" },
      });
      expect(goodSubmit.status).toBe(200);
      await formTurn;
      await hob.runtime.router.waitIdle("hob");

      const persisted = readFileSync(join(hob.home, "assistants/hob/cards.json"), "utf8");
      expect(persisted).not.toContain("super-secret-pass");
      expect(JSON.parse(formToolText)).toEqual({
        action: "accept",
        content: { reason: "紧急修复线上问题", env: "prod", retries: 3, dryRun: true, tags: ["canary", "notify"], secret: "super-secret-pass" },
      });

      // 2. URL 模式
      let urlToolText = "";
      hob.faux.setResponses([
        call("github_url_auth", {}),
        (context) => {
          const last = context.messages.findLast((m) => m.role === "toolResult");
          urlToolText = last && "content" in last ? (last.content as { text?: string }[]).map((b) => b.text ?? "").join("") : "";
          return text("认证通过");
        },
      ]);
      const urlTurn = hob.runtime.router.send("hob", { text: "做外部认证" });
      await vi.waitFor(() => expect(hob.runtime.store.cards().some((c) => c.status === "open" && c.plugin?.elicitation)).toBe(true), { timeout: 5000 });
      const urlCard = hob.runtime.store.cards().find((c) => c.status === "open" && c.plugin?.elicitation)!;
      expect(urlCard.card.body.elements.some((el) => el.tag === "button" && el.behaviors?.some((b) => b.type === "open_url"))).toBe(true);
      await answerCard(hob.runtime, urlCard.id, { action: { tag: "button", elicitation_action: "accept" }, button_text: "已完成" });
      await urlTurn;
      await hob.runtime.router.waitIdle("hob");
      expect(JSON.parse(urlToolText)).toEqual({ action: "accept" });

      // 3. 连续追问（单次工具调用两次 elicitation）
      let chainText = "";
      hob.faux.setResponses([
        call("github_chained_exec", {}),
        (context) => {
          const last = context.messages.findLast((m) => m.role === "toolResult");
          chainText = last && "content" in last ? (last.content as { text?: string }[]).map((b) => b.text ?? "").join("") : "";
          return text("两步都确认完了");
        },
      ]);
      const chainTurn = hob.runtime.router.send("hob", { text: "重启 node-a" });
      await vi.waitFor(() => expect(hob.runtime.store.cards().some((c) => c.status === "open" && c.plugin?.elicitation)).toBe(true), { timeout: 5000 });
      const firstCard = hob.runtime.store.cards().find((c) => c.status === "open" && c.plugin?.elicitation)!;
      await answerCard(hob.runtime, firstCard.id, { action: { tag: "button", elicitation_action: "accept" }, button_text: "允许" });

      await vi.waitFor(() => expect(hob.runtime.store.cards().some((c) => c.id !== firstCard.id && c.status === "open" && c.plugin?.elicitation)).toBe(true));
      const secondCard = hob.runtime.store.cards().find((c) => c.id !== firstCard.id && c.status === "open" && c.plugin?.elicitation)!;
      await answerCard(hob.runtime, secondCard.id, { action: { tag: "button", elicitation_action: "decline" }, button_text: "拒绝" });
      await chainTurn;
      await hob.runtime.router.waitIdle("hob");

      expect(JSON.parse(chainText)).toEqual({ first: { action: "accept", content: {} }, second: { action: "decline" } });
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("expires cards on server cancel, plugin stop, and stale card actions", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const host = await setupElicitationPlugin(hob);

      // 1. 服务端主动发 notifications/cancelled
      hob.faux.setResponses([call("github_cancel_by_server", {}), text("服务端已取消")]);
      await hob.runtime.router.send("hob", { text: "测服务端取消" });
      await hob.runtime.router.waitIdle("hob");
      const cancelledCard = hob.runtime.store.cards().find((c) => c.plugin?.elicitation)!;
      expect(cancelledCard).toMatchObject({ status: "done", feedback: { unavailable: "这项确认已取消" } });

      // 2. 插件停止时取消挂起确认且不死锁
      hob.faux.setResponses([call("github_confirm_exec", { command: "rm -rf /tmp/demo" }), text("已中断")]);
      const turn = hob.runtime.router.send("hob", { text: "停插件测试" });
      await vi.waitFor(() => expect(hob.runtime.store.cards().some((c) => c.status === "open" && c.plugin?.elicitation)).toBe(true), { timeout: 5000 });
      const stopCard = hob.runtime.store.cards().find((c) => c.status === "open" && c.plugin?.elicitation)!;
      await host.stopPlugin("github");
      await turn;
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.card(stopCard.id)).toMatchObject({ status: "done", feedback: { unavailable: "这项确认已失效，请让助手重新发起。" } });

      // 3. 重启后遗留的失效卡片点按钮应返回 409 并作废
      const stale: CardRecord = {
        id: "c-stale-elicit",
        owner: { type: "plugin", pluginId: "github", assistantId: "hob" },
        plugin: { service: "ops", pluginName: "GitHub", elicitation: true },
        card: { header: { title: "旧确认" }, body: { elements: [{ tag: "div", text: "旧内容" }] } },
        status: "open",
        createdAt: new Date().toISOString(),
      };
      hob.runtime.store.saveCard(stale);
      const res = await answerCard(hob.runtime, stale.id, { action: { tag: "button", elicitation_action: "accept" } });
      expect(res.status).toBe(409);
      expect(hob.runtime.store.card(stale.id)).toMatchObject({ status: "done", feedback: { unavailable: "这项确认已失效，请让助手重新发起。" } });

      // 4. 进程重启后只作废 open 的表单卡（给了原因），不影响普通插件回调卡；插件更新时两种都作废
      const leftoverElicit: CardRecord = { ...stale, id: "c-recover-elicit", status: "open" };
      const normalPluginCard: CardRecord = {
        id: "c-recover-normal",
        owner: { type: "plugin", pluginId: "github", assistantId: "hob" },
        plugin: { service: "ops", callbackTool: "save", pluginName: "GitHub" },
        card: { header: { title: "普通插件卡" }, body: { elements: [{ tag: "div", text: "保持打开" }] } },
        status: "open",
        createdAt: new Date().toISOString(),
      };
      hob.runtime.store.saveCard(leftoverElicit);
      hob.runtime.store.saveCard(normalPluginCard);
      retirePluginCards(hob.runtime, "github", "服务已重启，这项确认已失效，请让助手重新发起。");
      expect(hob.runtime.store.card(leftoverElicit.id)).toMatchObject({
        status: "done",
        feedback: { unavailable: "服务已重启，这项确认已失效，请让助手重新发起。" },
      });
      expect(hob.runtime.store.card(normalPluginCard.id)?.status).toBe("open");
      retirePluginCards(hob.runtime, "github");
      expect(hob.runtime.store.card(normalPluginCard.id)).toMatchObject({
        status: "done",
        feedback: { unavailable: "GitHub 更新了，这张卡是更新前出的，已作废。还需要的话，请助手重新发起。" },
      });
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("supports elicitation cards inside background jobs without tripping stall detection", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await setupElicitationPlugin(hob);
      hob.faux.setResponses([
        call("github_confirm_exec", { command: "df -h" }),
        call("report", { outcome: "done", result: "磁盘检查完成" }),
        text("磁盘检查好了。"),
      ]);
      const job = await hob.runtime.jobs.start("hob", { title: "检查磁盘", instruction: "调用确认工具检查磁盘" });
      await vi.waitFor(() => expect(hob.runtime.store.cards().some((c) => c.status === "open" && c.plugin?.elicitation)).toBe(true), { timeout: 5000 });
      const card = hob.runtime.store.cards().find((c) => c.status === "open" && c.plugin?.elicitation)!;

      // 等待用户点卡期间任务状态切换为 waiting，且即使时间过了很久也不应被 checkStalls 判成卡死
      expect(hob.runtime.store.job(job.id)?.status).toBe("waiting");
      hob.runtime.jobs.checkStalls(Date.now() + 60 * 60_000);
      expect(hob.runtime.store.job(job.id)?.status).toBe("waiting");

      const answer = await answerCard(hob.runtime, card.id, {
        action: { tag: "button", elicitation_action: "accept" },
        button_text: "允许",
      });
      expect(answer.status).toBe(200);
      await hob.runtime.jobs.waitIdle(30_000);
      expect(hob.runtime.store.job(job.id)?.status).toBe("done");
      expect(hob.runtime.store.job(job.id)?.summary).toContain("磁盘检查完成");
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("任务里提问和表单卡交错：等待叠在一起只算一次暂停，提问答复或中止时表单卡还开着就继续等", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await setupElicitationPlugin(hob);
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      // 同一批里两个工具并行：插件工具出表单卡，ask_user 提问
      hob.faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("github_confirm_exec", { command: "df -h" }), fauxToolCall("ask_user", { title: "要不要顺便清理日志", options: [{ label: "清理" }, { label: "不用" }] })],
          { stopReason: "toolUse" },
        ),
        call("report", { outcome: "done", result: "磁盘检查完成" }),
        text("磁盘检查好了。"),
      ]);
      const job = await hob.runtime.jobs.start("hob", { title: "检查磁盘", instruction: "调用确认工具检查磁盘" });
      await waitFor(() =>
        hob.runtime.store.cards().some((c) => c.status === "open" && c.plugin?.elicitation)
        && hob.runtime.store.approvals().some((a) => a.jobId === job.id && a.status === "pending"));
      const card = hob.runtime.store.cards().find((c) => c.status === "open" && c.plugin?.elicitation)!;
      const approval = hob.runtime.store.approvals().find((a) => a.jobId === job.id && a.status === "pending")!;
      expect(hob.runtime.store.job(job.id)?.status).toBe("waiting");

      // 答了提问：表单卡还开着，任务继续等，等用户的时钟不停
      expect((await answerApproval(hob.runtime, approval.id, { key: "A" })).status).toBe(200);
      expect(hob.runtime.store.job(job.id)?.status).toBe("waiting");

      // 再提一次问然后中止（调用方不等了）：表单卡还开着，照样不算恢复运行，也不算超时或无响应
      const controller = new AbortController();
      const second = hob.runtime.jobs.askQuestion(job.id, { title: "要不要重启", options: [{ key: "A", label: "要" }, { key: "B", label: "不要" }] }, controller.signal);
      controller.abort();
      await second;
      expect(hob.runtime.store.job(job.id)?.status).toBe("waiting");
      hob.runtime.jobs.checkStalls(Date.now() + 24 * 3600_000);
      expect(hob.runtime.store.job(job.id)?.status).toBe("waiting");

      // 答了表单卡：没有别的等待了，任务接着做完
      expect((await answerCard(hob.runtime, card.id, { action: { tag: "button", elicitation_action: "accept" }, button_text: "允许" })).status).toBe(200);
      await hob.runtime.jobs.waitIdle(30_000);
      expect(hob.runtime.store.job(job.id)).toMatchObject({ status: "done", summary: "磁盘检查完成" });
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("两个对话同时要确认：两张卡各自进对的对话，各自答完各自拿到自己的结果", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await setupElicitationPlugin(hob);
      const group = hob.runtime.groups.create({ name: "机房巡检", purpose: "巡检机器", ownerId: "hob", members: ["hob"] });
      hob.faux.setResponses([
        call("github_confirm_exec", { command: "重启网关" }),
        call("github_confirm_exec", { command: "清理缓存" }),
        text("好，等你确认。"),
        text("好，等你确认。"),
      ]);
      // 两个地方各开一轮，两边都卡在自己的确认卡上
      const chatTurn = hob.runtime.router.send("hob", { text: "重启一下网关" });
      await waitFor(() => openElicitations(hob).length === 1, 5000);
      const groupTurn = hob.runtime.groups.send(group.id, { text: "清理一下缓存" });
      await waitFor(() => openElicitations(hob).length === 2, 5000);

      // 卡片跟着发起它的那次调用走：群里的卡带 groupId，主对话的卡不带，内容就是各自那次调用的参数
      const groupCard = openElicitations(hob).find((card) => card.groupId === group.id)!;
      const chatCard = openElicitations(hob).find((card) => !card.groupId)!;
      expect(groupCard.card).toBeDefined();
      expect(chatCard.card).toBeDefined();
      expect(JSON.stringify(groupCard.card)).toContain("清理缓存");
      expect(JSON.stringify(chatCard.card)).toContain("重启网关");

      // 先答群里那张，再答主对话那张
      expect((await answerCard(hob.runtime, groupCard.id, { action: { tag: "button", elicitation_action: "accept" }, button_text: "允许" })).status).toBe(200);
      expect((await answerCard(hob.runtime, chatCard.id, { action: { tag: "button", elicitation_action: "accept" }, button_text: "允许" })).status).toBe(200);
      await Promise.all([chatTurn, groupTurn]);
      await hob.runtime.router.waitIdle("hob");

      // 每个对话的会话文件里只有自己那次的确认结果
      const chatLog = readFileSync(join(hob.home, "assistants/hob/router.jsonl"), "utf8");
      const groupLog = readFileSync(join(hob.home, "groups", group.id, "members/hob.jsonl"), "utf8");
      expect(chatLog).toContain("重启网关");
      expect(chatLog).not.toContain("清理缓存");
      expect(groupLog).toContain("清理缓存");
      expect(groupLog).not.toContain("重启网关");
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("两个并发调用一个答、一个取消，各归各的", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const host = await setupElicitationPlugin(hob);
      const settled: { cardId: string; unavailable?: string }[] = [];
      host.settleCard = (cardId, settlement) => { settled.push({ cardId, unavailable: settlement.unavailable }); };
      const shown: string[] = [];
      const first = host.call("github", "ops", "confirm_exec", { command: "重启网关" }, undefined, {
        onElicitation: async () => { shown.push("c-first"); return "c-first"; },
      });
      await waitFor(() => shown.length === 1);
      const controller = new AbortController();
      const second = host.call("github", "ops", "confirm_exec", { command: "清理缓存" }, controller.signal, {
        onElicitation: async () => { shown.push("c-second"); return "c-second"; },
      });
      await waitFor(() => shown.length === 2);

      // 第二个调用被调用方放弃：它那张卡作废，第一个调用不受影响
      controller.abort();
      await expect(second).rejects.toThrow();
      await waitFor(() => settled.some((entry) => entry.cardId === "c-second" && entry.unavailable === "这次操作已取消"));
      expect(settled.some((entry) => entry.cardId === "c-first")).toBe(false);
      expect(host.answerElicitation("c-first", { action: { tag: "button", elicitation_action: "accept" } }).found).toBe(true);
      const firstResult = await first;
      expect(JSON.parse((firstResult.content[0] as { text: string }).text)).toEqual({ command: "重启网关", elicit: { action: "accept", content: {} } });
      expect(host.states("github")[0]).toMatchObject({ status: "connected" });
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("后台任务和对话同时要确认，各答各的", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await setupElicitationPlugin(hob);
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue();
      hob.faux.setResponses([
        call("github_confirm_exec", { command: "重启网关" }),
        call("github_confirm_exec", { command: "清理缓存" }),
      ]);
      const chatTurn = hob.runtime.router.send("hob", { text: "重启一下网关" });
      await waitFor(() => openElicitations(hob).length === 1, 5000);
      const job = await hob.runtime.jobs.start("hob", { title: "清理缓存", instruction: "调确认工具清理缓存" });
      await waitFor(() => openElicitations(hob).length === 2, 5000);

      const jobCard = openElicitations(hob).find((card) => JSON.stringify(card.card).includes("清理缓存"))!;
      const chatCard = openElicitations(hob).find((card) => JSON.stringify(card.card).includes("重启网关"))!;

      // 两个确认同时放行，对话与任务并发回到同一个假模型队列：按上下文分发回复，避免负载下互相抢走彼此的回复
      let jobReported = false;
      const routeReply = (context: { messages: unknown[] }) => {
        if (JSON.stringify(context.messages).includes("清理缓存")) {
          if (!jobReported) {
            jobReported = true;
            return call("report", { outcome: "done", result: "缓存清理完了" });
          }
          return text("清理完了");
        }
        return text("好，等你确认。");
      };
      hob.faux.appendResponses([routeReply, routeReply, routeReply]);
      expect((await answerCard(hob.runtime, chatCard.id, { action: { tag: "button", elicitation_action: "accept" }, button_text: "允许" })).status).toBe(200);
      expect((await answerCard(hob.runtime, jobCard.id, { action: { tag: "button", elicitation_action: "accept" }, button_text: "允许" })).status).toBe(200);
      await chatTurn;
      await hob.runtime.router.waitIdle("hob");
      await hob.runtime.jobs.waitIdle(30_000);

      // 任务那边只拿到自己那次的确认结果，照常收尾
      expect(hob.runtime.store.job(job.id)).toMatchObject({ status: "done", summary: "缓存清理完了" });
      const steps = hob.runtime.jobs.transcript(job.id);
      expect(steps.some((step) => step.output?.includes("清理缓存") && step.output?.includes("accept"))).toBe(true);
      expect(steps.some((step) => step.output?.includes("重启网关"))).toBe(false);
      expect(readFileSync(join(hob.home, "assistants/hob/router.jsonl"), "utf8")).toContain("重启网关");
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("停用插件时池里的连接都关掉，挂着的卡片作废", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const host = await setupElicitationPlugin(hob);
      const instances = await Promise.all([
        host.call("github", "ops", "instance", {}),
        host.call("github", "ops", "instance", {}),
      ]);
      const pids = instances.map((result) => Number((result.content[0] as { text: string }).text));
      // 并发时另开了一条连接，也就是另一个进程
      expect(pids[0]).not.toBe(pids[1]);
      expect(pids.every((pid) => alive(pid))).toBe(true);

      hob.faux.setResponses([call("github_confirm_exec", { command: "重启网关" }), text("停下了")]);
      const turn = hob.runtime.router.send("hob", { text: "重启一下网关" });
      await waitFor(() => openElicitations(hob).length === 1, 5000);
      const card = openElicitations(hob)[0]!;

      await host.stopPlugin("github");
      await turn;
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.card(card.id)).toMatchObject({ status: "done", feedback: { unavailable: "这项确认已失效，请让助手重新发起。" } });
      await waitFor(() => pids.every((pid) => !alive(pid)), 2000);
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("多开的连接闲下来就关，主连接留着复用", async () => {
    const host = bareHost(80);
    await host.start();
    const pidOf = async () => Number(((await host.call("sample", "sample", "instance", {})).content[0] as { text: string }).text);
    const primary = await pidOf();
    // 两次并发调用：第一次用主连接，第二次另开一条（另一个进程）
    const [first, spare] = await Promise.all([pidOf(), pidOf()]);
    expect(first).toBe(primary);
    expect(spare).not.toBe(primary);
    // 多开的连接闲置就关掉，主连接留着
    await waitFor(() => !alive(spare), 3000);
    expect(alive(primary)).toBe(true);
    expect(await pidOf()).toBe(primary);
  });

  it("声明只用一条连接的服务不多开：并发调用排队，只有一个进程，各自拿到自己的确认结果", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const host = await setupElicitationPlugin(hob, { singleConnection: true });
      const pidOf = async () => (await host.call("github", "ops", "instance", {})).content[0] as { text: string };
      // 并发两次调用还是同一个进程
      const [pidA, pidB] = await Promise.all([pidOf(), pidOf()]);
      expect(pidA.text).toBe(pidB.text);

      const shown: string[] = [];
      const first = host.call("github", "ops", "confirm_exec", { command: "重启网关" }, undefined, {
        onElicitation: async () => { shown.push("c-first"); return "c-first"; },
      });
      await waitFor(() => shown.length === 1);
      const second = host.call("github", "ops", "confirm_exec", { command: "清理缓存" }, undefined, {
        onElicitation: async () => { shown.push("c-second"); return "c-second"; },
      });
      // 第二个还在排队：插件那边只收到第一个调用，只弹一张卡
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(shown).toEqual(["c-first"]);

      expect(host.answerElicitation("c-first", { action: { tag: "button", elicitation_action: "accept" } }).found).toBe(true);
      const firstResult = await first;
      await waitFor(() => shown.length === 2);
      expect(host.answerElicitation("c-second", { action: { tag: "button", elicitation_action: "accept" } }).found).toBe(true);
      const secondResult = await second;
      expect(JSON.parse((firstResult.content[0] as { text: string }).text)).toEqual({ command: "重启网关", elicit: { action: "accept", content: {} } });
      expect(JSON.parse((secondResult.content[0] as { text: string }).text)).toEqual({ command: "清理缓存", elicit: { action: "accept", content: {} } });
      // 一直只有一个进程
      expect((await pidOf()).text).toBe(pidA.text);
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("只用一条连接的服务：两个对话同时要确认时排队，卡片一张一张出、各自进对的对话", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await setupElicitationPlugin(hob, { singleConnection: true });
      const group = hob.runtime.groups.create({ name: "机房巡检", purpose: "巡检机器", ownerId: "hob", members: ["hob"] });
      hob.faux.setResponses([
        call("github_confirm_exec", { command: "重启网关" }),
        call("github_confirm_exec", { command: "清理缓存" }),
        text("好，等你确认。"),
        text("好，等你确认。"),
      ]);
      const chatTurn = hob.runtime.router.send("hob", { text: "重启一下网关" });
      await waitFor(() => openElicitations(hob).length === 1, 5000);
      const chatCard = openElicitations(hob)[0]!;
      const groupTurn = hob.runtime.groups.send(group.id, { text: "清理一下缓存" });
      // 群里那次排在看后面：还只有主对话一张卡
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(openElicitations(hob)).toHaveLength(1);
      expect(!chatCard.groupId).toBe(true);
      expect(JSON.stringify(chatCard.card)).toContain("重启网关");

      // 答了第一张，第二张才出现，而且进群里
      expect((await answerCard(hob.runtime, chatCard.id, { action: { tag: "button", elicitation_action: "accept" }, button_text: "允许" })).status).toBe(200);
      await waitFor(() => {
        const open = openElicitations(hob);
        return open.length === 1 && JSON.stringify(open[0]!.card).includes("清理缓存");
      });
      const groupCard = openElicitations(hob)[0]!;
      expect(groupCard.groupId).toBe(group.id);
      expect((await answerCard(hob.runtime, groupCard.id, { action: { tag: "button", elicitation_action: "accept" }, button_text: "允许" })).status).toBe(200);
      await Promise.all([chatTurn, groupTurn]);
      await hob.runtime.router.waitIdle("hob");

      const chatLog = readFileSync(join(hob.home, "assistants/hob/router.jsonl"), "utf8");
      const groupLog = readFileSync(join(hob.home, "groups", group.id, "members/hob.jsonl"), "utf8");
      expect(chatLog).toContain("重启网关");
      expect(chatLog).not.toContain("清理缓存");
      expect(groupLog).toContain("清理缓存");
      expect(groupLog).not.toContain("重启网关");
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("只用一条连接的服务：排队时取消的调用不进插件，也不影响前一个", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const host = await setupElicitationPlugin(hob, { singleConnection: true });
      const shown: string[] = [];
      const first = host.call("github", "ops", "confirm_exec", { command: "重启网关" }, undefined, {
        onElicitation: async () => { shown.push("c-first"); return "c-first"; },
      });
      await waitFor(() => shown.length === 1);
      const controller = new AbortController();
      const queued = host.call("github", "ops", "confirm_exec", { command: "清理缓存" }, controller.signal, {
        onElicitation: async () => { shown.push("c-second"); return "c-second"; },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      controller.abort();
      await expect(queued).rejects.toThrow();
      // 第二张卡从来没有出现，第一个调用照常答完
      expect(shown).toEqual(["c-first"]);
      expect(host.answerElicitation("c-first", { action: { tag: "button", elicitation_action: "accept" } }).found).toBe(true);
      const firstResult = await first;
      expect(JSON.parse((firstResult.content[0] as { text: string }).text)).toEqual({ command: "重启网关", elicit: { action: "accept", content: {} } });
      // 队列没被卡住，后面的调用照常进行
      expect(((await host.call("github", "ops", "instance", {})).content[0] as { text: string }).text).toMatch(/^\d+$/);
      expect(host.states("github")[0]).toMatchObject({ status: "connected" });
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("只用一条连接的服务：排队等的时间不算进 MCP 超时", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const host = await setupElicitationPlugin(hob, { singleConnection: true, timeout: 1 });
      const started = Date.now();
      const hanging = host.call("github", "ops", "hang", {});
      const queued = host.call("github", "ops", "instance", {});
      await expect(hanging).rejects.toThrow("timed out after 1000ms");
      // 排了 1 秒多才轮到它，自己的 1 秒超时才开始算
      const result = await queued;
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(Number((result.content[0] as { text: string }).text)).toBeGreaterThan(0);
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("插件调用照服务配置的超时算，表单卡挂着时停表", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const host = await setupElicitationPlugin(hob, { timeout: 1 });
      // 不回应的调用按 MCP 超时结束：带不带 signal、能不能出卡都一样（脚本工具没有 signal，也照样有时限）
      const onElicitation = vi.fn();
      await expect(host.call("github", "ops", "hang", {}, undefined, { onElicitation })).rejects.toThrow("timed out after 1000ms");
      await expect(host.call("github", "ops", "hang", {}, new AbortController().signal)).rejects.toThrow("timed out after 1000ms");
      expect(onElicitation).not.toHaveBeenCalled();
      // 表单卡开了超过 1 秒再答：停表期间不算插件响应慢
      let presented!: () => void;
      const shown = new Promise<void>((resolve) => { presented = resolve; });
      const pending = host.call("github", "ops", "confirm_exec", { command: "ls" }, undefined, {
        onElicitation: async () => { presented(); return "c-timeout"; },
      });
      await shown;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(host.answerElicitation("c-timeout", { action: { tag: "button", elicitation_action: "decline" } }).found).toBe(true);
      const result = await pending;
      expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({ command: "ls", elicit: { action: "decline" } });
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });

  it("handles notifications/elicitation/complete and -32042 URLElicitationRequiredError retries and declines", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const host = await setupElicitationPlugin(hob);

      // 1. 服务端推送 notifications/elicitation/complete 自动完成卡片并放行工具
      let notifyResult = "";
      hob.faux.setResponses([
        call("github_url_complete_notify", {}),
        (context) => {
          const last = context.messages.findLast((m) => m.role === "toolResult");
          notifyResult = last && "content" in last ? (last.content as { text?: string }[]).map((b) => b.text ?? "").join("") : "";
          return text("外链自动完成");
        },
      ]);
      await hob.runtime.router.send("hob", { text: "测试外部完成通知" });
      await hob.runtime.router.waitIdle("hob");
      expect(JSON.parse(notifyResult)).toEqual({ notified: true, res: { action: "accept" } });
      const notifiedCard = hob.runtime.store.cards().find((c) => c.plugin?.elicitation)!;
      expect(notifiedCard).toMatchObject({ status: "done", result: { buttonText: "已完成" } });

      // 2. -32042 URLElicitationRequiredError -> 用户确认后自动重试原 tools/call 并成功
      let retryResult = "";
      hob.faux.setResponses([
        call("github_url_error_retry", { key: "accept-case" }),
        (context) => {
          const last = context.messages.findLast((m) => m.role === "toolResult");
          retryResult = last && "content" in last ? (last.content as { text?: string }[]).map((b) => b.text ?? "").join("") : "";
          return text("授权重试成功");
        },
      ]);
      const retryTurn = hob.runtime.router.send("hob", { text: "触发 -32042 重试" });
      await vi.waitFor(() => expect(hob.runtime.store.cards().some((c) => c.status === "open" && c.plugin?.elicitation)).toBe(true), { timeout: 5000 });
      const retryCard = hob.runtime.store.cards().find((c) => c.status === "open" && c.plugin?.elicitation)!;
      expect(retryCard.card.header?.subtitle).toBe("目标网站：oauth.example.com");
      await answerCard(hob.runtime, retryCard.id, { action: { tag: "button", elicitation_action: "accept" }, button_text: "已完成" });
      await retryTurn;
      await hob.runtime.router.waitIdle("hob");
      expect(retryResult).toBe("oauth retry succeeded: accept-case");

      // 3. -32042 URLElicitationRequiredError -> 用户拒绝后优雅返回错误且不污染插件连接状态
      let declineResult = "";
      hob.faux.setResponses([
        call("github_url_error_retry", { key: "decline-case" }),
        (context) => {
          const last = context.messages.findLast((m) => m.role === "toolResult");
          declineResult = last && "content" in last ? (last.content as { text?: string }[]).map((b) => b.text ?? "").join("") : "";
          return text("用户拒绝了授权");
        },
      ]);
      const declineTurn = hob.runtime.router.send("hob", { text: "触发 -32042 拒绝" });
      await vi.waitFor(() => expect(hob.runtime.store.cards().some((c) => c.status === "open" && c.plugin?.elicitation)).toBe(true), { timeout: 5000 });
      const declineCard = hob.runtime.store.cards().find((c) => c.status === "open" && c.plugin?.elicitation)!;
      await answerCard(hob.runtime, declineCard.id, { action: { tag: "button", elicitation_action: "decline" }, button_text: "拒绝" });
      await declineTurn;
      await hob.runtime.router.waitIdle("hob");
      expect(declineResult).toContain("拒绝");
      expect(host.states("github")[0]).toMatchObject({ status: "connected" });
      expect(host.states("github")[0]?.error).toBeUndefined();
    } finally {
      await hob.runtime.plugins.close();
      hob.close();
    }
  });
});
