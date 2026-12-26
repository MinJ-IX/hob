// 沙箱服务的入口：compose 里单独一个容器，挂着 docker.sock、数据目录和放 socket 的目录。
import { REQUIRED_DESKTOP_VERSION } from "../../../shared/desktop-version.ts";
import { serveDesktopDns } from "./desktop-dns.ts";
import { desktopRuntime } from "./desktop-docker.ts";
import { Desktops } from "./desktops.ts";
import { FAKE_DNS } from "./public-address.ts";
import { docker, dockerHost, dockerRuntime, SandboxService } from "./service.ts";

const number = (name: string, fallback: number, least = Number.MIN_VALUE) => {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!(value >= least)) throw new Error(`${name} 要填${least > 0 ? "大于 0 的" : ""}数`);
  return value;
};
const dataRoot = process.env.HOB_HOME ?? "/data", runDir = process.env.HOB_SANDBOX_RUN ?? "/run/hob-sandbox";
const host = await dockerHost(dataRoot);

const wanted = number("HOB_DESKTOP_MAX", 3, 0), memoryMb = number("HOB_DESKTOP_MEMORY_MB", 2048);
// 云桌面用哪个运行时：不写就和沙箱一样，写 runc 是管理员要它用普通容器
const sandboxRuntime = process.env.HOB_SANDBOX_RUNTIME, desktopOci = process.env.HOB_DESKTOP_RUNTIME?.trim() || sandboxRuntime;
const runtime = desktopRuntime(host, {
  image: process.env.HOB_DESKTOP_IMAGE?.trim() || `ghcr.io/ffattiger/hob-desktop:${REQUIRED_DESKTOP_VERSION}`,
  runDir, limits: { memoryMb, cpus: number("HOB_DESKTOP_CPUS", 2), pids: 4096 },
  urls: [process.env.HOB_PUBLIC_URL, process.env.HOB_APPS_URL].flatMap((url) => url?.trim() || []),
  timezone: process.env.TZ?.trim() || "UTC", ...(process.env.DESKTOP_LANG?.trim() ? { lang: process.env.DESKTOP_LANG.trim() } : {}),
  ...(desktopOci ? { runtime: desktopOci } : {}),
});

// runsc 登记时少了参数只提醒：这些选项也可能是从别处给的
const { Runtimes = {} } = await docker("GET", "/info").catch(() => ({})) as { Runtimes?: Record<string, { path?: string; runtimeArgs?: string[] }> };
const lacks = (name: string | undefined, flag: RegExp) => {
  const found = name ? Runtimes[name] : undefined;
  return Boolean(found?.path?.endsWith("runsc") && !found.runtimeArgs?.some((arg) => flag.test(arg)));
};
if (wanted && lacks(desktopOci, /^--?allow-suid(=true)?$/)) console.warn(`运行时 ${desktopOci} 登记时没带 --allow-suid，云桌面里的 sudo 会用不了`);
if (lacks(sandboxRuntime, /^--?host-uds=(open|all)$/)) console.warn(`运行时 ${sandboxRuntime} 登记时没带 --host-uds=open，容器里的命令会连不上 Hob`);

// gVisor 这类运行时上，网络规则要试过有效才给云桌面。要几秒，沙箱不等它，只有开云桌面的等
const checking = wanted && runtime.strong ? runtime.check().then(() => undefined, (error: unknown) => {
  const said = error instanceof Error ? error.message : String(error);
  const why = /unknown or invalid runtime/i.test(said) ? `Docker 里没有登记运行时 ${desktopOci}`
    : /not supported/i.test(said) ? "宿主机的内核装不上网卡出口的规则，要 5.16 以上" : `运行时 ${desktopOci} 的网络规则检查没有通过`;
  const problem = `${why}（${said}）`;
  console.error(`云桌面没有开启：${problem}`);
  return problem;
}) : undefined;
if (wanted && (runtime.strong || FAKE_DNS)) await serveDesktopDns(53);
// 不提供的时候也留着：删号还要靠它清掉以前的桌面数据
const desktops = new Desktops({ max: wanted, memoryMb, runtime, ...(checking ? { checking } : {}) });

const service = new SandboxService({
  runDir,
  dataRoot,
  limits: { memoryMb: number("HOB_SANDBOX_MEMORY_MB", 1024), cpus: number("HOB_SANDBOX_CPUS", 2), pids: number("HOB_SANDBOX_PIDS", 512) },
  max: number("HOB_SANDBOX_MAX", 20),
  runtime: dockerRuntime(host),
  desktops,
  ...(process.env.HOB_DISK_KEEP_GB ? { diskFloor: number("HOB_DISK_KEEP_GB", 0) * 1024 ** 3 } : {}),
});
await service.listen();
console.log(`沙箱服务在 ${service.socketPath}`);
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void service.close().finally(() => process.exit(0)));
