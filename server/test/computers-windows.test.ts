// 连接程序在 Windows 上的换算。真的起命令、停命令在 Windows 上试，这里只核不用系统就能算的
import { expect, it } from "vitest";
import { windowsEnv, windowsPath, windowsSpawn, type WindowsShell } from "../src/computers/windows.ts";

const bash: WindowsShell = { kind: "bash", file: "C:\\Git\\bin\\bash.exe", args: ["-c", "run"], env: "PI_BASH_COMMAND" };
const powershell: WindowsShell = { kind: "powershell", file: "powershell.exe", args: ["-NoProfile", "-Command"] };
const spec = (file: string, ...args: string[]) => ({ file, args, cwd: "/C:/site", env: {} });

it("路径：几种带盘符的写法都认，没有盘符的说清楚", () => {
  for (const path of ["/C:/Users/me/my site", "C:/Users/me/my site", "C:\\Users\\me\\my site", "/c/Users/me/my site", "/c:/Users/x/../me/my site"]) expect(windowsPath(path)).toBe("C:\\Users\\me\\my site");
  for (const path of ["/C:", "C:", "/c", "C:/", "/c/"]) expect(windowsPath(path)).toBe("C:\\");
  for (const path of ["/", "/Users/me", "site", "~/site", "C:site", "\\\\nas\\share"]) expect(() => windowsPath(path)).toThrow("要带盘符");
});

it("命令：Git Bash 从环境变量里拿，PowerShell 带上编码和退出码；tar 有 Git 用 Git 的", () => {
  const one = windowsSpawn(spec("bash", "-c", "echo \"$HOME\""), bash), two = windowsSpawn(spec("bash", "-c", "echo 1"), bash);
  expect(one).toMatchObject({ file: bash.file, args: ["-c", "run"], env: { PI_BASH_COMMAND: "echo \"$HOME\"" } });
  expect(one.env!.HOB_RUN).not.toBe(two.env!.HOB_RUN);
  const ps = windowsSpawn(spec("bash", "-c", "npm test"), powershell);
  expect(ps.args.at(-1)).toMatch(/UTF8.*\nnpm test\n;\nif \(\$\?\) \{ exit 0 \}/s);
  expect(windowsSpawn(spec("tar", "-cf", "-", "./图 1"), bash)).toMatchObject({ file: bash.file, args: ["-c", 'exec tar "$@"', "tar", "-cf", "-", "./图 1"] });
  expect(windowsSpawn(spec("tar", "-xf", "-"), powershell)).toMatchObject({ file: expect.stringMatching(/System32.tar\.exe$/), args: ["--options", "hdrcharset=UTF-8", "-xf", "-"] });
  expect(() => windowsSpawn(spec("bash", "-c", "x".repeat(40_000)), bash)).toThrow("命令太长");
});

it("环境变量：不分大小写，以这台电脑自己的为准", () => {
  expect(windowsEnv({ PATH: "/usr/bin", TOKEN: "a" }, { Path: "C:\\Windows" })).toEqual({ Path: "C:\\Windows", TOKEN: "a" });
});
