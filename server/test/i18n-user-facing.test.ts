import { describe, expect, it, afterEach, vi } from "vitest";
import { setLocale } from "../../shared/i18n.ts";
import type { Approval } from "../../shared/types.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { activityLabel } from "../src/router-activity.ts";
import { pushApproval, pushInteractiveCard, type PushPayload } from "../src/push.ts";
import { createApp } from "../src/http.ts";
import { userError } from "../src/user-facing.ts";
import { makeHob, call, text } from "./helpers.ts";

afterEach(() => setLocale("zh-CN"));

describe("server user-facing translations", () => {
  it("translates an HTTP error when the interface language is English", async () => {
    const hob = makeHob({}, { settings: { general: { locale: "en" } } });
    try {
      const response = await createApp(hob.runtime, { home: hob.home }).request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "wrong" }),
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Incorrect password.", code: "auth.wrong_password" });
    } finally {
      hob.close();
    }
  });

  it("returns a provider error in English", async () => {
    const hob = makeHob({}, { settings: { general: { locale: "en" } } });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      const response = await app.request("/api/providers/my-proxy", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "custom", name: "My proxy", api: "openai-completions", baseUrl: "https://proxy.example/v1", models: [] }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "A compatible endpoint needs at least one model." });
    } finally {
      hob.close();
    }
  });

  it("translates an activity label", () => {
    const hob = makeHob({}, { settings: { general: { locale: "en" } } });
    try {
      expect(activityLabel("start_job", { title: "Check" })).toBe("Assigning job: Check");
      expect(activityLabel("grep", { pattern: "TODO" })).toBe("Searching: TODO");
      expect(activityLabel("find", { pattern: "*.ts" })).toBe("Finding files: *.ts");
      expect(activityLabel("ls", { path: "src/app" })).toBe("Listing: app");
      expect(activityLabel("bash", { command: "npm test" })).toBe("Running tests");
      expect(activityLabel("bash", { command: "npm install" })).toBe("Installing dependencies");
      expect(activityLabel("bash", { command: "python3 a.py" })).toBe("Running script: a.py");
      expect(activityLabel("bash", { command: "curl https://example.com" })).toBe("Fetching: example.com");
    } finally {
      hob.close();
    }
  });

  it("writes a translated group note", () => {
    const hob = makeHob({}, { settings: { general: { locale: "en" } } });
    try {
      const group = hob.runtime.groups.create({ name: "Ops", purpose: "Operations", ownerId: "hob", members: ["hob"] });
      expect(hob.runtime.store.groupItems(group.id).at(-1)).toMatchObject({ kind: "note", text: "Created group “Ops”" });
    } finally {
      hob.close();
    }
  });

  it("writes a translated schedule note", async () => {
    const hob = makeHob({}, { settings: { general: { locale: "en" } } });
    try {
      const tool = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "create_routine")!;
      await tool.execute("call", { name: "Daily check", instruction: "Check status", schedules: ["2099-01-01T09:00"] });
      const note = hob.runtime.router.items("hob").items.find((item) => item.kind === "note" && item.icon === "routine");
      expect(note?.text).toMatch(/^Added schedule · Daily check · /);
    } finally {
      hob.close();
    }
  });

  it("translates the note left for a tool call that did not go through", async () => {
    const hob = makeHob({}, { settings: { general: { locale: "en" } }, memory: "off" });
    try {
      hob.faux.setResponses([call("start_job", { title: "Check disk", note: "" }), text("Let me fix that.")]);
      await hob.runtime.router.send("hob", { text: "Check the disk" });
      await hob.runtime.router.waitIdle("hob");
      const note = hob.runtime.router.items("hob").items.find((item) => item.kind === "note" && item.text.includes("failed"));
      expect(note).toMatchObject({ kind: "note", text: "“创建任务” failed" });
    } finally { hob.close(); }
  });

  it("translates member invalid-model error when locale is English", async () => {
    const hob = makeHob({}, { settings: { general: { locale: "en" } } });
    try {
      const group = hob.runtime.groups.create({ name: "Ops", purpose: "Operations", ownerId: "hob", members: ["hob"] });
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      const response = await app.request(`/api/groups/${group.id}/members/hob/models`, {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ conversation: { ref: "faux/smart", thinking: "low" } }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid model settings." });
    } finally {
      hob.close();
    }
  });

  it("translates push notification text", async () => {
    const sent: PushPayload[] = [];
    const hob = makeHob({}, { settings: { general: { locale: "en" } } });
    try {
      const approval: Approval = {
        id: "q-en",
        assistantId: "hob",
        title: "Publish it?",
        options: [],
        status: "pending",
        source: "router",
        createdAt: new Date().toISOString(),
      };
      pushApproval({ push: { send: async (payload) => { sent.push(payload); return { sent: 1, removed: 0 }; } }, store: hob.runtime.store }, approval);
      pushInteractiveCard({ push: { send: async (payload) => { sent.push(payload); return { sent: 1, removed: 0 }; } }, store: hob.runtime.store }, { assistantId: "hob", cardId: "card-en", title: "Confirm settings" });
      await new Promise((resolve) => setImmediate(resolve));
      expect(sent[0]).toMatchObject({ title: "Publish it?", body: "Hob · Waiting for your answer" });
      expect(sent[1]).toMatchObject({ title: "Confirm settings", body: "Hob · Waiting for your action" });
    } finally {
      hob.close();
    }
  });
});

it("程序自己的错不原样给用户看：换成一句看得懂的，原文进日志；服务商回的英文照旧", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  for (const message of ["Cannot read properties of undefined (reading 'id')", "Cannot assign to read only property 'text' of object '#<_Response>'", "x.map is not a function"]) {
    expect(userError(message)).toMatch(/[\u4e00-\u9fff]|inside Hob/);
    expect(log).toHaveBeenLastCalledWith(expect.anything(), message);
  }
  expect(userError("fetch failed")).toBe("网络未连接，请检查网络或代理设置后重试。");
  expect(userError("The model is not available in your region")).toBe("The model is not available in your region");
  log.mockRestore();
});
