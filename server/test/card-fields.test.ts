import { expect, it } from "vitest";
import { answerCard, saveCardValues } from "../src/actions.ts";
import { makeHob, text, waitFor } from "./helpers.ts";
import { fileOf, readFileSync } from "./stored-files.ts";

it.each(["card", "form", "checklist"])("%s 卡片按实际字段保存、校验和回话", async (kind) => {
  const hob = makeHob({}, { memory: "off" });
  try {
    const fields = `<slider name="n" label="长度" min="1" max="3" step="0.5" unit="米" />
<rating name="stars" label="手感" required />
<button primary submit>交回</button>`;
    const body = kind === "form" ? `<form name="sample" paged>${fields}</form>` : kind === "card" ? fields : `
<calc name="cost" value="{n*3}" />
<checklist title="准备"><toggle name="cut" label="剪裁" checked/><toggle name="wash" label="水洗"/></checklist>
${fields}`;
    hob.faux.setResponses([text(`<card title="布料"${kind === "card" ? " paged" : ""}>${body}</card>`), text("收到")]);
    const { runtime } = hob;
    await runtime.router.send("hob", { text: "让我挑布料" });
    await runtime.router.waitIdle("hob");
    const record = runtime.store.cards()[0]!;
    expect(record.actions).toHaveLength(1);
    const submit = { action: { tag: "button" }, action_id: record.actions![0]!.id };
    for (const values of [{ n: 1.2 }, { n: 4 }, { n: "2" }, { stars: 0 }, { stars: 1.5 }, { stars: 6 }, { cost: 12 }, { cut: 1 }]) {
      expect(saveCardValues(runtime, record.id, { values }).status).toBe(400);
      expect((await answerCard(runtime, record.id, { ...submit, form_value: values })).status).toBe(400);
    }
    expect(saveCardValues(runtime, record.id, { values: { stars: 2 } }).status).toBe(200);
    const values = { n: 1.5, stars: "", ...(kind === "checklist" ? { wash: true } : {}) };
    expect(saveCardValues(runtime, record.id, { values }).status).toBe(200);
    expect(runtime.store.card(record.id)?.values).toEqual(values);
    expect(hob.faux.state.callCount).toBe(1);
    expect((await answerCard(runtime, record.id, submit)).status).toBe(400);
    expect((await answerCard(runtime, record.id, { ...submit, form_value: { stars: 4 } })).status).toBe(200);
    expect(runtime.store.card(record.id)?.result?.values).toEqual({ ...values, stars: 4, ...(kind === "checklist" ? { cut: true } : {}) });
    await waitFor(() => hob.faux.state.callCount === 2);
    await runtime.router.waitIdle("hob");
    const history = readFileSync(fileOf(runtime.store.routerLog("hob")), "utf8");
    expect(history).toContain("长度：1.5 米");
    expect(history).toContain("手感：4/5");
    if (kind === "checklist") {
      expect(history).toContain("水洗：开");
      expect(history).toContain("计算结果：cost=4.5");
    }
  } finally {
    hob.close();
  }
});
