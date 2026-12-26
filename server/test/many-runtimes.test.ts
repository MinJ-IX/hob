// 一个进程装几个用户：各自的语言、头像、密钥、环境变量和记忆目录互不串；停掉一个，另一个照常，停掉的能整个回收。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it } from "vitest";
import type { Item } from "../../shared/types.ts";
import type { Face } from "../../shared/faces.ts";
import { customFaces, setCustomFaces } from "../../shared/faces.ts";
import { currentLocale, type Locale } from "../../shared/i18n.ts";
import { redactWebhookSecrets, registerWebhookSecretProvider } from "../../shared/redact.ts";
import { registeredAvatarSeries, setExtraAvatarSeries, setGeneratedAvatarCharacters, type AvatarSeries } from "../../shared/avatar-series.ts";
import { createApp } from "../src/http.ts";
import { startRuntime, stopRuntime } from "../src/lifecycle.ts";
import { checkProvider } from "../src/providers.ts";
import { userContextFor } from "../src/runtime.ts";
import { writeSecret } from "../src/secrets.ts";
import { currentUserContext, runInUserContext, type UserContext } from "../src/user-context.ts";
import { call, makeHob, text, waitFor, type MakeHobOptions, type TestHob } from "./helpers.ts";

interface User extends TestHob { in: <T>(fn: () => T) => T }
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0).reverse()) done(); });

function user(locale: Locale, options: MakeHobOptions = {}): User {
  const scratch = mkdtempSync(join(tmpdir(), "hob-user-"));
  const context = userContextFor(scratch);
  const hob = runInUserContext(context, () => makeHob({ cookieSecret: `secret-${locale}` }, { ...options, settings: { general: { locale } as never } }));
  const inside = <T>(fn: () => T): T => runInUserContext(context, fn);
  cleanups.push(() => { inside(hob.close); rmSync(scratch, { recursive: true, force: true }); });
  return { ...hob, in: inside };
}

const face = (id: string): Face => ({ id, name: id, preset: false }) as unknown as Face;

it("同一台服务器上的其他账号只从主助手开始，主人照旧自带敏捷团队和 Hacker", () => {
  const owner = makeHob(), member = user("zh-CN");
  cleanups.push(owner.close);
  const names = (hob: TestHob) => hob.runtime.store.assistants().map(({ id }) => id).sort();
  expect(names(member)).toEqual(["hob"]);
  expect(member.runtime.store.groups()).toEqual([]);
  expect(names(owner)).toEqual(["architect", "dev", "hacker", "hob", "po", "qa", "release"]);
});

it("交错的请求各用各的语言，停在两个用户之外时还是默认的", async () => {
  const en = user("en"), zh = user("zh-CN");
  const ask = async (hob: User) => ((await (await createApp(hob.runtime, { home: hob.home }).request("/api/settings")).json()) as { error: string }).error;
  expect(await Promise.all([ask(en), ask(zh), ask(en), ask(zh)])).toEqual(["You are not logged in.", "未登录", "You are not logged in.", "未登录"]);
  expect(currentLocale()).toBe("zh-CN");
});

it("设置按它是谁的来核：普通用户的请求里读主人的，主人在内网的服务商还在；普通用户自己的照样不许", () => {
  const owner = makeHob(), member = user("zh-CN");
  cleanups.push(owner.close);
  const inside = { kind: "custom", id: "lan-models", name: "机房", api: "openai-completions", baseUrl: "http://10.0.0.8:4000/v1", models: [{ id: "m" }] } as const;
  owner.runtime.settings.setProvider(inside as never);
  const seen = () => owner.runtime.settings.settings.providers.map(({ id }) => id);
  expect(member.in(seen)).toEqual(seen());
  expect(seen()).toContain("lan-models");
  member.in(() => owner.runtime.settings.patch(owner.runtime.settings.get().revision, { general: { timezone: "Asia/Tokyo" } } as never));
  expect(seen()).toContain("lan-models");
  expect(() => member.in(() => checkProvider(inside.id, inside))).toThrow();
});

it("自定义头像、头像系列和要遮掉的密钥各是各的", async () => {
  const a = user("en"), b = user("zh-CN");
  const series = (id: string) => ({ id, characters: [] }) as unknown as AvatarSeries;
  await Promise.all([[a, "a"], [b, "b"]].map(([who, name]) => (who as User).in(async () => {
    setCustomFaces([face(`f-${name}`)]);
    setExtraAvatarSeries([series(`user-${name}`)]);
    setGeneratedAvatarCharacters([]);
    registerWebhookSecretProvider(() => [`custom-secret-of-${name}`]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(customFaces().map((item) => item.id)).toEqual([`f-${name}`]);
    expect(registeredAvatarSeries().map((item) => item.id).filter((id) => id.startsWith("user-"))).toEqual([`user-${name}`]);
    expect(redactWebhookSecrets("custom-secret-of-a custom-secret-of-b")).not.toContain(`custom-secret-of-${name}`);
    expect(redactWebhookSecrets("custom-secret-of-a custom-secret-of-b")).toContain(`custom-secret-of-${name === "a" ? "b" : "a"}`);
  })));
  expect(customFaces()).toEqual([]);
});

it("同时各开一轮：记忆写进自己的目录，命令拿到自己的环境变量，部署用的凭据带不进来", async () => {
  process.env.HOB_KIOKU_API_KEY = "deployment-key";
  cleanups.push(() => { delete process.env.HOB_KIOKU_API_KEY; });
  process.env.HOB_MASTER_KEY = "deployment-master-key";
  cleanups.push(() => { delete process.env.HOB_MASTER_KEY; });
  const users = [user("en", { memory: "local" }), user("zh-CN", { memory: "local" })];
  await Promise.all(users.map(async (hob, index) => {
    const out = join(hob.home, "env.txt");
    hob.faux.setResponses([
      call("memory_write", { section: "Preferences", content: `note-of-${index}`, mode: "append" }),
      call("bash", { command: `echo "$PI_MEMORY_DIR|$PI_CODING_AGENT_DIR|$HOB_KIOKU_API_KEY$HOB_MASTER_KEY" > ${JSON.stringify(out)}` }),
      text("ok"),
    ]);
    await hob.in(() => hob.runtime.router.send("hob", { text: "go" }));
    await hob.in(() => hob.runtime.router.waitIdle("hob"));
    expect(readFileSync(out, "utf8").trim()).toBe(`${join(hob.home, "system/memory")}|${join(hob.home, "system/engine")}|`);
  }));
  // 用户自己的环境里没有主密钥，存他的密钥时用的仍是服务器的那把
  for (const hob of users) hob.in(() => writeSecret(hob.home, "provider:x", "sk-x"));
  expect(users.map((hob) => existsSync(join(hob.home, "system/master-key")))).toEqual([false, false]);
  const memories = users.map((hob) => readFileSync(join(hob.home, "system/memory/MEMORY.md"), "utf8"));
  expect(memories[0]).toContain("note-of-0");
  expect(memories[0]).not.toContain("note-of-1");
  expect(memories[1]).toContain("note-of-1");
  expect(memories[1]).not.toContain("note-of-0");
  expect(process.env.HOB_KIOKU_API_KEY).toBe("deployment-key");
});

it("定时到点、从外面发来的事件，都回到各自的上下文里", async () => {
  const users = [user("en"), user("zh-CN")];
  const seen: UserContext[] = [];
  for (const hob of users) {
    hob.runtime.bus.subscribe((event) => { if (event.type === "stars") seen.push(currentUserContext()); });
    hob.runtime.bus.emit({ type: "stars" });
  }
  expect(seen).toEqual(users.map((hob) => hob.runtime.context));

  for (const hob of users) hob.in(() => {
    hob.faux.setResponses([text("done")]);
    hob.runtime.routines.create({ assistantId: "hob", name: "tick", instruction: "tick", schedules: ["* * * * * *"], once: true });
    hob.runtime.routines.start();
  });
  const notes = (hob: User) => hob.in(() => hob.runtime.router.items("hob").items)
    .filter((item): item is Extract<Item, { kind: "note" }> => item.kind === "note" && item.icon === "routine").map((item) => item.text).join("\n");
  await waitFor(() => users.every((hob) => notes(hob).includes("tick")));
  expect(notes(users[0]!)).not.toMatch(/\p{Script=Han}/u);
  expect(notes(users[1]!)).toMatch(/\p{Script=Han}/u);
  for (const hob of users) hob.in(() => hob.runtime.routines.stop());
});

it("停掉一个，另一个照常工作；停掉的没有留下定时器，整个能回收", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const stay = user("zh-CN");
  await stay.in(() => startRuntime(stay.runtime));
  cleanups.push(() => { void stay.in(() => stopRuntime(stay.runtime, { recordInterrupted: false })); });
  // 放在单独的函数里，免得这一帧的局部变量还拿着它
  const gone = await (async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hob-user-"));
    const context = userContextFor(scratch);
    const hob = runInUserContext(context, () => makeHob({}, { settings: { general: { locale: "en" } as never } }));
    await runInUserContext(context, async () => {
      await startRuntime(hob.runtime);
      hob.faux.setResponses([text("bye")]);
      await hob.runtime.router.send("hob", { text: "hi" });
      await hob.runtime.router.waitIdle("hob");
      await stopRuntime(hob.runtime, { recordInterrupted: false });
    });
    rmSync(hob.home, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
    return new WeakRef(hob.runtime);
  })();
  await waitFor(() => { gc(); return gone.deref() === undefined; }, 15_000);

  stay.faux.setResponses([text("我还在。")]);
  await stay.in(() => stay.runtime.router.send("hob", { text: "在吗" }));
  await stay.in(() => stay.runtime.router.waitIdle("hob"));
  expect(JSON.stringify(stay.in(() => stay.runtime.router.items("hob").items))).toContain("我还在。");
});
