import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("../store.ts", () => ({ closeSub: vi.fn() }));

import { PALETTE_SWATCHES } from "../palette.ts";
import { PalettePicker, Seg } from "./SettingsParts.tsx";

// 放在弹窗的表单里时，不写 type 的按钮一点就提交，弹窗跟着关掉
it("分段控件和配色卡的按钮不会提交所在的表单", () => {
  const items = PALETTE_SWATCHES.map(({ id }) => ({ key: id, label: id }));
  const props = { items, value: items[0]!.key, onChange: () => {} };
  for (const html of [renderToStaticMarkup(createElement(Seg, props)), renderToStaticMarkup(createElement(PalettePicker, { ...props, dark: false }))]) {
    expect(html.match(/<button/g)?.length).toBe(items.length);
    expect(html.match(/type="button"/g)?.length).toBe(items.length);
  }
});
