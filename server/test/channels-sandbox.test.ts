// 服务器模式（插件在沙箱里）下的渠道：大文件收得到、发得出；用户换掉的文件引不到别人那里。
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { stopSandbox } from "../src/sandbox/index.ts";
import { ensureWorkDir } from "../src/sandbox/workspace.ts";
import { assistantWorkDir } from "../src/config.ts";
import { startLocalSandbox, type LocalSandbox } from "./fixtures/local-sandbox.ts";
import { makeHob, waitFor, type TestHob } from "./helpers.ts";
import { readFileSync, writeFileSync as writeStored } from "./stored-files.ts";

let local: LocalSandbox, hob: TestHob;
const MB = 1024 * 1024, sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

beforeAll(async () => { local = await startLocalSandbox(5); });
beforeEach(() => {
  const tmp = process.env.TMPDIR;
  mkdirSync(join(local.data, "users"), { recursive: true });
  process.env.TMPDIR = join(local.data, "users");
  process.env.HOB_SANDBOX_SOCKET = local.service.socketPath;
  try { hob = makeHob({}, { memory: "off" }); } finally { if (tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmp; }
});
afterEach(async () => {
  await hob.runtime.channels.stop();
  await hob.runtime.plugins.close();
  await stopSandbox(hob.home);
  hob.close();
  delete process.env.HOB_SANDBOX_SOCKET;
});
afterAll(async () => { await local.close(); });

it("5 MB 的文件收得到、发得出，一个字节不差；换成指到别人目录的链接就只给一句话", async () => {
  const { channels, plugins, router } = hob.runtime, dir = join(hob.home, "plugins/courier"), log = join(hob.home, "plugin-data/sent.jsonl");
  mkdirSync(dir, { recursive: true });
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify({ name: "courier", version: "1.0.0", extensions: { "com.hob.plugins": { keepAlive: true, channel: { config: [], capabilities: { maxText: 2000, files: true, images: true } } } } }));
  writeFileSync(join(dir, "server.mjs"), `
    import { appendFileSync } from "node:fs";
    import { createHash } from "node:crypto";
    import { serve } from ${JSON.stringify(fileURLToPath(new URL("./fixtures/channels/mcp.mjs", import.meta.url)))};
    const big = Buffer.alloc(5 * 1024 * 1024, "渡口木牌");
    const push = serve({
      start: async ({ line }) => { setTimeout(() => push({ line: line.id, events: [{ kind: "message", chat: { chatId: "ann" }, private: true, from: { userId: "ann" }, messageId: "m1", text: "看看这张图", files: [{ ref: "big", name: "big.bin" }] }] }), 50); return {}; },
      download: async () => ({ name: "big.bin", mime: "application/octet-stream", data: big.toString("base64") }),
      send: async ({ message }) => { const data = message.file && Buffer.from(message.file.data, "base64"); appendFileSync(${JSON.stringify(log)}, JSON.stringify({ text: message.text, size: data?.length, sha: data && createHash("sha256").update(data).digest("hex"), inside: process.env.INSIDE }) + "\\n"); return { id: "x" }; },
    });
  `);
  writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { chat: { command: process.execPath, args: [join(dir, "server.mjs")] } } }));
  writeStored(join(hob.home, "system/plugins.json"), JSON.stringify({ plugins: [{ id: "courier", version: "1.0.0", source: "custom", enabled: true, tools: {}, config: {} }] }));
  await plugins.start();
  const id = "ln-1", node = { kind: "assistant", assistantId: "hob" } as const;
  channels.store.saveLine({ id, platform: "courier", config: {}, secrets: {}, owner: { userId: "ann", chatId: "ann" }, node, createdAt: new Date().toISOString() });
  await channels.start();
  const uploaded = () => router.items("hob").items.flatMap((item) => (item.kind === "user" && item.files) || [])[0];
  await waitFor(() => Boolean(uploaded()), 20_000);
  expect(sha(readFileSync(uploaded()!) as unknown as Uint8Array)).toBe(sha(Buffer.alloc(5 * MB, "渡口木牌")));

  await router.waitIdle("hob");
  const work = ensureWorkDir(hob.home, assistantWorkDir(hob.home, "hob")), photo = join(work, "photo.png"), data = randomBytes(5 * MB);
  writeFileSync(photo, data);
  const sent = (): { text: string; size?: number; sha?: string; inside?: string }[] => { try { return String(readFileSync(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line)); } catch { return []; } };
  const send = (itemId: string, path: string) => channels.outbox.repeat(channels.store.line(id)!, node, { kind: "file", id: itemId, at: new Date().toISOString(), path, name: path.split("/").pop()! } as never);
  send("f-1", photo);
  await waitFor(() => sent().some((entry) => entry.size), 20_000);
  expect(sent().find((entry) => entry.size)).toMatchObject({ size: 5 * MB, sha: sha(data), inside: "yes" });

  // 用户的程序能写工作目录：换成指到别人目录的链接，Hob 不能替他读
  const diary = join(local.data, "users/neighbour/diary.txt"), trap = join(work, "notes.txt");
  mkdirSync(dirname(diary), { recursive: true });
  writeFileSync(diary, "邻居的日记");
  symlinkSync(diary, trap);
  send("f-2", trap);
  await waitFor(() => sent().some((entry) => entry.text.includes("notes.txt")), 20_000);
  expect(sent().find((entry) => entry.text.includes("notes.txt"))!.size).toBeUndefined();
}, 60_000);
