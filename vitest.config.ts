import { configDefaults, defineConfig } from "vitest/config";

// 使用 vi.mock / vi.stubEnv / vi.stubGlobal / vi.resetModules / vi.useFakeTimers、
// 改写 process.env 或全局状态的服务端测试留在隔离组，其余服务端测试共享模块图。
const ISOLATED_SERVER_TESTS = [
  "server/test/apps-config.test.ts",
  "server/test/apps.test.ts",
  "server/test/assistant-skills.test.ts",
  "server/test/assistant-topic-routing.test.ts",
  "server/test/avatar-gen-data.test.ts",
  "server/test/boot.test.ts",
  "server/test/cards-plugin.test.ts",
  "server/test/claude-bridge.test.ts",
  "server/test/default-plugins.test.ts",
  "server/test/desktop-agent-glow.test.ts",
  "server/test/desktop.test.ts",
  "server/test/events-ws.test.ts",
  "server/test/feed-diversity.test.ts",
  "server/test/feed-image-proxy.test.ts",
  "server/test/feed-watch-service.test.ts",
  "server/test/feed.test.ts",
  "server/test/fill-login-e2e.test.ts",
  "server/test/imports.test.ts",
  "server/test/isolated.test.ts",
  "server/test/kioku-audit-fixes.test.ts",
  "server/test/kioku.test.ts",
  "server/test/knowledge-auto.test.ts",
  "server/test/knowledge-search.test.ts",
  "server/test/linux-runtime-reliability.test.ts",
  "server/test/login-compat-fixes-e2e.test.ts",
  "server/test/login-decouple-e2e.test.ts",
  "server/test/login-execution-guard-e2e.test.ts",
  "server/test/login-flow-e2e.test.ts",
  "server/test/mcp.test.ts",
  "server/test/memory.test.ts",
  "server/test/new-password.test.ts",
  "server/test/now.test.ts",
  "server/test/place-snapshot.test.ts",
  "server/test/plugin-cache-stability.test.ts",
  "server/test/plugin-env-reference.test.ts",
  "server/test/plugin-literal-secret.test.ts",
  "server/test/plugin-sources.test.ts",
  "server/test/plugin-updates.test.ts",
  "server/test/proactive.test.ts",
  "server/test/prompt.test.ts",
  "server/test/providers.test.ts",
  "server/test/restart-resume.test.ts",
  "server/test/routine-once.test.ts",
  "server/test/routines.test.ts",
  "server/test/skill-scope.test.ts",
  "server/test/skills.test.ts",
  "server/test/supervise-time.test.ts",
  "server/test/thinking.test.ts",
  "server/test/tool-timeout.test.ts",
  "server/test/update-check.test.ts",
  "server/test/user-tools.test.ts",
];

// 测试在仓库根跑（vite.config.ts 的 root 是 web，这里不跟着走）
export default defineConfig({
  test: {
    root: ".",
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: 2,
    projects: [
      {
        extends: true,
        test: {
          name: "server-shared",
          isolate: false,
          setupFiles: ["server/test/setup-shared.ts"],
          include: ["server/test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...ISOLATED_SERVER_TESTS],
        },
      },
      {
        extends: true,
        test: {
          name: "isolated",
          isolate: true,
          include: [
            ...ISOLATED_SERVER_TESTS,
            "web/test/**/*.test.ts",
            "web/src/**/*.test.ts",
            "web/src/**/*.test.tsx",
          ],
          // 截图对比一条一条开浏览器，太慢；单独跑 npm run test:visual（见 vitest.visual.config.ts）
          exclude: [...configDefaults.exclude, "web/test/visual/**"],
        },
      },
    ],
  },
});
