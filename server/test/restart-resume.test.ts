// 票 410 调查：立刻退出（SIGINT/SIGTERM）那条路。
// main.ts 的 onSignal 走 shutdown(true)：记下被打断的回合（interrupted-turns.json）就退出。
// 重启后 router.recover() 按记录 + 会话文件判断被打断的回合，自动续跑：
// 悬空工具调用补上失败结果，续跑提示发给模型，让它接着做完；任务则标成「Hob 重启，任务中断」。
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { applyEngineEnv } from "../src/boot.ts";
import { startHob } from "../src/main.ts";
import { PiHost } from "../src/pi.ts";
import { defaultSettings } from "../src/settings.ts";
import { call, text, waitFor } from "./helpers.ts";
import { existsSync, rmSync, writeFileSync } from "./stored-files.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTempHome(fauxModelId = "faux-1") {
  const home = mkdtempSync(join(tmpdir(), "hob-restart-resume-"));
  applyEngineEnv(process.env, home);
  const modelRef = `hob-faux/${fauxModelId}`;
  const defaults = defaultSettings("Asia/Shanghai");
  mkdirSync(join(home, "system"), { recursive: true });
  writeFileSync(
    join(home, "system", "settings.json"),
    JSON.stringify({
      revision: 1,
      settings: {
        general: { ...defaults.general, locale: "zh-CN" },
        providers: [],
        models: {
          roster: [{ ref: modelRef, note: "" }],
          conversation: { ref: modelRef, thinking: "off" },
          work: { ref: modelRef, thinking: "off" },
          suggest: null,
        },
        work: defaults.work,
      },
      memory: { provider: "off" },
    }),
  );
  const faux = fauxProvider({
    provider: "hob-faux",
    models: [{ id: fauxModelId, contextWindow: 200_000 }],
    tokensPerSecond: 200_000,
  });
  const pi = new PiHost({
    home,
    engineDir: join(home, "system", "engine"),
    nativeProviders: [faux.provider],
    retry: { maxRetries: 1, baseDelayMs: 5 },
  });
  return { home, faux, pi };
}

function restartPi(home: string, modelId: string, responses: ReturnType<typeof text>[]) {
  const faux2 = fauxProvider({
    provider: "hob-faux",
    models: [{ id: modelId, contextWindow: 200_000 }],
    tokensPerSecond: 200_000,
  });
  faux2.setResponses(responses);
  const pi2 = new PiHost({
    home,
    engineDir: join(home, "system", "engine"),
    nativeProviders: [faux2.provider],
    retry: { maxRetries: 1, baseDelayMs: 5 },
  });
  return pi2;
}

describe("立刻退出后的续跑（票 410 问题 3）", () => {
  it("回复到一半被打断的对话轮：重启后自动续上，模型带着原上下文接着做完", async () => {
    const { home, faux, pi } = makeTempHome();
    const prevEnvPassword = process.env.HOB_PASSWORD;
    process.env.HOB_PASSWORD = "test";
    const server = await startHob({ home, port: 0, pi });
    cleanups.push(async () => {
      if (prevEnvPassword === undefined) delete process.env.HOB_PASSWORD;
      else process.env.HOB_PASSWORD = prevEnvPassword;
    });
    server.runtime.assistantLook.autoWrite = false;

    const gate = deferred<void>();
    let modelStarted = false;
    faux.setResponses([
      async () => {
        modelStarted = true;
        await gate.promise;
        return text("来不及说完");
      },
    ]);
    await server.runtime.router.send("hob", { text: "说一段长话" });
    // 等到模型真的开始回复（用户消息已落盘）再停：停在更早的位置会话文件还是空的，没东西可续
    await waitFor(() => modelStarted);

    // 立刻停（SIGINT/SIGTERM 同一条路）：记下被打断的回合就退出
    await server.close();
    gate.resolve();
    expect(existsSync(join(home, "system", "interrupted-turns.json"))).toBe(true);

    const pi2 = restartPi(home, "faux-1", [text("接着说完了")]);
    const restarted = await startHob({ home, port: 0, pi: pi2 });
    cleanups.push(async () => {
      await restarted.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 续跑提示发给模型（会话里能看到），这一轮接着做完。
    // 提示和回复是先后落盘的两条：负载下回复可能还没进会话，等两条都到了再断言
    await waitFor(() => {
      const all = JSON.stringify(restarted.runtime.router.sessionEntries("hob"));
      return all.includes("接着把用户交代的事做完") && all.includes("接着说完了");
    });
    const raw = JSON.stringify(restarted.runtime.router.sessionEntries("hob"));
    expect(raw).toContain("Hob 刚刚重启");
    expect(raw).toContain("接着说完了");
  });

  it("工具执行到一半被打断：重启后给这次调用补上失败结果，模型带着上下文接着做，命令不自动重跑", async () => {
    const { home, faux, pi } = makeTempHome();
    const prevEnvPassword = process.env.HOB_PASSWORD;
    process.env.HOB_PASSWORD = "test";
    const server = await startHob({ home, port: 0, pi });
    cleanups.push(async () => {
      if (prevEnvPassword === undefined) delete process.env.HOB_PASSWORD;
      else process.env.HOB_PASSWORD = prevEnvPassword;
    });
    server.runtime.assistantLook.autoWrite = false;

    // 让模型发起一条要跑 5 秒的命令，等到 bash 工具调用已落进会话再立刻停掉，不靠固定 sleep 猜
    faux.setResponses([call("bash", { command: "sleep 5" })]);
    await server.runtime.router.send("hob", { text: "跑一条命令" });
    await waitFor(() =>
      server.runtime.router.sessionEntries("hob").some(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "assistant" &&
          Array.isArray(entry.message.content) &&
          entry.message.content.some((part) => part.type === "toolCall" && part.name === "bash"),
      ),
    );
    await server.close();

    const pi2 = restartPi(home, "faux-1", [text("接着做完了")]);
    const restarted = await startHob({ home, port: 0, pi: pi2 });
    cleanups.push(async () => {
      await restarted.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // 悬空的工具调用补上失败结果（bash 的还提示「可能跑到一半，要用就重跑」），
    // 续跑提示写明「中断的调用已补上失败结果」，模型接着做完
    await waitFor(() => JSON.stringify(restarted.runtime.router.sessionEntries("hob")).includes("中断的调用已补上失败结果"));
    await waitFor(() => JSON.stringify(restarted.runtime.router.sessionEntries("hob")).includes("接着做完了"));
    const raw = JSON.stringify(restarted.runtime.router.sessionEntries("hob"));
    expect(raw).toContain("Hob 重启，这次调用被中断，没有结果");
    expect(raw).toContain("命令可能跑到一半");
    expect(raw).toContain("接着做完了");
  });

  it("正在跑的任务：重启后标成失败（Hob 重启，任务中断），不自动续做", async () => {
    const { home, faux, pi } = makeTempHome();
    const prevEnvPassword = process.env.HOB_PASSWORD;
    process.env.HOB_PASSWORD = "test";
    const server = await startHob({ home, port: 0, pi });
    cleanups.push(async () => {
      if (prevEnvPassword === undefined) delete process.env.HOB_PASSWORD;
      else process.env.HOB_PASSWORD = prevEnvPassword;
    });
    server.runtime.assistantLook.autoWrite = false;

    const jobGate = deferred<void>();
    faux.setResponses([
      async () => {
        await jobGate.promise;
        return call("report", { outcome: "done", result: "报表好了" });
      },
    ]);
    const job = await server.runtime.jobs.start("hob", { title: "耗时任务", instruction: "生成报表" });
    await waitFor(() => server.runtime.jobs.isActive(job.id));

    await server.close();
    jobGate.resolve();

    const pi2 = restartPi(home, "faux-1", [text("好")]);
    const restarted = await startHob({ home, port: 0, pi: pi2 });
    cleanups.push(async () => {
      await restarted.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const stored = restarted.runtime.store.job(job.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.statusReason).toBe("Hob 重启，任务中断");
    expect(stored?.endedAt).toBeDefined();
  });

  it("立即关闭（SIGINT/SIGTERM 路径）仍记录被打断的回合，行为不变", async () => {
    const { home, faux, pi } = makeTempHome();
    const prevEnvPassword = process.env.HOB_PASSWORD;
    process.env.HOB_PASSWORD = "test";
    const server = await startHob({ home, port: 0, pi });
    cleanups.push(async () => {
      if (prevEnvPassword === undefined) delete process.env.HOB_PASSWORD;
      else process.env.HOB_PASSWORD = prevEnvPassword;
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    server.runtime.assistantLook.autoWrite = false;

    const gate = deferred<void>();
    faux.setResponses([
      async () => {
        await gate.promise;
        return text("来不及说完");
      },
    ]);

    await server.runtime.router.send("hob", { text: "正在说一半" });
    await waitFor(() => server.runtime.router.isBusy("hob"));

    await server.close();
    gate.resolve();
    expect(existsSync(join(home, "system", "interrupted-turns.json"))).toBe(true);
  });
});