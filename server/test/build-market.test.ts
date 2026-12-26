import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readZip } from "../src/zip.ts";

const script = fileURLToPath(new URL("../../scripts/build-market.mjs", import.meta.url));
const dirs: string[] = [];

function tempDir(prefix = "hob-build-market-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeFixtureRepo(): string {
  const repo = tempDir("hob-market-repo-");
  mkdirSync(join(repo, "alpha/skills/guide"), { recursive: true });
  writeFileSync(
    join(repo, "alpha/plugin.json"),
    JSON.stringify({
      name: "alpha",
      version: "1.2.0",
      extensions: { "com.hob.plugins": { icon: "icon.svg" } },
    }),
  );
  writeFileSync(join(repo, "alpha/mcp.json"), JSON.stringify({ mcpServers: { alpha: { command: "node", args: ["server.mjs"] } } }));
  writeFileSync(join(repo, "alpha/server.mjs"), "console.log('alpha');\n");
  writeFileSync(join(repo, "alpha/icon.svg"), "<svg><circle r='5'/></svg>");
  writeFileSync(join(repo, "alpha/skills/guide/SKILL.md"), "# Guide\n");

  mkdirSync(join(repo, "apps/notes"), { recursive: true });
  writeFileSync(
    join(repo, "apps/notes/app.json"),
    JSON.stringify({
      id: "notes",
      version: "0.3.0",
      name: "Notes",
      description: "Test app",
      icon: "icon.svg",
      web: true,
      autostart: false,
      license: "MIT",
    }),
  );
  writeFileSync(join(repo, "apps/notes/icon.svg"), "<svg><rect width='10' height='10'/></svg>");
  writeFileSync(join(repo, "apps/notes/index.html"), "<h1>Notes</h1>");

  writeFileSync(
    join(repo, "index.json"),
    JSON.stringify({
      name: "测试市场",
      plugins: [{ id: "alpha", path: "alpha", files: ["plugin.json", "mcp.json", "server.mjs", "icon.svg", "skills/guide/SKILL.md"] }],
      apps: [{ id: "notes", path: "apps/notes" }],
    }),
  );
  return repo;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("scripts/build-market.mjs", () => {
  it("generates deterministic packages, hashed icons, format 1 index, and valid Ed25519 signature", () => {
    const repo = makeFixtureRepo();
    const out1 = tempDir("hob-market-out1-");
    const out2 = tempDir("hob-market-out2-");
    const keyDir = tempDir("hob-market-key-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const keyPath = join(keyDir, "market.pem");
    writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));

    execFileSync(process.execPath, [script, repo, out1, "--key", keyPath], { encoding: "utf8" });
    execFileSync(process.execPath, [script, repo, out2, "--key", keyPath], { encoding: "utf8" });

    const rawIndex1 = readFileSync(join(out1, "index.json"));
    const rawIndex2 = readFileSync(join(out2, "index.json"));
    expect(rawIndex1.equals(rawIndex2)).toBe(true);
    expect(readFileSync(join(out1, "index.json.sig"), "utf8")).toBe(readFileSync(join(out2, "index.json.sig"), "utf8"));

    const index = JSON.parse(rawIndex1.toString("utf8"));
    expect(index.format).toBe(1);
    expect(index.name).toBe("测试市场");
    expect(index.plugins).toHaveLength(1);
    expect(index.apps).toHaveLength(1);

    const alpha = index.plugins[0];
    expect(alpha.id).toBe("alpha");
    expect(alpha.package).toBe(`packages/alpha/1.2.0-${alpha.sha256.slice(0, 12)}.zip`);
    expect(alpha.icon).toMatch(/^icons\/[0-9a-f]{64}\.svg$/);

    const zip1 = readFileSync(join(out1, alpha.package));
    const zip2 = readFileSync(join(out2, alpha.package));
    expect(zip1.equals(zip2)).toBe(true);
    expect(zip1.length).toBe(alpha.size);
    expect(createHash("sha256").update(zip1).digest("hex")).toBe(alpha.sha256);

    const entries = readZip(zip1, { maxFileBytes: 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 });
    expect(entries.map((e) => e.name)).toEqual([
      "icon.svg",
      "mcp.json",
      "plugin.json",
      "server.mjs",
      "skills/guide/SKILL.md",
    ]);

    const sig = Buffer.from(readFileSync(join(out1, "index.json.sig"), "utf8").trim(), "base64");
    expect(verify(null, rawIndex1, publicKey, sig)).toBe(true);

    // Updating only the app leaves the plugin package hash and filename unchanged
    writeFileSync(join(repo, "apps/notes/index.html"), "<h1>Updated Notes</h1>");
    const out3 = tempDir("hob-market-out3-");
    execFileSync(process.execPath, [script, repo, out3], { encoding: "utf8" });
    const index3 = JSON.parse(readFileSync(join(out3, "index.json"), "utf8"));
    expect(index3.plugins[0].package).toBe(alpha.package);
    expect(index3.plugins[0].sha256).toBe(alpha.sha256);
    expect(index3.apps[0].sha256).not.toBe(index.apps[0].sha256);
    expect(existsSync(join(out3, "index.json.sig"))).toBe(false);
  });

  it("supports the existing hob-plugins fixture repo and rejects symlinks or path traversal", () => {
    const fixtureSrc = fileURLToPath(new URL("./fixtures/hob-plugins/", import.meta.url));
    const repo = tempDir("hob-market-fixture-");
    cpSync(fixtureSrc, repo, { recursive: true });
    const out = tempDir("hob-market-fixture-out-");
    execFileSync(process.execPath, [script, repo, out], { encoding: "utf8" });
    const index = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
    expect(index.plugins.map((p: { id: string }) => p.id)).toEqual(["github", "gmail", "email"]);

    const badRepo = makeFixtureRepo();
    symlinkSync("/etc/passwd", join(badRepo, "alpha/bad-link"));
    writeFileSync(
      join(badRepo, "index.json"),
      JSON.stringify({
        plugins: [{ id: "alpha", path: "alpha", files: ["plugin.json", "mcp.json", "bad-link"] }],
      }),
    );
    expect(() => execFileSync(process.execPath, [script, badRepo, tempDir()], { encoding: "utf8", stdio: "pipe" })).toThrow();
  });
});
