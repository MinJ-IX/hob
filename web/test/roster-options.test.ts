import { describe, expect, it } from "vitest";
import type { ModelInfo } from "../../shared/types.ts";
import { rosterOptions } from "../src/model-list.ts";

describe("模型下拉的选项", () => {
  const model = (ref: string) => ({ ref, name: ref.toUpperCase() }) as ModelInfo;
  const roster = [{ ref: "a/one" }, { ref: "a/two" }, { ref: "hob-shared/shared/three" }];
  const models = [model("a/one"), model("a/two"), model("a/old"), model("hob-shared/shared/three")];

  it("选的模型在可用模型里：只列可用模型", () => {
    expect(rosterOptions(roster, "a/two", models).map((option) => option.value)).toEqual(["a/one", "a/two", "hob-shared/shared/three"]);
  });

  it("选的模型后来从可用模型里去掉了：照实列在最后，不显示成空", () => {
    const options = rosterOptions(roster, "a/old", models);
    expect(options.at(-1)).toEqual({ value: "a/old", label: "A/OLD（不在可用模型里）" });
  });

  it("停止提供的共用模型不能再选；正选着的照实说停了；列表还没取到时先都列着", () => {
    const left = models.slice(0, 3);
    expect(rosterOptions(roster, "a/one", left).map((option) => option.value)).toEqual(["a/one", "a/two"]);
    expect(rosterOptions(roster, "hob-shared/shared/three", left).at(-1)).toEqual({ value: "hob-shared/shared/three", label: "three（已停止提供）" });
    expect(rosterOptions(roster, undefined, undefined)).toHaveLength(3);
  });
});
