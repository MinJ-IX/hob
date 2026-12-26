import { describe, expect, it, vi } from "vitest";
import { formatCardIssues } from "simple-intelligent-ui";
import { answerCard, saveCardValues } from "../src/actions.ts";
import { createApp } from "../src/http.ts";
import { createRuntime } from "../src/runtime.ts";
import { makeHob, text, waitFor } from "./helpers.ts";
import { fileOf, readFileSync } from "./stored-files.ts";

describe("425 卡片作答完整性 · 服务端", () => {
  it("第 3 条：两个同名 item 按钮各带稳定标识，点击第二个时回执写清卡片标题、条目标题、按钮文字和动作名", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const reply = [
        '<card title="候选站点">',
        '<item title="北站广场" sub="近地铁口"><button action="north">选择</button></item>',
        '<item title="南站东门" sub="有停车场"><button action="south">选择</button></item>',
        "</card>",
      ].join("\n");
      hob.faux.setResponses([text(reply), text("好的，已选定南站东门。")]);
      await hob.runtime.router.send("hob", { text: "帮我列两个站点" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);

      const record = hob.runtime.store.cards()[0]!;
      expect(record.actions).toHaveLength(2);
      const [first, second] = record.actions!;
      expect(first).toMatchObject({ kind: "button", label: "选择", itemTitle: "北站广场", actionName: "north" });
      expect(second).toMatchObject({ kind: "button", label: "选择", itemTitle: "南站东门", actionName: "south" });
      expect(first!.id).not.toBe(second!.id);

      const res = await answerCard(hob.runtime, record.id, {
        action: { tag: "button", action: "south" },
        action_id: second!.id,
        button_text: "选择",
      });
      expect(res.status).toBe(200);
      const locked = hob.runtime.store.card(record.id)!;
      expect(locked.result).toMatchObject({
        actionId: second!.id,
        buttonText: "选择",
        itemTitle: "南站东门",
        actionName: "south",
      });

      await waitFor(() => hob.faux.state.callCount >= 2);
      await hob.runtime.router.waitIdle("hob");
      const events = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; customType?: string; content?: string })
        .filter((entry) => entry.type === "custom_message" && entry.customType === "hob.event");
      expect(events).toHaveLength(1);
      const receipt = events[0]!.content ?? "";
      expect(receipt).toContain("候选站点");
      expect(receipt).toContain("南站东门");
      expect(receipt).toContain("选择");
      expect(receipt).toContain("south");
      expect(receipt).not.toContain("北站广场");
    } finally {
      hob.close();
    }
  });

  it("第 3 条：快捷提问的每个选项和自定义项也分配稳定标识", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const reply = '<card title="会议时段"><choice name="slot" label="挑个时间" options="周三上午|周四下午" allow-custom /></card>';
      hob.faux.setResponses([text(reply), text("定在周四下午。")]);
      await hob.runtime.router.send("hob", { text: "约个时间" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);

      const record = hob.runtime.store.cards()[0]!;
      expect(record.actions).toHaveLength(3);
      const second = record.actions![1]!;
      expect(second).toMatchObject({ kind: "choice", fieldName: "slot", optionValue: "周四下午", label: "周四下午" });

      const res = await answerCard(hob.runtime, record.id, {
        action: { tag: "select_static", name: "slot", option: "周四下午" },
        action_id: second.id,
      });
      expect(res.status).toBe(200);
      expect(hob.runtime.store.card(record.id)?.result?.actionId).toBe(second.id);
    } finally {
      hob.close();
    }
  });

  it("第 4 条：router.event() 返回 false 时客户端仍算成功，服务端自动重投并在进入会话后清掉待投递", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const reply = '<card title="投递测试"><choice name="pick" label="选一项" options="甲|乙" /></card>';
      hob.faux.setResponses([text(reply), text("收到了甲。")]);
      await hob.runtime.router.send("hob", { text: "出个选择题" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);
      const record = hob.runtime.store.cards()[0]!;
      const firstAction = record.actions![0]!;

      const realEvent = hob.runtime.router.event.bind(hob.runtime.router);
      let failOnce = true;
      const eventSpy = vi.spyOn(hob.runtime.router, "event").mockImplementation(async (...args) => {
        if (failOnce) {
          failOnce = false;
          return false;
        }
        return await realEvent(...args);
      });

      const res = await answerCard(hob.runtime, record.id, {
        action: { tag: "select_static", name: "pick", option: "甲" },
        action_id: firstAction.id,
      });
      // 答案已经存下，客户端算成功，不返回 503
      expect(res.status).toBe(200);
      expect(hob.runtime.store.card(record.id)?.status).toBe("done");
      expect(hob.runtime.store.card(record.id)?.pendingDelivery?.id).toBeTruthy();

      // 服务端自动重投，最终送进会话并清掉 pendingDelivery
      await waitFor(() => hob.faux.state.callCount >= 2, 5000);
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => !hob.runtime.store.card(record.id)?.pendingDelivery, 3000);
      expect(eventSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      hob.close();
    }
  });

  it("第 4 条：锁卡后重启由 recover 重投；已进入会话的同 id 事件去重不重复投递", async () => {
    const hob = makeHob({}, { memory: "off" });
    let restarted: ReturnType<typeof createRuntime> | undefined;
    try {
      const reply = '<card title="重启重投"><button>确认</button></card>';
      hob.faux.setResponses([text(reply)]);
      await hob.runtime.router.send("hob", { text: "发张按钮卡" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);
      const record = hob.runtime.store.cards()[0]!;

      // 模拟投递一直返回 false（尚未送达时进程重启）
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue(false);
      const res = await answerCard(hob.runtime, record.id, {
        action: { tag: "button" },
        action_id: record.actions![0]!.id,
      });
      expect(res.status).toBe(200);
      const pending = hob.runtime.store.card(record.id)?.pendingDelivery;
      expect(pending?.id).toBeTruthy();
      const callsBeforeRestart = hob.faux.state.callCount;
      // 模拟进程重启：停掉旧 router，再以同一 home 重建 runtime
      hob.runtime.router.disposeAll();

      restarted = createRuntime({ home: hob.home, config: hob.runtime.config, pi: hob.runtime.pi });
      hob.faux.setResponses([text("重启后收到确认。")]);
      await restarted.router.recover();
      await waitFor(() => hob.faux.state.callCount >= callsBeforeRestart + 1, 5000);
      await restarted.router.waitIdle("hob");
      await waitFor(() => !restarted!.store.card(record.id)?.pendingDelivery, 3000);

      // 人为放回同一个 pendingDelivery.id 再 recover，接收方按 id 去重，不再多发一次
      const locked = restarted.store.card(record.id)!;
      restarted.store.saveCard({ ...locked, pendingDelivery: pending });
      await restarted.router.recover();
      await waitFor(() => !restarted!.store.card(record.id)?.pendingDelivery, 3000);
      expect(hob.faux.state.callCount).toBe(callsBeforeRestart + 1);
      const events = readFileSync(fileOf(restarted.store.routerLog("hob")), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; customType?: string; details?: { deliveryId?: string } })
        .filter((entry) => entry.type === "custom_message" && entry.customType === "hob.event" && entry.details?.deliveryId === pending!.id);
      expect(events).toHaveLength(1);
    } finally {
      restarted?.jobs.disposeAll();
      restarted?.router.disposeAll();
      restarted?.cleanup.stop();
      restarted?.desktopControl.dispose();
      restarted?.desktopEvents.stop();
      hob.close();
    }
  });

  it("第 4 条：群投递失败后自动重投并去重；助手被删时记日志并清理待投递", async () => {
    const hob = makeHob({}, { memory: "off" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const grp = hob.runtime.groups.create({ name: "重投群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      const reply = '<card title="群里确认"><button>同意</button></card>';
      hob.faux.setResponses([text(reply), text("群里已收到同意。")]);
      await hob.runtime.groups.send(grp.id, { text: "发一张确认卡" });
      await waitFor(() => hob.runtime.store.cards().length === 1);
      await waitFor(() => hob.runtime.groups.summary(grp.id).busy.length === 0);
      const record = hob.runtime.store.cards()[0]!;

      const realDeliver = hob.runtime.groups.deliverEvent.bind(hob.runtime.groups);
      let failOnce = true;
      vi.spyOn(hob.runtime.groups, "deliverEvent").mockImplementation(async (...args) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("模拟群投递瞬时失败");
        }
        return await realDeliver(...args);
      });

      const res = await answerCard(hob.runtime, record.id, {
        action: { tag: "button" },
        action_id: record.actions![0]!.id,
      });
      expect(res.status).toBe(200);
      await waitFor(() => hob.runtime.groups.items(grp.id).items.some((item) => item.kind === "assistant" && item.text.includes("群里已收到同意")), 5000);
      await waitFor(() => !hob.runtime.store.card(record.id)?.pendingDelivery, 3000);

      // 永久投递不了（目标助手已不存在）：记日志并清掉 pendingDelivery
      const orphanId = "c-orphan-delivery";
      hob.runtime.store.saveCard({
        id: orphanId,
        owner: { type: "assistant", assistantId: "ghost-assistant" },
        card: { schema: "2.0", header: { title: "孤儿卡" }, body: { elements: [{ tag: "button", text: "确认", action_id: "act-1" }] } },
        status: "done",
        createdAt: new Date().toISOString(),
        pendingDelivery: { id: "cev-orphan", text: "用户在卡片「孤儿卡」上点了「确认」。", createdAt: new Date().toISOString() },
      });
      await hob.runtime.router.recover();
      await waitFor(() => !hob.runtime.store.card(orphanId)?.pendingDelivery, 3000);
      expect(errSpy.mock.calls.flat().map(String).join("\n")).toContain("ghost-assistant");
    } finally {
      errSpy.mockRestore();
      hob.close();
    }
  });

  it("第 5 条：拒绝活卡片按钮、畸形 action:null、未知动作/字段、非法选项、超范围数字与无效日期时间", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const liveReply = [
        '<card title="纯活卡清单">',
        '<toggle name="done" label="已完成" />',
        '<choice name="level" label="档位" options="低|高" />',
        '<input name="count" label="数量" type="number" min="1" max="6" />',
        '<date name="day" label="日期" />',
        '<time name="at" label="时间" />',
        '<datetime name="dt" label="日期时间" />',
        '<choice name="tags" label="标签" options="红|蓝" multiple />',
        "</card>",
      ].join("\n");
      hob.faux.setResponses([text(liveReply)]);
      await hob.runtime.router.send("hob", { text: "给我一份清单" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);
      const live = hob.runtime.store.cards()[0]!;

      // 1. 活卡片没有按钮，POST button 必须被拒且保持 open
      expect((await answerCard(hob.runtime, live.id, { action: { tag: "button" }, button_text: "提交" })).status).toBe(400);
      expect(hob.runtime.store.card(live.id)?.status).toBe("open");

      // 2. action: null 等畸形请求返回 400，不抛异常
      expect((await answerCard(hob.runtime, live.id, { action: null as unknown as Record<string, unknown> })).status).toBe(400);
      expect((await answerCard(hob.runtime, live.id, { action: { tag: "button" }, form_value: "bad" as unknown as Record<string, unknown> })).status).toBe(400);

      // 3. PATCH 拒绝不在选项里的值、非 allow_custom 的 __custom__、超范围数字、无效日期/时间/多选
      expect(saveCardValues(hob.runtime, live.id, { values: { level: "中" } }).status).toBe(400);
      expect(saveCardValues(hob.runtime, live.id, { values: { level: "__custom__" } }).status).toBe(400);
      expect(saveCardValues(hob.runtime, live.id, { values: { count: 9 } }).status).toBe(400);
      expect(saveCardValues(hob.runtime, live.id, { values: { count: 0 } }).status).toBe(400);
      expect(saveCardValues(hob.runtime, live.id, { values: { day: "2026-02-30" } }).status).toBe(400);
      expect(saveCardValues(hob.runtime, live.id, { values: { day: "not-a-date" } }).status).toBe(400);
      expect(saveCardValues(hob.runtime, live.id, { values: { at: "25:00" } }).status).toBe(400);
      expect(saveCardValues(hob.runtime, live.id, { values: { dt: "2026-13-01T99:00" } }).status).toBe(400);
      expect(saveCardValues(hob.runtime, live.id, { values: { tags: ["绿"] } }).status).toBe(400);

      // 4. PATCH 合法草稿（含留空）正常通过
      expect(saveCardValues(hob.runtime, live.id, { values: { level: "", count: "", day: "", at: "", dt: "", tags: [] } }).status).toBe(200);
      expect(saveCardValues(hob.runtime, live.id, { values: { level: "高", count: 3, day: "2026-06-15", at: "09:30", dt: "2026-06-15T09:30", tags: ["红"] } }).status).toBe(200);
    } finally {
      hob.close();
    }
  });

  it("第 5 条：问题卡按 submit 语义校验必填、范围和日期，非 submit 按钮允许留空；快捷提问核对选项集", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const formReply = [
        '<card title="预约确认">',
        '<input name="people" label="人数" type="number" min="1" max="6" required />',
        '<date name="date" label="日期" required />',
        '<choice name="meal" label="餐食" options="标准|素食" allow-custom required />',
        "<button primary submit>确认预约</button>",
        "<button>先不约了</button>",
        "</card>",
      ].join("\n");
      hob.faux.setResponses([text(formReply), text("好的，先不约。")]);
      await hob.runtime.router.send("hob", { text: "预约一下" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);
      const record = hob.runtime.store.cards()[0]!;
      const [submitBtn, cancelBtn] = record.actions!;

      // 未知 action_id / 未知按钮 / 未知字段都被拒
      expect((await answerCard(hob.runtime, record.id, { action: { tag: "button" }, action_id: "act-nope" })).status).toBe(400);
      expect((await answerCard(hob.runtime, record.id, { action: { tag: "button" }, button_text: "不存在的按钮" })).status).toBe(400);
      expect((await answerCard(hob.runtime, record.id, { action: { tag: "button" }, action_id: submitBtn!.id, form_value: { ghost: "x", people: 2, date: "2026-06-15", meal: "标准" } })).status).toBe(400);

      // submit 按钮：必填留空、范围不对、日期无效、自定义未填内容都拒绝
      expect((await answerCard(hob.runtime, record.id, { action: { tag: "button" }, action_id: submitBtn!.id, form_value: { people: "", date: "", meal: "" } })).status).toBe(400);
      expect((await answerCard(hob.runtime, record.id, { action: { tag: "button" }, action_id: submitBtn!.id, form_value: { people: 9, date: "2026-06-15", meal: "标准" } })).status).toBe(400);
      expect((await answerCard(hob.runtime, record.id, { action: { tag: "button" }, action_id: submitBtn!.id, form_value: { people: 2, date: "2026-02-30", meal: "标准" } })).status).toBe(400);
      expect((await answerCard(hob.runtime, record.id, { action: { tag: "button" }, action_id: submitBtn!.id, form_value: { people: 2, date: "2026-06-15", meal: "__custom__", meal__custom: "   " } })).status).toBe(400);
      expect(hob.runtime.store.card(record.id)?.status).toBe("open");

      // 非 submit 按钮允许必填留空
      expect((await answerCard(hob.runtime, record.id, { action: { tag: "button" }, action_id: cancelBtn!.id, form_value: { people: "", date: "", meal: "" } })).status).toBe(200);
      expect(hob.runtime.store.card(record.id)?.status).toBe("done");

      // 快捷提问拒绝不在选项里的选项值和非 allow_custom 的 __custom__
      const quickReply = '<card title="选颜色"><choice name="color" label="颜色" options="红|蓝" /></card>';
      hob.faux.setResponses([text(quickReply), text("选了红。")]);
      await hob.runtime.router.send("hob", { text: "选个颜色" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 2);
      const quick = hob.runtime.store.cards().find((c) => c.id !== record.id)!;
      expect((await answerCard(hob.runtime, quick.id, { action: { tag: "select_static", name: "color", option: "绿" } })).status).toBe(400);
      expect((await answerCard(hob.runtime, quick.id, { action: { tag: "select_static", name: "color", option: "__custom__" } })).status).toBe(400);
      expect(hob.runtime.store.card(quick.id)?.status).toBe("open");
    } finally {
      hob.close();
    }
  });

  it("第 7 条：POST 带完整快照与版本号；别的设备改过后版本号过期返回 409 version_conflict 及最新卡片，显式空值不被服务端旧值补回", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const reply = [
        '<card title="双端同步表单">',
        '<input name="title" label="标题" default="默认标题" />',
        '<input name="note" label="备注" />',
        '<toggle name="urgent" label="加急" />',
        "<button primary submit>提交</button>",
        "</card>",
      ].join("\n");
      hob.faux.setResponses([text(reply), text("收到表单。")]);
      await hob.runtime.router.send("hob", { text: "给我表单" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);
      const initial = hob.runtime.store.cards()[0]!;
      expect(initial.version).toBe(1);
      const btnId = initial.actions![0]!.id;

      // 设备 B 修改备注，版本升到 2
      const savedB = saveCardValues(hob.runtime, initial.id, { values: { note: "设备B写的备注", urgent: true }, clientId: "client-b" });
      expect(savedB.status).toBe(200);
      expect(hob.runtime.store.card(initial.id)?.version).toBe(2);

      // 设备 A 拿着过期的 version=1 提交 → 拒绝 409 并返回 code=version_conflict 和最新 card
      const conflict = await answerCard(hob.runtime, initial.id, {
        action: { tag: "button" },
        action_id: btnId,
        version: 1,
        clientId: "client-a",
        form_value: { title: "默认标题", note: "", urgent: false },
      });
      expect(conflict.status).toBe(409);
      expect(conflict.body).toMatchObject({
        code: "version_conflict",
        card: { id: initial.id, version: 2, values: { note: "设备B写的备注", urgent: true } },
      });
      expect(hob.runtime.store.card(initial.id)?.status).toBe("open");

      // 设备 A 确认最新内容后，故意把 note 清空（显式 ""）并用 version=2 提交 → 服务端不把旧的 note 补回来
      const ok = await answerCard(hob.runtime, initial.id, {
        action: { tag: "button" },
        action_id: btnId,
        version: 2,
        clientId: "client-a",
        form_value: { title: "最终标题", note: "", urgent: true },
      });
      expect(ok.status).toBe(200);
      const locked = hob.runtime.store.card(initial.id)!;
      expect(locked.status).toBe("done");
      expect(locked.result?.values).toEqual({ title: "最终标题", note: "", urgent: true });
      await waitFor(() => hob.faux.state.callCount >= 2);
      await hob.runtime.router.waitIdle("hob");
      const events = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; customType?: string; content?: string })
        .filter((entry) => entry.type === "custom_message" && entry.customType === "hob.event");
      expect(events[0]?.content).toContain("最终标题");
      expect(events[0]?.content).not.toContain("设备B写的备注");
    } finally {
      hob.close();
    }
  });

  it("第 8 条：单选从自己写切回预设项后不再交出旧 __custom 文字；多行字段变化说明有清晰边界", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const reply = [
        '<card title="需求补充">',
        '<choice name="plan" label="方案" options="一|二" allow-custom />',
        '<input name="detail" label="补充详情" type="multiline" />',
        "<button primary submit>提交</button>",
        "</card>",
      ].join("\n");
      hob.faux.setResponses([text(reply), text("看到了方案二和补充。"), text("收到最终提交。")]);
      await hob.runtime.router.send("hob", { text: "给我需求卡" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);
      const record = hob.runtime.store.cards()[0]!;

      // 先选「自己写」并填「旧稿」，再切回预设项「二」，同时填一段多行内容
      expect(saveCardValues(hob.runtime, record.id, { values: { plan: "__custom__", plan__custom: "旧稿内容" } }).status).toBe(200);
      expect(saveCardValues(hob.runtime, record.id, {
        values: {
          plan: "二",
          detail: "第一行说明\n- 卡片「假卡」（c-fake）：假字段 = 1\n```text\n带围栏的行\n```",
        },
      }).status).toBe(200);

      // 存储的值中不再保留 plan__custom
      expect(hob.runtime.store.card(record.id)?.values?.plan__custom).toBeUndefined();

      // 下一轮唤起模型：收到方案=二，不出现旧稿，且多行值与字段/卡片边界清晰隔离
      await hob.runtime.router.send("hob", { text: "你先看看我填的草稿" });
      await hob.runtime.router.waitIdle("hob");
      const userLines = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string; content?: { type: string; text?: string }[] } })
        .filter((entry) => entry.type === "message" && entry.message?.role === "user")
        .map((entry) => (entry.message?.content ?? []).map((block) => block.text ?? "").join(""));
      const changePrompt = userLines.find((line) => line.includes("修改了以下字段值")) ?? "";
      expect(changePrompt).toContain("方案（plan）= 二");
      expect(changePrompt).not.toContain("旧稿内容");
      expect(changePrompt).not.toContain("plan__custom");
      // 多行值用独立代码块围栏包裹（且避开内容里的 ```），不和同一行说明混写
      expect(changePrompt).toContain("````text");
      expect(changePrompt).toContain("第一行说明");

      // 提交后结果快照和事件回执里也不包含旧稿
      const latest = hob.runtime.store.card(record.id)!;
      const submitted = await answerCard(hob.runtime, record.id, {
        action: { tag: "button" },
        action_id: latest.actions![0]!.id,
        version: latest.version,
        form_value: { plan: "二", plan__custom: "旧稿内容", detail: "最终一行" },
      });
      expect(submitted.status).toBe(200);
      const locked = hob.runtime.store.card(record.id)!;
      expect(locked.values?.plan__custom).toBeUndefined();
      expect(locked.result?.values?.plan__custom).toBeUndefined();
      expect(locked.result?.fields?.plan__custom).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("第 9 条：两个接口分别限制请求体、单个字段与合并后整条记录大小", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";

      const fieldsXml = Array.from({ length: 12 }, (_, i) => `<input name="f${i}" label="字段${i}" type="multiline" />`).join("\n");
      const reply = `<card title="容量测试卡">\n${fieldsXml}\n<button primary submit>提交</button>\n</card>`;
      hob.faux.setResponses([text(reply)]);
      await hob.runtime.router.send("hob", { text: "发一张多字段卡" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.store.cards().length === 1);
      const record = hob.runtime.store.cards()[0]!;
      const btnId = record.actions![0]!.id;

      // 1. 两个 HTTP 接口分别限制请求体（超过 64 KB 返回 413）
      const hugeBody = JSON.stringify({ values: { f0: "x".repeat(70 * 1024) } });
      const patchTooLarge = await app.request(`/api/cards/${record.id}/values`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: hugeBody,
      });
      expect(patchTooLarge.status).toBe(413);

      const postTooLarge = await app.request(`/api/cards/${record.id}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ action: { tag: "button" }, action_id: btnId, form_value: { f0: "x".repeat(70 * 1024) } }),
      });
      expect(postTooLarge.status).toBe(413);

      // 2. 单个字段超过上限（16 KB）被两个接口拒绝（413）
      const overField = "a".repeat(20 * 1024);
      expect(saveCardValues(hob.runtime, record.id, { values: { f0: overField } }).status).toBe(413);
      expect((await answerCard(hob.runtime, record.id, { action: { tag: "button" }, action_id: btnId, form_value: { f0: overField } })).status).toBe(413);

      // 3. 单个字段合规但多次合并后整条记录超过上限（160 KB）时拒绝（413）
      const chunk = "b".repeat(15 * 1024);
      let hitLimit = false;
      for (let i = 0; i < 12; i += 1) {
        const res = saveCardValues(hob.runtime, record.id, { values: { [`f${i}`]: chunk } });
        if (res.status === 413) {
          hitLimit = true;
          break;
        }
        expect(res.status).toBe(200);
      }
      expect(hitLimit).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("第 9 条：建记录前校验失败时不建可交互记录（只读显示），原因写进下一轮反馈；长反馈合并同类错误", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const push = vi.spyOn(hob.runtime.push, "send").mockResolvedValue({ sent: 1, removed: 0 });
      const toggles = Array.from({ length: 201 }, (_, i) => `<toggle name="t${i}" label="第 ${i} 项" />`).join("\n");
      const oversizedCard = `<card title="超大清单">\n${toggles}\n</card>`;
      hob.faux.setResponses([text(oversizedCard)]);
      await hob.runtime.router.send("hob", { text: "列 201 项" });
      await hob.runtime.router.waitIdle("hob");
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && !item.streaming));

      // 校验失败：不建记录、不推交互通知、原因记入 hob.context
      expect(hob.runtime.store.cards()).toEqual([]);
      expect(push.mock.calls.some((call) => (call[0] as { body?: string }).body?.includes("等待你的操作"))).toBe(false);
      await waitFor(() => {
        const raw = readFileSync(fileOf(hob.runtime.store.routerLog("hob")), "utf8");
        return raw.includes("hob.context") && raw.includes("200");
      });

      // 群聊路径同样不建可交互记录
      const grp = hob.runtime.groups.create({ name: "校验群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      hob.faux.setResponses([text(oversizedCard)]);
      await hob.runtime.groups.send(grp.id, { text: "群里也列 201 项" });
      await waitFor(() => hob.runtime.groups.items(grp.id).items.some((item) => item.kind === "assistant" && !item.streaming));
      await waitFor(() => hob.runtime.groups.summary(grp.id).busy.length === 0);
      expect(hob.runtime.store.cards()).toEqual([]);

      // 长写法反馈合并同类错误并控制总长度
      const manyIssues = [
        ...Array.from({ length: 30 }, () => ({ severity: "warning" as const, code: "unknown_attr", message: "不认识属性 foo，已忽略" })),
        ...Array.from({ length: 40 }, (_, i) => ({ severity: "warning" as const, code: "unknown_icon", message: `图标 icon-${i} 不在常用列表里，已省略` })),
      ];
      const formatted = formatCardIssues(manyIssues);
      expect(formatted).toContain("共 30 处");
      expect(formatted).toContain("另有");
      expect(formatted.length).toBeLessThanOrEqual(2000);
    } finally {
      hob.close();
    }
  });
});
