import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FillLoginCandidate } from "../../shared/types.ts";
import {
  canUseForPasswordLogin,
  clearLoginScreenCache,
  credentialCandidates,
  decideLogin,
  findMatchingCredential,
  groupFillCandidates,
  prepareLogin,
  preparePasskeyAdd,
  queryCredentialCandidates,
  rememberAutoLogin,
  resolveEntryProvider,
  selectEntryProviders,
  type PageInfo,
} from "../src/login.ts";
import { classifyCredentialError, sanitizeCredentialError } from "../src/plugin-host.ts";
import { URI_MATCH_BASE_DOMAIN, URI_MATCH_EXACT, URI_MATCH_HOST, URI_MATCH_STARTS_WITH } from "../src/uri-match.ts";
import { makeHob } from "./helpers.ts";
import { writeFileSync } from "./stored-files.ts";

const FAKE_CRED_FIXTURE = fileURLToPath(new URL("./fixtures/fake-credential-mcp.mjs", import.meta.url));
const hobs: ReturnType<typeof makeHob>[] = [];

afterEach(async () => {
  for (const hob of hobs.splice(0)) {
    await hob.runtime.plugins.close();
    hob.close();
  }
});

function passwordPage(url = "https://forum.example.net/login"): PageInfo {
  const parsed = new URL(url);
  return {
    url,
    pageUrl: url,
    host: parsed.hostname,
    port: parsed.port,
    frameUrl: url,
    frameOrdinal: 0,
    inputs: [
      { index: 0, type: "email", autocomplete: "username", name: "email", id: "email", value: "", beforePassword: true },
      { index: 1, type: "password", autocomplete: "current-password", name: "password", id: "password", value: "", beforePassword: false },
    ],
    usernameIndex: 0,
    passwordIndex: 1,
  };
}

function otpPage(url = "https://forum.example.net/verify"): PageInfo {
  const parsed = new URL(url);
  return {
    url,
    pageUrl: url,
    host: parsed.hostname,
    port: parsed.port,
    frameUrl: url,
    frameOrdinal: 0,
    inputs: [
      { index: 0, type: "text", autocomplete: "one-time-code", name: "otp", id: "otp", value: "", beforePassword: false },
    ],
    otpIndex: 0,
  };
}

function emptyPage(url = "https://passkey.example.org/login"): PageInfo {
  const parsed = new URL(url);
  return {
    url,
    pageUrl: url,
    host: parsed.hostname,
    port: parsed.port,
    frameUrl: url,
    frameOrdinal: 0,
    inputs: [],
  };
}

function installFakeBitwarden(
  hob: ReturnType<typeof makeHob>,
  options: {
    id?: string;
    displayName?: string;
    mode?: string;
    delayMs?: number;
    logins?: unknown[];
    secretLeak?: string;
    passkeys?: boolean;
    requireConfig?: boolean;
    configValue?: string;
    assistants?: string[];
    enabled?: boolean;
  } = {},
): string {
  const id = options.id ?? "bitwarden";
  const dir = join(hob.home, "plugins", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify({
    name: id,
    displayName: options.displayName ?? "Bitwarden",
    version: "1.0.0",
    description: "Fake Bitwarden credential provider for tests.",
    extensions: { "com.hob.plugins": { credentials: true } },
    ...(options.requireConfig ? {
      userConfig: {
        API_SECRET: { type: "string", title: "API Secret", required: true, sensitive: true },
      },
    } : {}),
  }));
  writeFileSync(join(dir, "mcp.json"), JSON.stringify({
    mcpServers: {
      bw: {
        command: process.execPath,
        args: [FAKE_CRED_FIXTURE],
        env: {
          FAKE_CRED_MODE: options.mode ?? "ok",
          FAKE_CRED_DELAY_MS: String(options.delayMs ?? 0),
          FAKE_CRED_LOGINS: JSON.stringify(options.logins ?? []),
          FAKE_CRED_SECRET_LEAK: options.secretLeak ?? "",
          FAKE_CRED_PASSKEYS: options.passkeys ? "1" : "0",
          ...(options.requireConfig ? { API_SECRET: "${user_config.API_SECRET}" } : {}),
        },
      },
    },
  }));
  const pluginsFile = join(hob.home, "system", "plugins.json");
  const current = hob.runtime.plugins.store.list();
  const next = current.filter((p) => p.id !== id);
  next.push({
    id,
    version: "1.0.0",
    source: "local-test",
    enabled: options.enabled ?? true,
    ...(options.assistants ? { assistants: options.assistants } : {}),
    config: {},
    tools: {},
  });
  mkdirSync(join(hob.home, "system"), { recursive: true });
  writeFileSync(pluginsFile, JSON.stringify({ plugins: next }, null, 2));
  if (options.requireConfig && options.configValue) {
    hob.runtime.plugins.store.saveConfig(id, { API_SECRET: options.configValue });
  }
  return id;
}

describe("双库统一查询、故障隔离与无秘密泄漏（真实 PluginHost + 内置密码库 + 假 Bitwarden）", () => {
  it("内置密码库和 Bitwarden 存在同名同用户名甚至同 ID 条目时不串库、不合并能力，并按用户名分组保留各自来源", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    await host.start();
    const save = host.credentialProvidersForPlugin("vault", "save")[0]!;
    const savedVault = await host.callCredential(save, {
      name: "Example 论坛",
      uris: ["https://forum.example.net/login"],
      username: "lin@example.com",
      password: "vault-secret-password",
      folder: "工作",
    });

    // Bitwarden 故意使用和内置库完全相同的 id / name / username，但只有 TOTP 没有密码
    installFakeBitwarden(hob, {
      logins: [{
        id: savedVault.id,
        name: "Example 论坛",
        username: "lin@example.com",
        folder: "公司",
        purpose: "工作审批",
        uris: ["https://forum.example.net/"],
        hasPassword: false,
        hasTotp: true,
        hasPasskey: false,
        // 即使插件误返回敏感字段，也绝不进入 FillLoginCandidate
        notes: "RECOVERY-CODE-DO-NOT-EXPOSE",
        password: "LEAKED-RAW-PASSWORD",
        totp: "JBSWY3DPEHPK3PXP",
      }],
    });
    host.store.patch("bitwarden", { fillTotp: true });
    await host.reload("bitwarden");

    const query = await queryCredentialCandidates(
      hob.runtime,
      "hob",
      "forum.example.net",
      undefined,
      "https://forum.example.net/login",
      { intent: "password" },
    );

    expect(query.completeness).toBe("complete");
    expect(query.hasUnavailableProviders).toBe(false);
    expect(query.matched.map((c) => `${c.provider}:${c.id}`).sort()).toEqual([
      `bitwarden:${savedVault.id}`,
      `vault:${savedVault.id}`,
    ]);

    const vaultItem = query.matched.find((c) => c.provider === "vault")!;
    const bwItem = query.matched.find((c) => c.provider === "bitwarden")!;
    expect(vaultItem.hasPassword).toBe(true);
    expect(vaultItem.hasTotp).toBe(false);
    expect(vaultItem.folder).toBe("工作");
    expect(bwItem.hasPassword).toBe(false);
    expect(bwItem.hasTotp).toBe(true);
    expect(bwItem.folder).toBe("公司");
    expect(bwItem.purpose).toBe("工作审批");

    // 绝不泄露 notes / password / totp
    const serialized = JSON.stringify(query);
    expect(serialized).not.toContain("RECOVERY-CODE-DO-NOT-EXPOSE");
    expect(serialized).not.toContain("LEAKED-RAW-PASSWORD");
    expect(serialized).not.toContain("JBSWY3DPEHPK3PXP");
    expect(serialized).not.toContain("vault-secret-password");

    // 按用户名分组但绝不跨库合并条目
    expect(query.groups).toHaveLength(1);
    expect(query.groups[0]).toMatchObject({
      key: "lin@example.com",
      label: "lin@example.com",
      multiProvider: true,
    });
    expect(query.groups[0]!.candidates).toHaveLength(2);

    // 密码页：只给有密码的 vault，绝不把只有 TOTP 的 Bitwarden 当成密码候选
    const pwDecision = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, passwordPage());
    expect(pwDecision.kind).toBe("approval");
    if (pwDecision.kind !== "approval") throw new Error("unreachable");
    expect(pwDecision.approval.candidates.map((c) => `${c.provider}:${c.id}`)).toEqual([`vault:${savedVault.id}`]);

    // 验证码页：只给有 TOTP 且开了代填的 Bitwarden，不拿 vault 凑数
    const otpDecision = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, otpPage(),{action:"totp"});
    expect(otpDecision.kind).toBe("approval");
    if (otpDecision.kind !== "approval") throw new Error("unreachable");
    expect(otpDecision.totp).toBe(true);
    expect(otpDecision.approval.candidates.map((c) => `${c.provider}:${c.id}`)).toEqual([`bitwarden:${savedVault.id}`]);
  });

  it("一个提供者超时挂起时独立超时隔离，另一个提供者仍正常返回且总耗时受控", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    await host.start();
    const save = host.credentialProvidersForPlugin("vault", "save")[0]!;
    await host.callCredential(save, {
      name: "Example 论坛",
      uris: ["https://forum.example.net/login"],
      username: "lin@example.com",
      password: "vault-pw-timeout-test",
    });

    // Bitwarden 延迟 5 秒，而单库超时设为 150ms
    installFakeBitwarden(hob, { mode: "ok", delayMs: 5000, logins: [{ id: "bw-slow", name: "Example 论坛", username: "slow@example.com", uris: ["https://forum.example.net/"], hasPassword: true }] });
    await host.reload("bitwarden");

    const started = Date.now();
    const query = await queryCredentialCandidates(
      hob.runtime,
      "hob",
      "forum.example.net",
      undefined,
      "https://forum.example.net/login",
      { timeoutMs: 150, intent: "password" },
    );
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(2000);
    expect(query.completeness).toBe("partial");
    expect(query.hasUnavailableProviders).toBe(true);
    expect(query.matched.map((c) => c.provider)).toEqual(["vault"]);
    expect(query.providerReports).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "vault", status: "ok", matchedCount: 1 }),
      expect.objectContaining({ provider: "bitwarden", status: "timeout" }),
    ]));
    expect(query.providerReports.find((r) => r.provider === "bitwarden")?.matchedCount).toBeUndefined();

    // decideLogin 仍继续提供 vault 候选供用户选择，并在详情与契约里注明 Bitwarden 超时
    const decision = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, passwordPage(), { timeoutMs: 150 });
    expect(decision.kind).toBe("approval");
    if (decision.kind !== "approval") throw new Error("unreachable");
    expect(decision.approval.candidates.map((c) => c.provider)).toEqual(["vault"]);
    expect(decision.approval.queryCompleteness).toBe("partial");
    expect(decision.approval.providerReports?.find((r) => r.provider === "bitwarden")?.status).toBe("timeout");
    expect(decision.detail).toContain("Bitwarden（查询超时）");
  });

  it("提供者报错中包含配置密钥、令牌、otpauth 和堆栈时全部脱敏，绝不泄漏", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    const secretApiKey = "bw-config-secret-998877";
    const leakedPw = "RawInlinePassword#42";
    installFakeBitwarden(hob, {
      mode: "error_secret",
      requireConfig: true,
      configValue: secretApiKey,
      secretLeak: `${leakedPw}`,
    });
    await host.start();

    const query = await queryCredentialCandidates(
      hob.runtime,
      "hob",
      "forum.example.net",
      undefined,
      "https://forum.example.net/login",
    );
    expect(query.completeness).toBe("unknown");
    expect(query.providerReports).toHaveLength(1);
    const report = query.providerReports[0]!;
    expect(report.status).toBe("failed");
    expect(report.reason).toBeDefined();
    expect(report.reason).not.toContain(secretApiKey);
    expect(report.reason).not.toContain(leakedPw);
    expect(report.reason).not.toContain("tok_live_888");
    expect(report.reason).not.toContain("JBSWY3DPEHPK3PXP");
    expect(report.reason).not.toContain("secretFn");
    expect(report.reason).not.toContain("\n");
  });

  it("严格区分「无结果（complete+empty）」与「未知（partial/unknown）」，不把查询失败当空库误导重建条目", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    // Bitwarden 已启用但已锁定
    installFakeBitwarden(hob, { mode: "locked", secretLeak: "bw-sess-secret-123" });
    await host.start();

    // 1. vault 为空 + Bitwarden 锁定 → partial，不能弹录入卡误导用户重建账号
    const lockedDecision = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, passwordPage());
    expect(lockedDecision.kind).toBe("failed");
    if (lockedDecision.kind !== "failed") throw new Error("unreachable");
    expect(lockedDecision.text).toContain("已锁定");
    expect(lockedDecision.text).toContain("没有引导重新录入");
    expect(lockedDecision.text).not.toContain("bw-sess-secret-123");

    // TOTP 和 Passkey 页同样不把锁定/失败说成「密码管理器里没有登录」
    const totpDecision = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, otpPage(), {action:"totp"});
    expect(totpDecision.kind).toBe("failed");
    if (totpDecision.kind !== "failed") throw new Error("unreachable");
    expect(totpDecision.text).toContain("已锁定");

    const passkeyDecision = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, emptyPage("https://forum.example.net/login"), {action:"passkey"});
    expect(passkeyDecision.kind).toBe("failed");
    if (passkeyDecision.kind !== "failed") throw new Error("unreachable");
    expect(passkeyDecision.text).toContain("已锁定");

    // 2. Bitwarden 缺少必填配置（pending_config）→ 分类为 unconfigured，同样不当成空库
    installFakeBitwarden(hob, { requireConfig: true });
    await host.reload("bitwarden");
    const unconfigQuery = await queryCredentialCandidates(hob.runtime, "hob", "forum.example.net", undefined, "https://forum.example.net/login");
    expect(unconfigQuery.completeness).toBe("partial");
    expect(unconfigQuery.providerReports.find((r) => r.provider === "bitwarden")?.status).toBe("unconfigured");
    const unconfigDecision = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, passwordPage());
    expect(unconfigDecision.kind).toBe("failed");
    if (unconfigDecision.kind !== "failed") throw new Error("unreachable");
    expect(unconfigDecision.text).toContain("尚未完成配置");

    // 3. Bitwarden 正常返回空列表 → 两个库都确认空（complete）→ 才弹出录入卡
    installFakeBitwarden(hob, { mode: "ok", logins: [] });
    await host.reload("bitwarden");
    const confirmedEmpty = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, passwordPage());
    expect(confirmedEmpty.kind).toBe("entry");

    // 4. 用户主动关闭 Bitwarden（disabled）而 vault 启用且为空 → 属于明确关闭，不阻断 vault 录入
    host.store.patch("bitwarden", { enabled: false });
    await host.reload("bitwarden");
    const disabledQuery = await queryCredentialCandidates(hob.runtime, "hob", "forum.example.net", undefined, "https://forum.example.net/login");
    expect(disabledQuery.completeness).toBe("complete");
    expect(disabledQuery.providerReports.find((r) => r.provider === "bitwarden")?.status).toBe("disabled");
    const afterDisable = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, passwordPage());
    expect(afterDisable.kind).toBe("entry");
  });

  it("显式指定来源不可用时绝不擅自换用另一库，并告知其他有权访问的可用来源", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    installFakeBitwarden(hob, { mode: "locked" });
    await host.start();
    const save = host.credentialProvidersForPlugin("vault", "save")[0]!;
    await host.callCredential(save, {
      name: "Example 论坛",
      uris: ["https://forum.example.net/login"],
      username: "lin@example.com",
      password: "vault-password-only",
    });

    // 指定用 Bitwarden，但 Bitwarden 已锁定：即使 vault 有匹配账号也绝不擅自切到 vault
    const query = await queryCredentialCandidates(
      hob.runtime,
      "hob",
      "forum.example.net",
      undefined,
      "https://forum.example.net/login",
      { providerId: "bitwarden" },
    );
    expect(query.candidates).toEqual([]);
    expect(query.matched).toEqual([]);
    expect(query.completeness).toBe("unknown");
    expect(query.requestedProviderFailure?.provider).toBe("bitwarden");
    expect(query.requestedProviderFailure?.status).toBe("locked");
    expect(query.alternativeProviders).toEqual([{ provider: "vault", providerName: "密码库" }]);

    const decision = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, passwordPage(), { providerId: "bitwarden" });
    expect(decision.kind).toBe("failed");
    if (decision.kind !== "failed") throw new Error("unreachable");
    expect(decision.text).toContain("未自动切换其他库");
    expect(decision.text).toContain("已锁定");
    expect(decision.text).toContain("密码库");

    // 显式指定关闭的库做保存目标时，同样拒绝静默换库
    host.store.patch("bitwarden", { enabled: false });
    await host.reload("bitwarden");
    const entryCheck = resolveEntryProvider(hob.runtime, "hob", "bitwarden");
    expect(entryCheck.ok).toBe(false);
    if (entryCheck.ok) throw new Error("unreachable");
    expect(entryCheck.failure.status).toBe("disabled");
    expect(entryCheck.alternatives).toEqual([{ provider: "vault", providerName: "密码库" }]);
  });

  it("当前助手无权访问的凭据库绝不披露，显式指定无权库时不泄漏真实名称且不回退", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    installFakeBitwarden(hob, {
      id: "corp-vault",
      displayName: "绝密企业密码库",
      mode: "locked",
      assistants: ["other-assistant"],
    });
    await host.start();

    // 普通查询对 "hob" 完全不可见 corp-vault，也不受其锁定状态影响
    const query = await queryCredentialCandidates(hob.runtime, "hob", "forum.example.net", undefined, "https://forum.example.net/login");
    expect(query.completeness).toBe("complete");
    expect(query.providerReports.map((r) => r.provider)).toEqual(["vault"]);
    expect(JSON.stringify(query)).not.toContain("corp-vault");
    expect(JSON.stringify(query)).not.toContain("绝密企业密码库");

    // 显式指定无权访问的 corp-vault：返回 unauthorized 且不暴露 displayName「绝密企业密码库」
    const explicit = await queryCredentialCandidates(
      hob.runtime,
      "hob",
      "forum.example.net",
      undefined,
      "https://forum.example.net/login",
      { providerId: "corp-vault" },
    );
    expect(explicit.requestedProviderFailure?.status).toBe("unauthorized");
    expect(explicit.requestedProviderFailure?.providerName).toBe("corp-vault");
    expect(JSON.stringify(explicit)).not.toContain("绝密企业密码库");
    expect(explicit.candidates).toEqual([]);
  });

  it("覆盖启动崩溃（unavailable）、列表工具关闭（disabled）、未登录（needs_login）、无权（unauthorized）与格式损坏（failed）分类", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");

    // 1. 列表工具被单独关闭 → disabled（不影响 vault 正常工作）
    installFakeBitwarden(hob, { mode: "ok", logins: [] });
    await host.start();
    host.store.patch("bitwarden", { tools: { credentials_list: { enabled: false } } });
    const toolDisabled = await queryCredentialCandidates(hob.runtime, "hob", "forum.example.net", undefined, "https://forum.example.net/login");
    expect(toolDisabled.providerReports.find((r) => r.provider === "bitwarden")?.status).toBe("disabled");
    expect(toolDisabled.completeness).toBe("complete");

    // 2. needs_login / unauthorized / bad_shape 各自精确分类
    host.store.patch("bitwarden", { tools: {} });
    for (const [mode, expected] of [["needs_login", "needs_login"], ["unauthorized", "unauthorized"], ["bad_shape", "failed"]] as const) {
      installFakeBitwarden(hob, { mode });
      await host.reload("bitwarden");
      const q = await queryCredentialCandidates(hob.runtime, "hob", "forum.example.net", undefined, "https://forum.example.net/login");
      expect(q.completeness).toBe("partial");
      expect(q.providerReports.find((r) => r.provider === "bitwarden")?.status).toBe(expected);
    }

    // 3. 进程启动失败（status=error）→ unavailable，同样不当成空库
    const dir = join(hob.home, "plugins", "bitwarden");
    writeFileSync(join(dir, "mcp.json"), JSON.stringify({
      mcpServers: { bw: { command: "/nonexistent/binary-for-hob-test", args: [] } },
    }));
    await host.reload("bitwarden");
    const broken = await queryCredentialCandidates(hob.runtime, "hob", "forum.example.net", undefined, "https://forum.example.net/login");
    expect(broken.completeness).toBe("partial");
    expect(broken.providerReports.find((r) => r.provider === "bitwarden")?.status).toBe("unavailable");
  });

  it("已永久授权 Bitwarden 但其锁定时，绝不自动替填内置库同名账号，而是交由用户明确选择并注明 Bitwarden 状态", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    installFakeBitwarden(hob, { mode: "locked" });
    await host.start();
    const save = host.credentialProvidersForPlugin("vault", "save")[0]!;
    await host.callCredential(save, {
      name: "Example 论坛",
      uris: ["https://forum.example.net/login"],
      username: "lin@example.com",
      password: "vault-password-separate",
    });

    // 之前永久允许的是 Bitwarden 的同用户名条目
    rememberAutoLogin(hob.runtime, {
      provider: "bitwarden",
      providerName: "Bitwarden",
      id: "bw-same-user",
      name: "Example 论坛",
      username: "lin@example.com",
      uris: ["https://forum.example.net/"],
    }, "forum.example.net");

    const decision = await decideLogin(hob.runtime, "hob", "forum.example.net", undefined, passwordPage());
    // 绝不自动代填 vault：必须弹审批卡由用户决定，并附上 Bitwarden 已锁定状态
    expect(decision.kind).toBe("approval");
    if (decision.kind !== "approval") throw new Error("unreachable");
    expect(decision.approval.candidates.map((c) => c.provider)).toEqual(["vault"]);
    expect(decision.approval.queryCompleteness).toBe("partial");
    expect(decision.approval.providerReports?.find((r) => r.provider === "bitwarden")?.status).toBe("locked");
    expect(decision.detail).toContain("Bitwarden（已锁定）");
  });
});

describe("能力元数据（hasPassword 三态兼容）与防错配密码登录", () => {
  const makeMockRuntime = (
    hob: ReturnType<typeof makeHob>,
    providers: Array<{
      id: string;
      name: string;
      logins?: unknown[];
      error?: Error;
      delayMs?: number;
      fillsTotp?: boolean;
      usesPasskeys?: boolean;
      supportsPasskeys?: boolean;
      hasSecret?: boolean;
      hasSave?: boolean;
    }>,
  ) => ({
    ...hob.runtime,
    plugins: {
      hasCredentialProvider: () => true,
      credentialProviders: (_assistant: string, role?: string) => providers
        .filter((p) => {
          if (role === "secret") return p.hasSecret !== false;
          if (role === "save") return p.hasSave !== false;
          return true;
        })
        .map((p) => ({ pluginId: p.id, providerName: p.name, service: p.id, tool: role ?? "list", role: role ?? "list" })),
      credentialRolesForPlugin: (pluginId: string) => {
        const p = providers.find((item) => item.id === pluginId);
        return ["list", ...(p?.hasSecret !== false ? ["secret"] : []), ...(p?.hasSave !== false ? ["save"] : [])];
      },
      fillsTotp: (pluginId: string) => providers.find((p) => p.id === pluginId)?.fillsTotp ?? false,
      usesPasskeys: (pluginId: string) => providers.find((p) => p.id === pluginId)?.usesPasskeys ?? false,
      supportsPasskeys: (pluginId: string) => providers.find((p) => p.id === pluginId)?.supportsPasskeys ?? false,
      callCredential: async (provider: { pluginId: string }) => {
        const p = providers.find((item) => item.id === provider.pluginId);
        if (!p) throw new Error("provider missing");
        if (p.delayMs) await new Promise((resolve) => setTimeout(resolve, p.delayMs));
        if (p.error) throw p.error;
        return { logins: p.logins ?? [] };
      },
    },
  }) as any;

  it("hasPassword 未声明（undefined）兼容老插件允许密码登录；明确 false（仅通行密钥或仅 TOTP）绝不当成密码登录", async () => {
    const hob = makeHob(); hobs.push(hob);

    // 1. 老插件未声明 hasPassword → 视为未知（undefined），仍允许走密码登录审批
    const legacyRuntime = makeMockRuntime(hob, [{
      id: "legacy",
      name: "老插件",
      logins: [{ id: "old-1", name: "旧站", username: "u@example.com", uris: ["https://forum.example.net/"] }],
    }]);
    const legacyQuery = await queryCredentialCandidates(legacyRuntime, "hob", "forum.example.net", undefined, "https://forum.example.net/login", { intent: "password" });
    expect(legacyQuery.matched[0]!.hasPassword).toBeUndefined();
    expect(canUseForPasswordLogin(legacyQuery.matched[0]!)).toBe(true);
    const legacyDecision = await decideLogin(legacyRuntime, "hob", "forum.example.net", undefined, passwordPage());
    expect(legacyDecision.kind).toBe("approval");

    // 2. 只有通行密钥（hasPassword: false, hasPasskey: true），且开关开着 → 不走密码审批，指引助手寻找通行密钥入口并传 passkey: true
    const passkeyOnRuntime = makeMockRuntime(hob, [{
      id: "vault",
      name: "密码库",
      usesPasskeys: true,
      supportsPasskeys: true,
      logins: [{ id: "pk-only", name: "无密站", username: "pk@example.com", uris: ["https://forum.example.net/"], hasPassword: false, hasPasskey: true, rpIds: ["forum.example.net"] }],
    }]);
    const pkOnDecision = await decideLogin(passkeyOnRuntime, "hob", "forum.example.net", undefined, passwordPage());
    expect(pkOnDecision.kind).toBe("message");
    if (pkOnDecision.kind !== "message") throw new Error("unreachable");
    expect(pkOnDecision.text).toContain("没有可用的密码");

    // 3. 只有通行密钥（hasPassword: false, hasPasskey: true），开关关着 → 自己登录卡并说明开关位置，不弹录入卡
    const passkeyOffRuntime = makeMockRuntime(hob, [{
      id: "vault",
      name: "密码库",
      usesPasskeys: false,
      supportsPasskeys: true,
      logins: [{ id: "pk-only", name: "无密站", username: "pk@example.com", uris: ["https://forum.example.net/"], hasPassword: false, hasPasskey: true, rpIds: ["forum.example.net"] }],
    }]);
    const pkOffDecision = await decideLogin(passkeyOffRuntime, "hob", "forum.example.net", undefined, passwordPage());
    expect(pkOffDecision).toMatchObject({kind:"message",text:expect.stringContaining("没有可用的密码")});

    // 4. 只有两步验证密钥（hasPassword: false, hasTotp: true）→ 绝不当成密码登录，也不误导重建条目
    const totpOnlyRuntime = makeMockRuntime(hob, [{
      id: "bitwarden",
      name: "Bitwarden",
      fillsTotp: true,
      logins: [{ id: "totp-only", name: "仅验证码", username: "otp@example.com", uris: ["https://forum.example.net/"], hasPassword: false, hasTotp: true }],
    }]);
    const totpOnlyDecision = await decideLogin(totpOnlyRuntime, "hob", "forum.example.net", undefined, passwordPage());
    expect(totpOnlyDecision).toMatchObject({kind:"message",text:expect.stringContaining("没有可用的密码")});

    // 5. 同站混合候选（一个有密码、一个仅通行密钥）→ 密码页审批卡只含密码候选
    const mixedRuntime = makeMockRuntime(hob, [{
      id: "vault",
      name: "密码库",
      usesPasskeys: true,
      logins: [
        { id: "pk-only", name: "密钥号", username: "pk@example.com", uris: ["https://forum.example.net/"], hasPassword: false, hasPasskey: true },
        { id: "pw-ok", name: "密码号", username: "pw@example.com", uris: ["https://forum.example.net/"], hasPassword: true },
      ],
    }]);
    const mixedDecision = await decideLogin(mixedRuntime, "hob", "forum.example.net", undefined, passwordPage());
    expect(mixedDecision.kind).toBe("approval");
    if (mixedDecision.kind !== "approval") throw new Error("unreachable");
    expect(mixedDecision.approval.candidates.map((c) => c.id)).toEqual(["pw-ok"]);

    // 6. 两步登录第一步（仅有用户名框、无密码框）遇到仅通行密钥条目时，同样不当成密码登录出密码审批卡
    const usernameOnlyPage: PageInfo = {
      url: "https://forum.example.net/login",
      pageUrl: "https://forum.example.net/login",
      host: "forum.example.net",
      port: "",
      frameUrl: "https://forum.example.net/login",
      frameOrdinal: 0,
      inputs: [{ index: 0, type: "email", autocomplete: "username", name: "email", id: "email", value: "", beforePassword: false }],
      usernameIndex: 0,
    };
    const step1Decision = await decideLogin(passkeyOnRuntime, "hob", "forum.example.net", undefined, usernameOnlyPage);
    expect(step1Decision.kind).toBe("message");
    if (step1Decision.kind !== "message") throw new Error("unreachable");
    expect(step1Decision.text).toContain("没有可用的密码");
  });

  it("只开 list 没开 secret 角色的提供者不能被当成可代填候选", async () => {
    const hob = makeHob(); hobs.push(hob);
    const listOnlyRuntime = makeMockRuntime(hob, [{
      id: "readonly",
      name: "只读库",
      hasSecret: false,
      logins: [{ id: "r1", name: "论坛", username: "u@example.com", uris: ["https://forum.example.net/"], hasPassword: true }],
    }]);
    const decision = await decideLogin(listOnlyRuntime, "hob", "forum.example.net", undefined, passwordPage());
    expect(decision).toMatchObject({kind:"message",text:expect.stringContaining("凭据读取工具")});
  });

  it("preparePasskeyAdd 在部分库不可用且无结果时区分失败而非误报空库", async () => {
    const hob = makeHob(); hobs.push(hob);
    const runtime = makeMockRuntime(hob, [
      { id: "vault", name: "密码库", usesPasskeys: true, supportsPasskeys: true, logins: [] },
      { id: "bitwarden", name: "Bitwarden", usesPasskeys: true, supportsPasskeys: true, error: new Error("Vault is locked") },
    ]);
    const { DesktopToolSession } = await import("../src/desktop-tools.ts");
    const fakePage: any = {
      url: () => "https://passkey.example.org/account/passkeys",
      mainFrame: () => fakePage,
      frames: () => [fakePage],
      evaluate: async (fn:Function) => fn.toString().includes("innerText") ? "" : [], context: () => ({ pages: () => [] }),
    };
    const spy = vi.spyOn(DesktopToolSession.prototype, "withCurrentPage").mockImplementation(async (run) => run(fakePage));
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const prep = await preparePasskeyAdd(runtime, "hob", "passkey.example.org", undefined);
      expect(prep.kind).toBe("failed");
      if (prep.kind !== "failed") throw new Error("unreachable");
      expect(prep.text).toContain("已锁定");
    } finally {
      spy.mockRestore();
      disposeSpy.mockRestore();
    }
  });
});

describe("候选排序与来源复用安全边界（不扩大授权、页签、端口或跨屏边界）", () => {
  it("按指定账号、上次成功来源、可用能力与 URI 精确度排序，且上次成功提示绝不绕过审批或跨屏/跨页签/跨助手泄露", async () => {
    const hob = makeHob(); hobs.push(hob);
    const logins = [
      { id: "base-1", name: "通用账号", username: "a@example.com", uris: [{ uri: "https://example.net/", match: URI_MATCH_BASE_DOMAIN }], hasPassword: true },
      { id: "host-1", name: "主机账号", username: "b@example.com", uris: [{ uri: "https://forum.example.net/", match: URI_MATCH_HOST }], hasPassword: true },
      { id: "starts-1", name: "前缀账号", username: "c@example.com", uris: [{ uri: "https://forum.example.net/login", match: URI_MATCH_STARTS_WITH }], hasPassword: true },
      { id: "exact-1", name: "精确账号", username: "d@example.com", uris: [{ uri: "https://forum.example.net/login", match: URI_MATCH_EXACT }], hasPassword: true },
    ];
    const runtime = {
      ...hob.runtime,
      desktopScreens: {
        primaryScreenId: (assistantId: string) => assistantId,
        resolve: (screenId: string) => ({
          id: screenId,
          assistantId: screenId.startsWith("other") ? "other" : "hob",
          loginIsolation: screenId.startsWith("iso") ? "isolated" : "shared",
        }),
      },
      plugins: {
        hasCredentialProvider: () => true,
        credentialProviders: (_assistant: string, role?: string) => [{ pluginId: "vault", providerName: "密码库", service: "vault", tool: role ?? "list", role: role ?? "list" }],
        callCredential: async () => ({ logins }),
        fillsTotp: () => false,
        usesPasskeys: () => false,
        supportsPasskeys: () => false,
      },
    } as any;

    const url = "https://forum.example.net/login";

    // 1. 无偏好时按 URI 精确度排序：exact > starts_with > host > base_domain
    const bySpec = await queryCredentialCandidates(runtime, "hob", "forum.example.net", undefined, url, { screenId: "hob", intent: "password" });
    expect(bySpec.matched.map((c) => c.id)).toEqual(["exact-1", "starts-1", "host-1", "base-1"]);

    // 独立屏不继承主屏的长期授权。
    rememberAutoLogin(runtime, {
      provider: "vault",
      providerName: "密码库",
      id: "base-1",
      name: "通用账号",
      username: "a@example.com",
      uris: [{ uri: "https://example.net/", match: URI_MATCH_BASE_DOMAIN }],
    }, "forum.example.net");

    const isoQuery = await queryCredentialCandidates(runtime, "hob", "forum.example.net", undefined, url, { screenId: "iso-screen", intent: "password" });
    expect(isoQuery.matched[0]!.id).toBe("exact-1");

    // 共享屏上 login-auto.json 让 base-1 在无同屏上次成功时优先于无偏好项（但独立屏绝不读）
    const sharedOther = await queryCredentialCandidates(runtime, "hob", "forum.example.net", undefined, url, { screenId: "shared-2", intent: "password" });
    expect(sharedOther.matched[0]!.id).toBe("base-1");

    // 显式 preferredCandidate 仅影响排序，绝不绕过审批
    const withPreferred = await decideLogin(runtime, "hob", "forum.example.net", undefined, passwordPage(url), {
      screenId: "iso-screen",
      preferredCandidate: { provider: "vault", id: "starts-1" },
    });
    expect(withPreferred.kind).toBe("approval");
    if (withPreferred.kind !== "approval") throw new Error("unreachable");
    expect(withPreferred.approval.candidates[0]!.id).toBe("starts-1");

  });

  it("findMatchingCredential 严格限定在单个目标库内查找，且遇故障不抛出未捕获异常", async () => {
    const hob = makeHob(); hobs.push(hob);
    const runtime = {
      ...hob.runtime,
      plugins: {
        credentialProviders: () => [
          { pluginId: "vault", providerName: "密码库", service: "vault", tool: "list", role: "list" },
          { pluginId: "bitwarden", providerName: "Bitwarden", service: "bw", tool: "list", role: "list" },
        ],
        callCredential: async (p: { pluginId: string }) => {
          if (p.pluginId === "bitwarden") throw new Error("Vault is locked");
          return { logins: [{ id: "v-1", name: "论坛", username: "lin@example.com", uris: ["https://forum.example.net/"] }] };
        },
      },
    } as any;

    // 查 bitwarden 失败时返回 undefined，不串去返回 vault 的条目
    expect(await findMatchingCredential(runtime, "hob", "bitwarden", "https://forum.example.net/login", "forum.example.net", "lin@example.com")).toBeUndefined();
    // 查 vault 正常命中
    expect(await findMatchingCredential(runtime, "hob", "vault", "https://forum.example.net/login", "forum.example.net", "lin@example.com")).toMatchObject({ id: "v-1" });
  });

  it("groupFillCandidates 同名跨库标 multiProvider=true，空用户名条目不误合并", () => {
    const candidates: FillLoginCandidate[] = [
      { provider: "vault", providerName: "密码库", id: "1", name: "站A", username: "lin@example.com", uris: ["https://a.example/"] },
      { provider: "bitwarden", providerName: "Bitwarden", id: "1", name: "站A", username: "LIN@EXAMPLE.COM", uris: ["https://a.example/"] },
      { provider: "vault", providerName: "密码库", id: "2", name: "匿名1", username: "", uris: ["https://a.example/"] },
      { provider: "bitwarden", providerName: "Bitwarden", id: "3", name: "匿名2", username: "", uris: ["https://a.example/"] },
    ];
    const groups = groupFillCandidates(candidates);
    expect(groups).toHaveLength(3);
    expect(groups[0]).toMatchObject({ key: "lin@example.com", multiProvider: true });
    expect(groups[0]!.candidates).toHaveLength(2);
    expect(groups[1]).toMatchObject({ key: "vault:2", multiProvider: false });
    expect(groups[2]).toMatchObject({ key: "bitwarden:3", multiProvider: false });
  });

  it("sanitizeCredentialError 与 classifyCredentialError 清洗私钥块/口令/Bearer 并正确分类", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEG\n-----END PRIVATE KEY-----";
    const cleaned = sanitizeCredentialError(`failed keyValue=${pem} password="abc" Bearer tok_999\n    at internal:1:1`, ["custom-secret"]);
    expect(cleaned).not.toContain("MIGHAgEAMBMG");
    expect(cleaned).not.toContain("abc");
    expect(cleaned).not.toContain("tok_999");
    expect(cleaned).not.toContain("at internal");

    expect(classifyCredentialError(new Error("Vault is locked")).status).toBe("locked");
    expect(classifyCredentialError(new Error("Request timed out after 10000ms")).status).toBe("timeout");
    expect(classifyCredentialError(new Error("You are not logged in")).status).toBe("needs_login");
    expect(classifyCredentialError(new Error("Permission denied")).status).toBe("unauthorized");
    expect(classifyCredentialError(new Error("Unexpected parse failure")).status).toBe("failed");

    // 多次重复清洗保持幂等，不产生 "[已隐藏]]]]" 尾随括号
    const once = sanitizeCredentialError("Upstream error password=TopSecret#99 Bearer tok_live_888");
    const twice = sanitizeCredentialError(once);
    const thrice = sanitizeCredentialError(twice);
    expect(once).toBe("Upstream error password=[已隐藏] Bearer [已隐藏]");
    expect(twice).toBe(once);
    expect(thrice).toBe(once);
  });
});

describe("B+C 组合回归：未配置 / 读取关闭 / 锁定 / 通行密钥无框交接与边界（B6/B7/B8/B15）", () => {
  it("B6：仅剩启用凭据插件处于 pending_config（未配置）时，不绕过诊断退回普通 self 或新录入卡，且保留显式 self 与未授权不披露边界", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    installFakeBitwarden(hob, { id: "temp-bw", displayName: "TempBW", requireConfig: true });
    installFakeBitwarden(hob, { id: "secret-bw", displayName: "SecretCorpVault", assistants: ["other"], logins: [] });
    await host.start();

    // 1. 仅剩 TempBW 启用且处于 pending_config：hasCredentialProvider 为 true（保留完整诊断路径），但 hasPasswordGenerator 仍为 false
    expect(host.hasCredentialProvider("hob")).toBe(true);
    expect(host.hasPasswordGenerator("hob")).toBe(false);

    const { DesktopToolSession } = await import("../src/desktop-tools.ts");
    const pwInfo = passwordPage("http://portal.example.test/login");
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      const prep = await decideLogin(hob.runtime,"hob",pwInfo.url,undefined,pwInfo);
      expect(prep.kind).toBe("failed");
      if (prep.kind !== "failed") throw new Error("unreachable");
      expect(prep.text).toContain("TempBW");
      expect(prep.text).toContain("尚未完成配置");
      expect(prep.text).not.toContain("SecretCorpVault");

      // 2. 显式 self: true 始终尊重
      const explicitSelf = await prepareLogin(hob.runtime, "hob", "http://portal.example.test/login", undefined, {action:"self"});
      expect(explicitSelf.kind).toBe("self");

      // 3. 关闭 TempBW 后，仅剩无权访问的 secret-bw：hasCredentialProvider 必须为 false，且绝不披露 SecretCorpVault
      host.store.patch("temp-bw", { enabled: false });
      await host.reload("temp-bw");
      expect(host.hasCredentialProvider("hob")).toBe(false);
      const afterDisable = host.inspectCredentialProviders("hob");
      expect(afterDisable.ready).toEqual([]);
      expect(afterDisable.unavailable.map((item) => item.provider)).toEqual(["temp-bw"]);
      expect(JSON.stringify(afterDisable)).not.toContain("secret-bw");
      expect(JSON.stringify(afterDisable)).not.toContain("SecretCorpVault");

      // 显式指定无权库 secret-bw 即使当前助手无可用库也拒绝且不泄漏真实 displayName
      const explicitUnauth = await decideLogin(hob.runtime,"hob",pwInfo.url,undefined,pwInfo,{providerId:"secret-bw"});
      expect(explicitUnauth.kind).toBe("failed");
      if (explicitUnauth.kind !== "failed") throw new Error("unreachable");
      expect(explicitUnauth.text).toContain("无权访问");
      expect(explicitUnauth.text).not.toContain("SecretCorpVault");
    } finally {
      disposeSpy.mockRestore();
    }
  });

  it("B7：仅剩启用凭据插件但禁用 credentials_secret 工具时，不退回普通 self 或新录入卡，准确提示读取关闭", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    installFakeBitwarden(hob, {
      id: "temp-bw",
      displayName: "TempBW",
      mode: "ok",
      logins: [{ id: "bw-1", name: "Portal", username: "alice@example.test", uris: ["http://portal.example.test/"], hasPassword: true }],
    });
    await host.start();
    host.store.patch("temp-bw", { tools: { credentials_secret: { enabled: false } } });

    expect(host.hasCredentialProvider("hob")).toBe(true);
    expect(host.hasPasswordGenerator("hob")).toBe(false);

    const { DesktopToolSession } = await import("../src/desktop-tools.ts");
    let currentInfo = passwordPage("http://portal.example.test/login");
    const disposeSpy = vi.spyOn(DesktopToolSession.prototype, "dispose").mockResolvedValue();
    try {
      // 1. 列表命中但 credentials_secret 关闭：给出明确读取工具不可用原因，不退回无说明的普通 self
      const matchedPrep = await decideLogin(hob.runtime,"hob",currentInfo.url,undefined,currentInfo);
      expect(matchedPrep).toMatchObject({kind:"message",text:expect.stringContaining("凭据读取工具")});

      // 2. 列表未命中且所有已查库 credentials_secret 均关闭：返回 failed 指明读取工具已关闭，绝不弹新录入卡或无原因普通 self
      currentInfo = passwordPage("http://other.example.test/login");
      const emptyPrep = await decideLogin(hob.runtime,"hob",currentInfo.url,undefined,currentInfo);
      expect(emptyPrep.kind).toBe("failed");
      if (emptyPrep.kind !== "failed") throw new Error("unreachable");
      expect(emptyPrep.text).toContain("TempBW");
      expect(emptyPrep.text).toContain("凭据读取工具已关闭");

      // 3. 无框隐藏入口页即使读取关闭或无密码库仍能返回 message 交回助手主动检查可用入口
      const hiddenPage: PageInfo = {
        url: "http://other.example.test/home",
        pageUrl: "http://other.example.test/home",
        host: "other.example.test",
        port: "",
        frameUrl: "http://other.example.test/home",
        frameOrdinal: 0,
        inputs: [],
        pageKind: "no_form",
        signals: { hasLoginTrigger: true },
      };
      const hiddenDecision = await decideLogin(hob.runtime, "hob", "http://other.example.test/home", undefined, hiddenPage);
      expect(hiddenDecision.kind).toBe("message");
      if (hiddenDecision.kind !== "message") throw new Error("unreachable");
      expect(hiddenDecision.text).toContain("check_action");

      // 4. 即使完全没有启用密码库，decideLogin 在无框入口页仍允许助手主动检查可用入口
      host.store.patch("temp-bw", { enabled: false });
      await host.reload("temp-bw");
      const noVaultDecision = await decideLogin(hob.runtime, "hob", "http://other.example.test/home", undefined, hiddenPage);
      expect(noVaultDecision.kind).toBe("message");
      if (noVaultDecision.kind !== "message") throw new Error("unreachable");
      expect(noVaultDecision.text).toContain("check_action");
    } finally {
      disposeSpy.mockRestore();
    }
  });

  it("B8：开启 fillTotp / usePasskeys 但禁用 credentials_secret 时，准确报告读取工具已关闭而非误报开关未开", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    installFakeBitwarden(hob, {
      id: "temp-bw",
      displayName: "TempBW",
      mode: "ok",
      passkeys: true,
      logins: [{
        id: "bw-totp-pk",
        name: "Phish BW",
        username: "t@example.test",
        uris: ["http://phish.example.test"],
        hasPassword: true,
        hasTotp: true,
        hasPasskey: true,
        rpIds: ["phish.example.test"],
      }],
    });
    await host.start();
    host.store.patch("temp-bw", {
      fillTotp: true,
      usePasskeys: true,
      tools: { credentials_secret: { enabled: false } },
    });

    // 1. TOTP 页（fillTotp 已开、credentials_secret 关闭）：必须提示读取工具已关闭，绝不能误报「没开代填两步验证码」
    const totpDecision = await decideLogin(hob.runtime, "hob", "http://phish.example.test/totp", undefined, otpPage("http://phish.example.test/totp"),{action:"totp"});
    expect(totpDecision).toMatchObject({kind:"message",text:expect.stringContaining("凭据读取工具已关闭")});

    // 2. 通行密钥页（usePasskeys 已开、credentials_secret 关闭）：同样提示读取工具已关闭，绝不能误报「没开使用通行密钥」
    const pkPage: PageInfo = {
      ...emptyPage("http://phish.example.test/passkey"),
      pageKind: "passkey",
      signals: { hasPasskeyTrigger: true },
    };
    const pkDecision = await decideLogin(hob.runtime, "hob", "http://phish.example.test/passkey", undefined, pkPage,{action:"passkey"});
    expect(pkDecision).toMatchObject({kind:"message",text:expect.stringContaining("凭据读取工具已关闭")});

    // 3. fillTotp 关闭且 credentials_secret 关闭：同时说明读取工具已关闭与开关未开
    host.store.patch("temp-bw", { fillTotp: false });
    const bothOffDecision = await decideLogin(hob.runtime, "hob", "http://phish.example.test/totp", undefined, otpPage("http://phish.example.test/totp"),{action:"totp"});
    expect(bothOffDecision).toMatchObject({kind:"message",text:expect.stringContaining("凭据读取工具已关闭")});
  });

  it("B15：无框通行密钥页在 Vault 空且 TempBW 锁定时返回脱敏交接并明确告知通行密钥入口与 TempBW 已锁定，不自动转 self", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    installFakeBitwarden(hob, { id: "temp-bw", displayName: "TempBW", mode: "locked" });
    await host.start();

    const passkeyOnlyPage: PageInfo = {
      url: "http://phish.example.test/passkey-only",
      pageUrl: "http://phish.example.test/passkey-only",
      host: "phish.example.test",
      port: "",
      frameUrl: "http://phish.example.test/passkey-only",
      frameOrdinal: 0,
      inputs: [],
      pageKind: "passkey",
      signals: { hasPasskeyTrigger: true },
    };
    const decision = await decideLogin(hob.runtime, "hob", "http://phish.example.test/passkey-only", undefined, passkeyOnlyPage,{action:"passkey"});
    if (decision.kind !== "failed") throw Error("locked");
    expect(decision.text).toContain("TempBW");
    expect(decision.text).toContain("已锁定");

    // 对照：TempBW 恢复正常且确实无记录时，交接卡说明未保存。
    installFakeBitwarden(hob, { id: "temp-bw", displayName: "TempBW", mode: "ok", logins: [] });
    await host.reload("temp-bw");
    const healthyDecision = await decideLogin(hob.runtime, "hob", "http://phish.example.test/passkey-only", undefined, passkeyOnlyPage,{action:"passkey"});
    expect(healthyDecision.kind).toBe("self");
    if (healthyDecision.kind !== "self") throw new Error("unreachable");
    expect(healthyDecision.detail).toContain("没有保存");
    expect(healthyDecision.detail).not.toContain("已锁定");
  });

  it("selectEntryProviders 按 显式指定 > general.passwordsSaveTo > 自带 vault 排序，并在设定插件不可用时回退 vault", async () => {
    const hob = makeHob(); hobs.push(hob);
    const host = hob.runtime.plugins;
    host.store.install("vault");
    installFakeBitwarden(hob, { id: "bitwarden", displayName: "Bitwarden", mode: "ok", logins: [] });
    await host.start();

    // 默认未设置 passwordsSaveTo：vault 排第一
    expect(selectEntryProviders(hob.runtime, "hob").map((p) => p.provider)).toEqual(["vault", "bitwarden"]);

    // 设置 general.passwordsSaveTo = "bitwarden"：未显式指定时 bitwarden 排第一
    const rev1 = hob.runtime.settings.get().revision;
    hob.runtime.settings.patch(rev1, { general: { passwordsSaveTo: "bitwarden" } });
    expect(hob.runtime.settings.settings.general.passwordsSaveTo).toBe("bitwarden");
    expect(selectEntryProviders(hob.runtime, "hob").map((p) => p.provider)).toEqual(["bitwarden", "vault"]);

    // 显式指定优先于 general.passwordsSaveTo
    expect(selectEntryProviders(hob.runtime, "hob", { preferredProvider: "vault" }).map((p) => p.provider)).toEqual(["vault", "bitwarden"]);

    // general.passwordsSaveTo 指向不可用（已关闭）插件时，回退到自带 vault
    host.store.patch("bitwarden", { enabled: false });
    await host.reload("bitwarden");
    expect(selectEntryProviders(hob.runtime, "hob").map((p) => p.provider)).toEqual(["vault"]);

    // 传空字符串清空 passwordsSaveTo
    const rev2 = hob.runtime.settings.get().revision;
    hob.runtime.settings.patch(rev2, { general: { passwordsSaveTo: "" } });
    expect(hob.runtime.settings.settings.general.passwordsSaveTo).toBeUndefined();
  });
});
