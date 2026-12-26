import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildRouterTools } from "../src/router-tools.ts";
import { bindingForProvider, providerBindingSecretName } from "../src/providers.ts";
import { writeSecret } from "../src/secrets.ts";
import { makeHob } from "./helpers.ts";
import { existsSync, readFileSync } from "./stored-files.ts";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

function listen(handler: Parameters<typeof createServer>[0]): Promise<number> {
  const srv = createServer(handler);
  servers.push(srv);
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve((srv.address() as { port: number }).port)));
}

const outText = (res: { content: Array<{ type: string; text?: string }> }) => res.content.map((c) => c.text ?? "").join("\n");

function openAIChatServer(ok: boolean, onRequest?: (req: Parameters<Parameters<typeof createServer>[0]>[0]) => void) {
  return listen((req, res) => {
    onRequest?.(req);
    if (req.url === "/v1/chat/completions") {
      if (!ok) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream unavailable" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "chat-ok",
        choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

describe("设置工具的三类代码防护", () => {
  it("把自己锁在外面：对话模型改成不通的时不保存并返回原因，改成通的时保存", async () => {
    const okPort = await openAIChatServer(true);
    let badHits = 0;
    const badPort = await openAIChatServer(false, () => { badHits += 1; });
    const hob = makeHob({}, {
      providers: [
        {
          kind: "custom",
          id: "ok-srv",
          name: "正常服务",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${okPort}/v1`,
          models: [{ id: "chat-ok" }],
        },
        {
          kind: "custom",
          id: "bad-srv",
          name: "故障服务",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${badPort}/v1`,
          models: [{ id: "chat-bad" }],
        },
      ],
      settings: {
        models: {
          roster: [
            { ref: "hob-faux/faux-1", note: "" },
            { ref: "ok-srv/chat-ok", note: "" },
            { ref: "bad-srv/chat-bad", note: "" },
          ],
          conversation: { ref: "hob-faux/faux-1", thinking: "off" },
          work: { ref: "hob-faux/faux-1", thinking: "off" },
        },
      },
    });
    try {
      const okProv = hob.runtime.settings.settings.providers.find((p) => p.id === "ok-srv")!;
      const badProv = hob.runtime.settings.settings.providers.find((p) => p.id === "bad-srv")!;
      writeSecret(hob.home, "provider:ok-srv", "sk-ok");
      writeSecret(hob.home, providerBindingSecretName("ok-srv"), JSON.stringify(bindingForProvider(okProv)));
      writeSecret(hob.home, "provider:bad-srv", "sk-bad");
      writeSecret(hob.home, providerBindingSecretName("bad-srv"), JSON.stringify(bindingForProvider(badProv)));
      await hob.runtime.providers.apply();

      const update = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "update_settings")!;

      // 改成不通的模型：不保存，返回原因
      const failRes = await update.execute("c1", {
        area: "models",
        changes: { conversation: { ref: "bad-srv/chat-bad", thinking: "off" } },
      });
      expect(failRes.isError).toBe(true);
      expect(outText(failRes)).toContain("连通检查未通过");
      expect(hob.runtime.settings.settings.models.conversation.ref).toBe("hob-faux/faux-1");

      // 改成通的模型：保存成功
      const okRes = await update.execute("c2", {
        area: "models",
        changes: { conversation: { ref: "ok-srv/chat-ok", thinking: "off" } },
      });
      expect(okRes.isError).toBeUndefined();
      expect(hob.runtime.settings.settings.models.conversation.ref).toBe("ok-srv/chat-ok");

      // P0-1：改当前对话模型所在服务商的地址且无新授权 → 在发起任何网络探测前直接拒绝，badPort 收到 0 次请求，原配置完好
      const badHitsBefore = badHits;
      const badProvRes = await update.execute("c3", {
        area: "providers",
        changes: { id: "ok-srv", baseUrl: `http://127.0.0.1:${badPort}/v1` },
      });
      expect(badProvRes.isError).toBe(true);
      expect(outText(badProvRes)).toMatch(/目标源|协议|重新授权|切换默认对话模型/);
      expect(badHits).toBe(badHitsBefore);
      const savedProv = hob.runtime.settings.settings.providers.find((p) => p.id === "ok-srv")!;
      expect(savedProv.kind === "custom" ? savedProv.baseUrl : "").toBe(`http://127.0.0.1:${okPort}/v1`);

      // 从可用名单移除当前对话模型：拒掉
      const rmRosterRes = await update.execute("c4", {
        area: "models",
        changes: { roster: [{ ref: "hob-faux/faux-1", note: "" }] },
      });
      expect(rmRosterRes.isError).toBe(true);
      expect(hob.runtime.settings.settings.models.conversation.ref).toBe("ok-srv/chat-ok");
    } finally {
      hob.close();
    }
  });

  it("密钥不经过模型：changes 里出现密钥字段一律拒掉，文件不变且返回里不含该值", async () => {
    const hob = makeHob();
    try {
      const update = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "update_settings")!;
      const beforeSettings = readFileSync(join(hob.home, "system", "settings.json"), "utf8");
      const secretsFile = join(hob.home, "system", "secrets.json");

      const cases: Array<{ area: string; changes: Record<string, unknown>; secret: string }> = [
        { area: "providers", changes: { id: "deepseek", kind: "builtin", key: "sk-leak-prov-111" }, secret: "sk-leak-prov-111" },
        { area: "image", changes: { source: "openai", baseUrl: "http://127.0.0.1:9999/v1", model: "img-1", apiKey: "sk-leak-img-222" }, secret: "sk-leak-img-222" },
        { area: "desktop", changes: { enabled: true, url: "http://127.0.0.1:9999", token: "tok-leak-desk-333" }, secret: "tok-leak-desk-333" },
        { area: "memory", changes: { kioku: { baseUrl: "http://127.0.0.1:9999", apiKey: "kk-leak-444" } }, secret: "kk-leak-444" },
        { area: "storage", changes: { backup: { password: "pw-leak-555" } }, secret: "pw-leak-555" },
      ];

      for (const item of cases) {
        const res = await update.execute("c", { area: item.area, changes: item.changes });
        expect(res.isError).toBe(true);
        const msg = outText(res);
        expect(msg).toContain("request_secret");
        expect(msg).not.toContain(item.secret);
      }

      expect(readFileSync(join(hob.home, "system", "settings.json"), "utf8")).toBe(beforeSettings);
      if (existsSync(secretsFile)) {
        const secretsText = readFileSync(secretsFile, "utf8");
        for (const item of cases) expect(secretsText).not.toContain(item.secret);
      }
    } finally {
      hob.close();
    }
  });

  it("只在界面上做的事：工具拒掉并指到对应的界面位置", async () => {
    const hob = makeHob();
    try {
      const update = buildRouterTools(hob.runtime, "hob").find((t) => t.name === "update_settings")!;
      const cases: Array<{ area: string; changes: Record<string, unknown>; expectedWhere: string }> = [
        { area: "general", changes: { password: "new-password-123" }, expectedWhere: "设置 → 通用设置 → 登录密码" },
        { area: "storage", changes: { restore: "backup.tar.gz" }, expectedWhere: "设置 → 存储与备份 → 恢复" },
        { area: "storage", changes: { cleanupNow: true }, expectedWhere: "设置 → 存储与备份 → 立即清理" },
        { area: "about", changes: { migrateHome: "/tmp/other" }, expectedWhere: "设置 → 关于" },
        { area: "providers", changes: { deleteProvider: "deepseek" }, expectedWhere: "设置 → 服务商" },
      ];
      for (const item of cases) {
        const res = await update.execute("c", { area: item.area, changes: item.changes });
        expect(res.isError).toBe(true);
        expect(outText(res)).toContain(item.expectedWhere);
      }
    } finally {
      hob.close();
    }
  });
});
