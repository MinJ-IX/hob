import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { desktopActionParams, desktopScreenshotParams } from "../src/desktop-windows.ts";
import { strictTools } from "../src/pi.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { writeSecret } from "../src/secrets.ts";
import { stripEmptyOptionalArgs, stripEmptyToolArgs } from "../src/tool-args.ts";
import { call, makeHob, text } from "./helpers.ts";
import { readFileSync, writeFileSync } from "./stored-files.ts";

function toolResults(file: string): { name: string; text: string; isError: boolean }[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const entry = JSON.parse(line) as { type?: string; message?: { role?: string; toolName?: string; isError?: boolean; content?: { type: string; text?: string }[] } };
      if (entry.type !== "message" || entry.message?.role !== "toolResult") return [];
      const blocks = entry.message.content ?? [];
      return [{
        name: entry.message.toolName ?? "",
        text: blocks.filter((block) => block.type === "text").map((block) => block.text ?? "").join(""),
        isError: Boolean(entry.message.isError),
      }];
    });
}

describe("stripEmptyOptionalArgs / stripEmptyToolArgs", () => {
  it("strips empty strings and nulls from optional fields including nested objects and array items, without mutating input", () => {
    const raw = {
      window_id: "",
      region: null,
      max_width: null,
      focus: false,
    };
    const cleaned = stripEmptyOptionalArgs(raw, desktopScreenshotParams);
    expect(cleaned).toEqual({ focus: false });
    expect(raw).toEqual({ window_id: "", region: null, max_width: null, focus: false });

    const actionRaw = {
      window_id: "",
      coord_space: "",
      coord_scale: null,
      actions: [
        { type: "click", x: 10, y: 20, button: "", text: "", keys: "", from: null, to: null, count: null },
        { type: "type", text: " ", keys: "" },
      ],
    };
    const actionCleaned = stripEmptyOptionalArgs(actionRaw, desktopActionParams);
    expect(actionCleaned).toEqual({
      actions: [
        { type: "click", x: 10, y: 20 },
        { type: "type", text: " " },
      ],
    });
  });

  it("keeps empty arrays, intentionally empty objects, required fields, unknown fields, and explicitly nullable fields", () => {
    const schema = Type.Object({
      reqStr: Type.String(),
      optStr: Type.Optional(Type.String()),
      optArr: Type.Optional(Type.Array(Type.String())),
      optObj: Type.Optional(Type.Object({ a: Type.Optional(Type.String()) })),
      nullable: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      record: Type.Optional(Type.Record(Type.String(), Type.String())),
    });

    const cleaned = stripEmptyOptionalArgs({
      reqStr: "",
      optStr: "",
      optArr: [],
      optObj: {},
      nullable: null,
      record: { EMPTY_VAR: "" },
      unknownKey: "",
    }, schema);

    expect(cleaned).toEqual({
      reqStr: "",
      optArr: [],
      optObj: {},
      nullable: null,
      record: { EMPTY_VAR: "" },
      unknownKey: "",
    });

    // Optional nested object whose keys were all empty optional values is dropped as a whole
    const droppedNested = stripEmptyOptionalArgs({ reqStr: "ok", optObj: { a: "" } }, schema);
    expect(droppedNested).toEqual({ reqStr: "ok" });
  });

  it("treats optional values equal to the schema default as not given, keeps required and non-default values", () => {
    const schema = Type.Object({
      reqBool: Type.Boolean(),
      optOff: Type.Optional(Type.Boolean({ default: false })),
      optOn: Type.Optional(Type.Boolean({ default: true })),
      optEnum: Type.Optional(Type.Union([Type.Literal("a"), Type.Literal("b")], { default: "a" })),
      optObj: Type.Optional(Type.Object({ inner: Type.Optional(Type.String({ default: "d" })) })),
    });

    // 填了默认值的可选字段当没填；嵌套对象里全是默认值时整个对象也没填；必填字段保留
    const cleaned = stripEmptyOptionalArgs({
      reqBool: false,
      optOff: false,
      optOn: true,
      optEnum: "a",
      optObj: { inner: "d" },
    }, schema);
    expect(cleaned).toEqual({ reqBool: false });

    // 不等于默认值的照常保留
    const kept = stripEmptyOptionalArgs({ reqBool: true, optOff: true, optOn: false, optEnum: "b", optObj: { inner: "x" } }, schema);
    expect(kept).toEqual({ reqBool: true, optOff: true, optOn: false, optEnum: "b", optObj: { inner: "x" } });
  });

  it("preserves strictTools rejection of unknown fields and composes existing prepareArguments", () => {
    const hob = makeHob();
    try {
      const [routineTool] = stripEmptyToolArgs(
        strictTools(buildRouterTools(hob.runtime, "hob").filter((item) => item.name === "create_routine")),
      );
      const base = { name: "日报检查", instruction: "整理日报", schedules: ["0 9 * * *"] };
      // Unknown empty field is not stripped and still rejected
      const prepared = routineTool.prepareArguments!({ ...base, bogus: "" });
      expect(() => validateToolArguments(routineTool as never, {
        type: "toolCall", id: "t1", name: routineTool.name, arguments: prepared as never,
      })).toThrow(/bogus: unknown field/);

      // update_routine check: null is explicitly allowed by schema and preserved
      const [updateRoutineTool] = stripEmptyToolArgs(
        strictTools(buildRouterTools(hob.runtime, "hob").filter((item) => item.name === "update_routine")),
      );
      const updatePrepared = updateRoutineTool.prepareArguments!({ id: "r-1", name: "", check: null });
      expect(updatePrepared).toEqual({ id: "r-1", check: null });
    } finally {
      hob.close();
    }
  });

  it("composes with a tool's own prepareArguments and does not double-wrap", () => {
    let customPrepareCalls = 0;
    const tool = {
      name: "demo",
      label: "demo",
      description: "",
      parameters: Type.Object({ required: Type.String(), optional: Type.Optional(Type.String()) }),
      prepareArguments: (args: any) => {
        customPrepareCalls++;
        return { ...args, required: String(args.required ?? "") };
      },
      execute: async () => ({ content: [], details: undefined }),
    };
    const [once] = stripEmptyToolArgs([tool as never]);
    const [twice] = stripEmptyToolArgs([once]);
    expect(twice).toBe(once);
    expect(twice.prepareArguments!({ required: "hi", optional: "" })).toEqual({ required: "hi" });
    expect(customPrepareCalls).toBe(1);
  });

  it("end-to-end in PiHost session: empty optional args on custom and built-in tools match omitting them, while required empty args still fail", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const sampleFile = join(hob.home, "assistants", "hob", "sample.txt");
      writeFileSync(sampleFile, "hello from hob\n");
      hob.runtime.settings.setDesktop(hob.runtime.settings.get().revision, { url: "http://127.0.0.1:19999", enabled: true });
      writeSecret(hob.home, "desktop:token", "tok");

      hob.faux.setResponses([
        // 1) Built-in `read` with null/empty optional fields -> works like omitting offset/limit
        call("read", { path: sampleFile, offset: null, limit: "" }),
        // 2) Control: required `path: ""` on `read` still fails
        call("read", { path: "" }),
        // 3) Control: required `note: ""` on `start_job` still fails as before
        call("start_job", { title: "空任务", note: "" }),
        // 4) Custom `start_job` with empty optional model/cwd/expect_minutes/desktop fields + empty files[] -> succeeds like omitting them
        call("start_job", {
          title: "查报告",
          note: "整理一下今日报告",
          model: "",
          cwd: "",
          expect_minutes: null,
          files: [],
          desktop: { mode: "", screen_id: "", proxy_preset: null, proxy: "", timezone: "", lang: "" },
        }),
        text("已完成测试。"),
      ]);

      await hob.runtime.router.send("hob", { text: "测试空参数" });
      await hob.runtime.router.waitIdle("hob");

      const results = toolResults(join(hob.home, "assistants", "hob", "router.jsonl"));
      const reads = results.filter((r) => r.name === "read");
      expect(reads).toHaveLength(2);
      expect(reads[0]!.isError).toBe(false);
      expect(reads[0]!.text).toContain("hello from hob");
      expect(reads[1]!.isError).toBe(true);

      const starts = results.filter((r) => r.name === "start_job");
      expect(starts).toHaveLength(2);
      expect(starts[0]!.isError).toBe(true);
      expect(starts[0]!.text).toBe("调用失败：note 不能为空：写清交接说明后再调用一次。");
      expect(starts[1]!.isError).toBe(false);
      await hob.runtime.jobs.waitIdle();
    } finally {
      hob.close();
    }
  });

  it("end-to-end in PiHost session: the same failing call is blocked after 3 identical failures in one round, and a new round starts from zero", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.faux.setResponses([
        call("read", { path: "" }),
        call("read", { path: "" }),
        call("read", { path: "" }),
        call("read", { path: "" }),
        text("停下来问用户"),
      ]);
      await hob.runtime.router.send("hob", { text: "重复失败" });
      await hob.runtime.router.waitIdle("hob");

      const reads = toolResults(join(hob.home, "assistants", "hob", "router.jsonl")).filter((r) => r.name === "read");
      expect(reads).toHaveLength(4);
      expect(reads[0]!.text).not.toContain("本轮已经失败");
      expect(reads[3]!.isError).toBe(true);
      expect(reads[3]!.text).toContain("本轮已经失败 3 次");

      // 新的一轮：同样的调用从零计起，照常执行（仍然报错，但不再是拦截信息）
      hob.faux.setResponses([call("read", { path: "" }), text("好")]);
      await hob.runtime.router.send("hob", { text: "再试一次" });
      await hob.runtime.router.waitIdle("hob");

      const reads2 = toolResults(join(hob.home, "assistants", "hob", "router.jsonl")).filter((r) => r.name === "read");
      expect(reads2).toHaveLength(5);
      expect(reads2[4]!.text).not.toContain("本轮已经失败");
    } finally {
      hob.close();
    }
  });
});
