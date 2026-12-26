import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Approval, CardRecord } from "../../../shared/types.ts";
import { parseReply } from "simple-intelligent-ui";

vi.mock("../store.ts", () => ({ answerCard: vi.fn(async () => ({ ok: true })), saveCardValues: vi.fn(async () => ({ ok: true })) }));

import { approvalToCardRecord } from "../approval-card.ts";
import { CardView } from "./CardView.tsx";

const record: CardRecord = {
  id: "c-render",
  owner: { type: "plugin", pluginId: "vault", assistantId: "hob" },
  plugin: { service: "main", pluginName: "密码箱", callbackTool: "save" },
  card: {
    header: { title: "保存登录信息", subtitle: "密码不会进入聊天" },
    body: { elements: [{ tag: "form", name: "login", elements: [
      { tag: "input", name: "user", label: "用户名", default_value: "lin" },
      { tag: "input", name: "secret", label: "密码", input_type: "password" },
      { tag: "button", text: "保存", form_action_type: "submit" },
    ] }] },
  },
  status: "open",
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("CardView", () => {
  it("renders plugin source, lock notice, nested form fields, and button", () => {
    const html = renderToStaticMarkup(<CardView record={record} fresh itemId="item-card" />);
    expect(html).toContain("密码箱");
    // 来源行用插件自己的图标（/api/plugins/:id/icon），不按插件 id 写死
    expect(html).toContain('src="/api/plugins/vault/icon"');
    expect(html).toContain("填写的内容只交给 密码箱");
    expect(html).toContain("保存登录信息");
    expect(html).toContain("用户名");
    expect(html).toContain('type="password"');
    expect(html).toContain("保存");
    expect(html).toContain('data-item-id="item-card"');
  });

  it("follows select display, column weights, result rows, the generate button and clickable rows", () => {
    const html = renderToStaticMarkup(<CardView record={{ ...record, plugin: undefined, owner: { type: "assistant", assistantId: "hob" }, card: { body: { elements: [
      { tag: "form", name: "f", elements: [
        { tag: "select_static", name: "a", label: "下拉", display: "dropdown", options: [{ text: "甲", value: "a" }, { text: "乙", value: "b" }] },
        { tag: "select_static", name: "b", label: "小块", options: [{ text: "丙", value: "c" }, { text: "丁", value: "d" }] },
        { tag: "input", name: "secret", label: "密码", input_type: "password", generate: true },
      ] },
      { tag: "column_set", background_style: "light", columns: [{ weight: 1, elements: [{ tag: "div", text: "名称" }] }, { weight: 5, elements: [{ tag: "div", text: "值" }] }] },
      { tag: "interactive_container", elements: [{ tag: "div", text: "第一行\n第二行" }, { tag: "div", text: "右侧" }] },
      { tag: "interactive_container", behaviors: [{ type: "open_url", default_url: "https://example.com" }], elements: [{ tag: "div", text: "能点" }] },
      { tag: "div", icon: "check", text: "已保存到「论坛账号」" },
    ] } } } } fresh={false} itemId="item-card" />);
    expect(html).toContain("hc-select-button"); // display: dropdown 画成下拉
    expect(html).toContain("hc-options"); // 不写 display、选项少：画成小块
    expect(html).toMatch(/class="hc-column" style="--_siu-weight:1"/);
    expect(html).toMatch(/class="hc-column" style="--_siu-weight:5"/);
    // 「生成」在输入框外面并排，带骰子图标
    expect(html).toMatch(/<\/span><button type="button" class="hc-generate"/);
    expect(html).toContain("hc-input-row");
    // 没有 behaviors 的行不给手型光标
    expect(html.match(/class="hc-interactive"/g)?.length).toBe(1);
    expect(html.match(/class="hc-interactive hc-clickable"/g)?.length).toBe(1);
    expect(html).toMatch(/class="hc-result"><svg[^>]*>[^<]*<path d="M5 12.5 10 17l9-10"/);
    expect(html).toContain("已保存到「论坛账号」");
    expect(html).not.toContain("hc-source");
  });

  it("explains why unavailable plugin cards cannot reply while preserving the form", () => {
    const unavailable: CardRecord = { ...record, feedback: { unavailable: "密码箱 当前不可用" } };
    const html = renderToStaticMarkup(<CardView record={unavailable} fresh={false} itemId="item-card" />);
    expect(html.match(/密码箱 当前不可用/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*class="hob-btn[^>]*disabled=""/);
  });
  it("disables plugin controls while the callback is in progress", () => {
    const processing: CardRecord = { ...record, processing: true };
    const html = renderToStaticMarkup(<CardView record={processing} fresh={false} itemId="item-card" />);
    expect(html).toContain('disabled=""');
  });
  it("renders a locked result with toast while keeping full form and sensitive masking", () => {
    const done: CardRecord = {
      ...record,
      status: "done",
      feedback: { toast: { type: "success", content: "已保存" } },
      result: { action: { tag: "button" }, buttonText: "保存", fields: { user: "lin", secret: "••••••" } },
    };
    const html = renderToStaticMarkup(<CardView record={done} fresh={false} itemId="item-card" />);
    expect(html).toContain("hc-disabled");
    expect(html).toContain("已保存");
    expect(html).toContain("密码不会进入聊天");
    expect(html).toContain('value="lin"');
    expect(html).toContain('value="••••••"');
    expect(html).toContain('type="password"');
    expect(html).not.toContain('type="submit"');
    expect(html).not.toContain("hc-result-list");
  });

  it("keeps markdown, collapsible panels, form values, and masked sensitive fields after submit", () => {
    const richCard: CardRecord = {
      id: "c-rich",
      owner: { type: "plugin", pluginId: "ops", assistantId: "hob" },
      plugin: { service: "ops", pluginName: "运维台", elicitation: true },
      status: "done",
      createdAt: "2026-01-01T00:00:00.000Z",
      card: {
        schema: "2.0",
        header: { title: "变更发布确认", subtitle: "核对配置后提交" },
        body: {
          elements: [
            { tag: "markdown", content: "### 变更说明\n\n本次只更新 **接口网关**。" },
            {
              tag: "collapsible_panel",
              header: { title: "影响范围详情" },
              expanded: false,
              elements: [{ tag: "markdown", content: "涉及节点 `gw-01`、`gw-02`。" }],
            },
            {
              tag: "form",
              name: "deploy",
              elements: [
                {
                  tag: "select_static",
                  name: "env",
                  label: "目标环境",
                  options: [{ text: "预发", value: "staging" }, { text: "生产", value: "prod" }],
                },
                {
                  tag: "multi_select_static",
                  name: "tags",
                  label: "标记",
                  options: [{ text: "灰度", value: "canary" }, { text: "通知", value: "notify" }],
                },
                { tag: "input", name: "note", label: "发布备注" },
                { tag: "input", name: "token", label: "审批口令", input_type: "password" },
                { tag: "button", text: "提交", type: "primary_filled", form_action_type: "submit" },
              ],
            },
            { tag: "button", text: "拒绝", type: "danger", behaviors: [{ type: "callback", value: { elicitation_action: "decline" } }] },
          ],
        },
      },
      result: {
        action: { tag: "button" },
        buttonText: "提交",
        fields: { env: "生产", tags: ["通知"], note: "晚间窗口发布", token: "••••••" },
        values: { env: "prod", tags: ["notify"], note: "晚间窗口发布", token: "••••••" },
      },
    };
    const html = renderToStaticMarkup(<CardView record={richCard} fresh={false} bare />);
    expect(html).toContain("hc-disabled");
    expect(html).toContain("变更说明");
    expect(html).toContain("接口网关");
    expect(html).toContain("影响范围详情");
    expect(html).toContain("gw-01");
    expect(html).toContain('value="晚间窗口发布"');
    expect(html).toContain('value="••••••"');
    expect(html).toContain('type="password"');
    expect(html).toContain("预发");
    expect(html).toMatch(/<button[^>]*class="hob-chip on"[^>]*disabled=""[^>]*>.*?生产<\/button>/);
    expect(html).toMatch(/<button[^>]*class="hob-chip on"[^>]*disabled=""[^>]*>.*?通知<\/button>/);
    expect(html).not.toContain('type="submit"');
    expect(html).toMatch(/<button type="button" class="hob-btn hob-btn-danger"[^>]*disabled="">拒绝<\/button>/);
  });

  it("keeps body and unselected options with an ended tag on expired/retired cards", () => {
    const expiredCard: CardRecord = {
      id: "c-expired",
      owner: { type: "plugin", pluginId: "github", assistantId: "hob" },
      plugin: { service: "demo", pluginName: "GitHub", elicitation: true },
      status: "done",
      createdAt: "2026-01-01T00:00:00.000Z",
      feedback: { unavailable: "这项确认已失效，请让助手重新发起。" },
      card: {
        schema: "2.0",
        header: { title: "授权确认" },
        body: {
          elements: [
            { tag: "markdown", content: "确认后将拉取最新仓库列表。" },
            {
              tag: "form",
              name: "auth",
              elements: [
                {
                  tag: "select_static",
                  name: "scope",
                  label: "权限范围",
                  initial_option: "read",
                  options: [{ text: "只读", value: "read" }, { text: "读写", value: "write" }],
                },
                { tag: "button", text: "允许", type: "primary_filled", form_action_type: "submit" },
              ],
            },
            { tag: "button", text: "取消", type: "default" },
          ],
        },
      },
    };
    const html = renderToStaticMarkup(<CardView record={expiredCard} fresh={false} bare />);
    expect(html).toContain("hc-disabled");
    expect(html).toContain("hc-ended-tag");
    expect(html).toContain("已结束");
    expect(html).toContain("这项确认已失效，请让助手重新发起。");
    expect(html).toContain("确认后将拉取最新仓库列表。");
    expect(html).toContain("只读");
    expect(html).toContain("读写");
    expect(html).not.toContain("hob-chip on");
    expect(html).not.toContain("hc-btn-chosen");
    expect(html).not.toContain('type="submit"');
    expect(html).toMatch(/<button type="button"[^>]*disabled=""/);
  });

  it("renders legacy done cards without result.values by matching labels or falling back to answer text", () => {
    const legacyCard: CardRecord = {
      id: "c-legacy",
      owner: { type: "assistant", assistantId: "hob" },
      status: "done",
      createdAt: "2026-01-01T00:00:00.000Z",
      card: {
        schema: "2.0",
        header: { title: "旧版结果" },
        body: {
          elements: [
            {
              tag: "form",
              name: "legacy",
              elements: [
                {
                  tag: "select_static",
                  name: "env",
                  label: "环境",
                  options: [{ text: "开发", value: "dev" }, { text: "生产", value: "prod" }],
                },
                {
                  tag: "select_static",
                  name: "region",
                  label: "区域",
                  options: [{ text: "华东", value: "east" }, { text: "华南", value: "south" }],
                },
                { tag: "button", text: "提交", type: "primary_filled", form_action_type: "submit" },
              ],
            },
          ],
        },
      },
      result: {
        action: { tag: "button" },
        buttonText: "提交",
        fields: { env: "生产", region: "已下线的旧区域", 旧字段: "保留文字" },
      },
    };
    const html = renderToStaticMarkup(<CardView record={legacyCard} fresh={false} bare />);
    expect(html).toMatch(/<button[^>]*class="hob-chip on"[^>]*disabled=""[^>]*>.*?生产<\/button>/);
    expect(html).toContain("hc-fallback-answer");
    expect(html).toContain("已下线的旧区域");
    expect(html).toContain("旧字段");
    expect(html).toContain("保留文字");
  });

  it("keeps single-question approval markdown detail, all options, recommended mark, and ended tag", () => {
    const base: Approval = {
      id: "q-single",
      assistantId: "hob",
      title: "清理旧构建缓存吗？",
      detail: "清理后会释放 **4 GB** 空间。",
      options: [
        { key: "A", label: "清理" },
        { key: "B", label: "保留" },
      ],
      recommended: "A",
      status: "pending",
      source: "router",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const answered = renderToStaticMarkup(<CardView record={approvalToCardRecord({ ...base, status: "answered", chosen: "B" })} fresh={false} bare />);
    expect(answered).toContain("清理后会释放 <strong>4 GB</strong> 空间。");
    expect(answered).toMatch(/<button[^>]*class="hob-btn hob-btn-primary"[^>]*disabled="">清理<\/button>/);
    expect(answered).toMatch(/<button[^>]*class="hob-btn hc-btn-chosen"[^>]*disabled=""[^>]*>.*?保留<\/button>/);

    const expired = renderToStaticMarkup(<CardView record={approvalToCardRecord({ ...base, status: "expired" })} fresh={false} bare />);
    expect(expired).toContain("清理后会释放 <strong>4 GB</strong> 空间。");
    expect(expired).toContain("清理");
    expect(expired).toContain("保留");
    expect(expired).toContain("hc-ended-tag");
    expect(expired).toContain("已结束");
    expect(expired).not.toContain("hc-btn-chosen");
  });

  it("renders all options for select_static up to 5 options and uses dropdown only above 5", () => {
    const makeSelectCard = (options: { text: string; value: string }[], extra: Record<string, unknown> = {}): CardRecord => ({
      ...record,
      plugin: undefined,
      owner: { type: "assistant", assistantId: "hob" },
      card: {
        header: { title: "单选展示" },
        body: {
          elements: [
            {
              tag: "form",
              name: "f",
              elements: [
                { tag: "select_static", name: "choice", label: "方案", options, initial_option: options[0]?.value, ...extra } as any,
                { tag: "button", text: "提交", form_action_type: "submit" },
              ],
            },
          ],
        },
      },
    });

    // 不超过 5 个且选项较短：画成圆角小块
    const fiveShort = renderToStaticMarkup(
      <CardView
        record={makeSelectCard([
          { text: "选项一", value: "1" },
          { text: "选项二", value: "2" },
          { text: "选项三", value: "3" },
          { text: "选项四", value: "4" },
          { text: "选项五", value: "5" },
        ])}
        fresh={false}
        itemId="c-short"
      />,
    );
    expect(fiveShort).toContain("hc-options");
    expect(fiveShort).not.toContain("hc-select-button");
    expect(fiveShort).toContain("选项五");

    // 不超过 5 个但选项较长：画成整行选项行，全部摆出来不收进下拉
    const threeLong = renderToStaticMarkup(
      <CardView
        record={makeSelectCard(
          [
            { text: "保留旧目录结构，只在导出页加上筛选栏", value: "A" },
            { text: "新建独立导出页并迁移历史配置", value: "B" },
            { text: "暂不改动页面，只补命令行参数", value: "C" },
          ],
          { hint: "决定这一版要动哪些文件。", allow_custom: true },
        )}
        fresh={false}
        itemId="c-long"
      />,
    );
    expect(threeLong).toContain("hc-option-rows");
    expect(threeLong).toContain("hc-option-row active");
    expect(threeLong).toContain("保留旧目录结构，只在导出页加上筛选栏");
    expect(threeLong).toContain("决定这一版要动哪些文件。");
    expect(threeLong).toContain("自己写");
    expect(threeLong).not.toContain("hc-select-button");

    // 超过 5 个（6 个）：收进下拉
    const sixOptions = renderToStaticMarkup(
      <CardView
        record={makeSelectCard([
          { text: "一", value: "1" },
          { text: "二", value: "2" },
          { text: "三", value: "3" },
          { text: "四", value: "4" },
          { text: "五", value: "5" },
          { text: "六", value: "6" },
        ])}
        fresh={false}
        itemId="c-six"
      />,
    );
    expect(sixOptions).toContain("hc-select-button");
    expect(sixOptions).not.toContain("hc-options");
    expect(sixOptions).not.toContain("hc-option-rows");
  });

  it("renders button-only done result and disables incomplete submit when requested", () => {
    const doneButtonOnly: CardRecord = {
      ...record,
      plugin: undefined,
      owner: { type: "assistant", assistantId: "hob" },
      status: "done",
      result: { action: { kind: "option", key: "A" }, buttonText: "立即发布" },
    };
    const doneHtml = renderToStaticMarkup(<CardView record={doneButtonOnly} fresh={false} bare />);
    expect(doneHtml).toContain("hc-done-result");
    expect(doneHtml).toContain("立即发布");

    const incomplete: CardRecord = {
      ...record,
      plugin: undefined,
      owner: { type: "assistant", assistantId: "hob" },
      card: {
        header: { title: "填表" },
        body: {
          elements: [
            {
              tag: "form",
              name: "f",
              elements: [
                { tag: "input", name: "q0", label: "主题", required: true },
                { tag: "button", text: "提交", type: "primary_filled", form_action_type: "submit" },
              ],
            },
          ],
        },
      },
    };
    const incompleteHtml = renderToStaticMarkup(<CardView record={incomplete} fresh={false} bare disableIncompleteSubmit />);
    expect(incompleteHtml).toMatch(/<button type="submit"[^>]*disabled=""/);
  });

  it("renders inline markdown in subtitle and semantic elements/classes in card markdown", () => {
    const docCard: CardRecord = {
      id: "c-doc",
      owner: { type: "assistant", assistantId: "hob" },
      status: "open",
      createdAt: "2026-01-01T00:00:00.000Z",
      card: {
        schema: "2.0",
        header: {
          title: "兼容性评估",
          subtitle: "重点核对了 **产物体积**、`v4.0` 入口与 [迁移说明](https://example.org/guide) <script>alert(1)</script>",
        },
        body: {
          elements: [
            {
              tag: "markdown",
              content: "### 第一节\n\n第一段正文。\n\n第二段正文，详情见 [报告](https://example.org/report)。",
            },
            {
              tag: "table",
              columns: [{ name: "c0", display_name: "项目" }, { name: "c1", display_name: "结论" }],
              rows: [{ c0: "API", c1: "兼容" }],
            },
            {
              tag: "markdown",
              content: "### 第二节\n\n表格后正文。\n\n### 第三节\n\n段落后正文。",
            },
          ],
        },
      },
    };
    const html = renderToStaticMarkup(<CardView record={docCard} fresh={false} bare />);
    expect(html).toMatch(/<div class="qt"[^>]*>兼容性评估<\/div>/);
    expect(html).toContain('<div class="qs">重点核对了 <strong>产物体积</strong>、<code>v4.0</code> 入口与 <a target="_blank" rel="noreferrer" href="https://example.org/guide">迁移说明</a> &lt;script&gt;alert(1)&lt;/script&gt;</div>');
    expect(html).not.toContain("**产物体积**");
    expect(html).toContain('<div class="hc-md"><h3>第一节</h3>');
    expect(html).toContain("<p>第一段正文。</p>");
    expect(html).toContain('<p>第二段正文，详情见 <a target="_blank" rel="noreferrer" href="https://example.org/report">报告</a>。</p>');
    expect(html).toContain('</div><div class="hc-table-shell"><div class="hc-table-wrap"><table class="hc-table">');
    expect(html).toContain('</table></div></div><div class="hc-md"><h3>第二节</h3>');
    expect(html).toContain("</p>\n<h3>第三节</h3>\n<p>段落后正文。</p>");

    const css = readFileSync(new URL("../../../node_modules/simple-intelligent-ui/styles.css", import.meta.url), "utf8");
    expect(css).toContain(".hc > .qs + .hc-elements { margin-top: var(--_siu-sp-8); }");
    expect(css).toContain("margin: var(--_siu-sp-8) 0 var(--_siu-sp-3);");
    expect(css).toContain(".hc .hc-elements > * + .hc-md > :is(h1, h2, h3, h4):first-child { margin-top: var(--_siu-sp-4); }");
  });

  it("renders request_secret card in open, saved, and cancelled states", () => {
    const baseSecret: CardRecord = {
      id: "c-secret",
      owner: { type: "assistant", assistantId: "hob" },
      secret: { area: "providers", field: "key:demo", label: "服务商「演示」的 API Key" },
      status: "open",
      createdAt: "2026-01-01T00:00:00.000Z",
      card: {
        schema: "2.0",
        header: { title: "服务商「演示」的 API Key", subtitle: "用于连接你的自定义模型接口。" },
        body: {
          elements: [
            {
              tag: "form",
              name: "secret_form",
              elements: [
                { tag: "input", name: "secret", input_type: "password", placeholder: "请输入服务商「演示」的 API Key", required: true },
                { tag: "button", text: "取消", type: "default", behaviors: [{ type: "callback", value: { kind: "cancel" } }] },
                { tag: "button", text: "保存", type: "primary_filled", form_action_type: "submit", behaviors: [{ type: "callback", value: { kind: "save" } }] },
              ],
            },
          ],
        },
      },
    };
    const openHtml = renderToStaticMarkup(<CardView record={baseSecret} fresh bare />);
    expect(openHtml).toContain("Hob · 设置密钥");
    expect(openHtml).toContain("内容只保存到本机，助手看不到");
    expect(openHtml).toContain('type="password"');
    expect(openHtml).toContain("取消");
    expect(openHtml).toContain('type="submit"');
    expect(openHtml).toContain("保存");

    const savedHtml = renderToStaticMarkup(
      <CardView
        record={{
          ...baseSecret,
          status: "done",
          result: {
            action: { tag: "button", kind: "save" },
            buttonText: "保存",
            fields: { "服务商「演示」的 API Key": "••••••" },
            values: { secret: "••••••" },
          },
        }}
        fresh={false}
        bare
      />,
    );
    expect(savedHtml).toContain("hc-disabled");
    expect(savedHtml).toContain("••••••");
    expect(savedHtml).not.toContain("hc-result-list");
    expect(savedHtml).toMatch(/class="hob-btn hob-btn-primary hc-btn-chosen"[^>]*disabled=""/);

    const cancelledHtml = renderToStaticMarkup(
      <CardView
        record={{
          ...baseSecret,
          status: "done",
          result: {
            action: { tag: "button", kind: "cancel" },
            buttonText: "取消",
            fields: {},
            values: {},
          },
        }}
        fresh={false}
        bare
      />,
    );
    expect(cancelledHtml).toContain("hc-disabled");
    expect(cancelledHtml).toMatch(/class="hob-btn hc-btn-chosen"[^>]*disabled=""/);
  });

  it("renders semantic v2 components (stat, badge, item, progress, callout), right-aligned numeric table columns, and text buttons", () => {
    const v2Card: CardRecord = {
      id: "c-v2",
      owner: { type: "assistant", assistantId: "hob" },
      status: "open",
      createdAt: "2026-01-01T00:00:00.000Z",
      card: {
        schema: "2.0",
        header: {
          title: "季度发布检查",
          subtitle: "上线前核对",
          badge: { text: "进行中", tone: "active" },
        },
        body: {
          elements: [
            { tag: "stat", label: "通过用例", value: "128", unit: "条", note: "覆盖率稳定", tone: "good" },
            { tag: "stat", label: "阻塞项", value: "2", unit: "个", tone: "bad" },
            { tag: "progress", label: "阶段", steps: [{ label: "构建", status: "done" }, { label: "灰度", status: "current" }, { label: "全量", status: "todo" }] },
            { tag: "progress", label: "服务切换", current: 8, total: 12, unit: "台" },
            { tag: "item", icon: "doc", title: "变更清单", description: "包含 3 个接口调整", badge: { text: "已审", tone: "success" } },
            { tag: "item", icon: "clock", title: "定时任务", value: "14:00" },
            { tag: "callout", tone: "warning", title: "回滚窗口", content: "灰度期保留旧版本 **24 小时**。" },
            {
              tag: "table",
              columns: [
                { name: "name", display_name: "模块" },
                { name: "delta", display_name: "变化" },
                { name: "state", display_name: "状态" },
              ],
              rows: [
                { name: "网关", delta: "+12%", state: { tag: "badge", text: "正常", tone: "success" } },
                { name: "计费", delta: "-3%", state: { tag: "badge", text: "留意", tone: "warning" } },
              ],
            },
            { tag: "button", text: "稍后处理", type: "text" },
            { tag: "button", text: "开始灰度", type: "primary_filled" },
          ],
        },
      },
    };
    const html = renderToStaticMarkup(<CardView record={v2Card} fresh={false} bare />);
    expect(html).toContain("hc-badge hc-badge-active");
    expect(html).toContain("hc-stats");
    expect(html).toContain("hc-stat-good");
    expect(html).toContain("hc-stat-bad");
    expect(html).toContain("hc-steps");
    expect(html).toContain("hc-progress-segs");
    expect(html).toContain("hc-items");
    expect(html).toContain("hc-item-ic");
    expect(html).toContain("hc-callout hc-callout-warning");
    expect(html).toContain('<th class="num">变化</th>');
    expect(html).toContain('<td class="num"><span>+12%</span></td>');
    expect(html).toContain("hc-badge hc-badge-success");
    expect(html).toContain("hob-btn hob-btn-ghost");
    expect(html).toContain("hob-btn hob-btn-primary");
  });

  it("表格里文字和徽标混写的格子：文字和胶囊同一行，整格只有徽标的还是胶囊", () => {
    const mixedCard: CardRecord = {
      id: "c-mixed",
      owner: { type: "assistant", assistantId: "hob" },
      status: "open",
      createdAt: "2026-01-01T00:00:00.000Z",
      card: {
        schema: "2.0",
        header: { title: "体检档案" },
        body: {
          elements: [{
            tag: "table",
            columns: [{ name: "k", display_name: "项目" }, { name: "v", display_name: "结果" }, { name: "p", display_name: "单价" }],
            rows: [
              { k: "体重", v: { tag: "text_with_badges", parts: ["5.6 kg", { tag: "badge", text: "建议控食", tone: "warning" }] }, p: "10.4 元/个" },
              { k: "疫苗", v: { tag: "badge", text: "下月到期", tone: "danger" }, p: "12 元/个" },
            ],
          }],
        },
      },
    };
    const html = renderToStaticMarkup(<CardView record={mixedCard} fresh={false} bare />);
    expect(html).toContain('<td>5.6 kg <span class="hc-badge hc-badge-warning" data-siu-part="badge">建议控食</span></td>');
    expect(html).toContain('<td><span class="hc-badge hc-badge-danger" data-siu-part="badge">下月到期</span></td>');
    // 「10.4 元/个」这种带单位的数也算数字列：右对齐、不折成两行
    expect(html).toContain('<td class="num"><span>10.4 元/个</span></td>');

    // 手机上分栏上下排；行组里的分栏是一行「标签 + 内容」，不被竖向排掉
    const css = readFileSync(new URL("../../../node_modules/simple-intelligent-ui/styles.css", import.meta.url), "utf8");
    expect(css).toContain(".hc .hc-columns { flex-direction: column; gap: var(--_siu-sp-7); }");
    expect(css).toContain(".hc .hc-group > .hc-columns { flex-direction: row; flex-wrap: wrap; gap: var(--_siu-sp-4); }");
  });

  it("renders radio option rows with only left radio dot (no right checkmark) and deduplicates identical checker label", () => {
    const html = renderToStaticMarkup(
      <CardView
        record={{
          id: "c-fixes",
          owner: { type: "assistant", assistantId: "hob" },
          status: "open",
          createdAt: "2026-01-01T00:00:00.000Z",
          card: {
            schema: "2.0",
            header: { title: "交互细节检查" },
            body: {
              elements: [
                {
                  tag: "form",
                  name: "check_form",
                  elements: [
                    {
                      tag: "select_static",
                      name: "room",
                      label: "活动室",
                      options: [
                        { text: "南馆多功能厅 · 40 座 · 带双屏投影", value: "south" },
                        { text: "东馆阶梯教室 · 28 座 · 带无线麦", value: "east" },
                      ],
                      initial_option: "south",
                    },
                    { tag: "checker", name: "same1", text: "对外开放社区居民报名", checked: true },
                    { tag: "checker", name: "same2", label: "开启提醒", text: "开启提醒" },
                    { tag: "checker", name: "diff", label: "通知方式", text: "活动开始前 1 小时提醒" },
                  ],
                },
              ],
            },
          },
        }}
        fresh={false}
        bare
      />,
    );
    // 单选列表行只有左侧圆点，不再在右侧画重复的对勾
    expect(html).toContain('hc-radio-dot on');
    expect(html).not.toMatch(/hc-option-row active[\s\S]*?<svg/);
    // 开关无独立 label 或 label 与 text 相同时只显示一次
    expect(html.match(/对外开放社区居民报名/g)?.length).toBe(1);
    expect(html.match(/开启提醒/g)?.length).toBe(1);
    // 开关 label 与 text 不同时两者都保留
    expect(html).toContain("通知方式");
    expect(html).toContain("活动开始前 1 小时提醒");
  });

  it("renders share component (ring & bar) with computed percentages, fixed palette order, and >8 item grouping", () => {
    const shareCard: CardRecord = {
      id: "c-share",
      owner: { type: "assistant", assistantId: "hob" },
      status: "open",
      createdAt: "2026-01-01T00:00:00.000Z",
      card: {
        schema: "2.0",
        header: { title: "占比渲染检查" },
        body: {
          elements: [
            {
              tag: "share",
              title: "预算拆分",
              unit: "万元",
              total_label: "总预算",
              style: "ring",
              items: [
                { label: "布展", value: 18, raw_value: "18" },
                { label: "运输", value: 9, raw_value: "9" },
                { label: "物料", value: 3, raw_value: "3" },
              ],
            },
            {
              tag: "share",
              style: "bar",
              unit: "分",
              items: [
                { label: "结构", value: 90, raw_value: "90", note: "承重测试" },
                { label: "工艺", value: 60, raw_value: "60" },
              ],
            },
            {
              tag: "share",
              style: "bar",
              items: Array.from({ length: 10 }, (_, idx) => ({
                label: `项${idx + 1}`,
                value: 10 - idx,
                raw_value: String(10 - idx),
              })),
            },
          ],
        },
      },
    };
    const html = renderToStaticMarkup(<CardView record={shareCard} fresh={false} bare />);
    expect(html).toContain("hc-share hc-share-ring");
    expect(html).toContain("hc-share hc-share-bar");
    expect(html).toContain("总预算");
    // 环形中间的总数带上写的单位
    expect(html).toContain('<span class="hc-share-total">30 万元</span>');
    expect(html).toContain("18 万元");
    expect(html).toContain("60%");
    expect(html).toContain("30%");
    expect(html).toContain("10%");
    expect(html).toContain("承重测试");
    expect(html).toContain("90 分");
    // 固定调色板顺序：c0, c1, c2 ... c7
    expect(html).toContain("var(--share-c0)");
    expect(html).toContain("var(--share-c1)");
    expect(html).toContain("var(--share-c2)");
    expect(html).toContain("var(--share-c7)");
    // 10 项合并为前 7 项 + 其他（其余 3 项）
    expect(html).toContain("项7");
    expect(html).not.toContain("项8");
    expect(html).toContain("其他");
    expect(html).toContain("其余 3 项");
  });

  it("deduplicates percentage display when model writes percentages directly as values", () => {
    const html = renderToStaticMarkup(
      <CardView
        record={{
          id: "c-share-pct",
          owner: { type: "assistant", assistantId: "hob" },
          status: "open",
          createdAt: "2026-01-01T00:00:00.000Z",
          card: {
            schema: "2.0",
            header: { title: "客群比例" },
            body: {
              elements: [
                {
                  tag: "share",
                  style: "bar",
                  items: [
                    { label: "国内", value: 68, raw_value: "68%" },
                    { label: "海外", value: 32, raw_value: "32%" },
                  ],
                },
              ],
            },
          },
        }}
        fresh={false}
        bare
      />,
    );
    expect(html.match(/68%/g)?.length).toBe(1); // tooltip is rendered on demand
    expect(html).not.toContain("hc-share-val-sub");
  });

  it("replaces header.badge with 已提交 on done question cards, shows saved values on live cards with hint, and renders quick-choice as buttons", () => {
    const questionOpen: CardRecord = {
      id: "c-q-1",
      owner: { type: "assistant", assistantId: "hob" },
      status: "open",
      createdAt: "2026-01-01T00:00:00.000Z",
      values: { count: 4 },
      card: {
        schema: "2.0",
        header: { title: "周末团建", badge: { text: "待你定", tone: "warning" } },
        body: {
          elements: [
            { tag: "input", name: "count", label: "人数", input_type: "number", default_value: 2 },
            { tag: "button", text: "确认方案", type: "primary_filled", form_action_type: "submit" },
            { tag: "button", text: "暂缓", type: "default" },
          ],
        },
      },
    };
    const openHtml = renderToStaticMarkup(<CardView record={questionOpen} fresh={false} bare />);
    expect(openHtml).toContain("待你定");
    expect(openHtml).not.toContain("已提交");
    expect(openHtml).toContain('value="4"');

    const questionDone: CardRecord = {
      ...questionOpen,
      status: "done",
      result: { action: { tag: "button" }, buttonText: "确认方案", fields: { count: 4 }, values: { count: 4 } },
    };
    const doneHtml = renderToStaticMarkup(<CardView record={questionDone} fresh={false} bare />);
    expect(doneHtml).toContain("已提交");
    expect(doneHtml).not.toContain("待你定");
    expect(doneHtml).toContain('value="4"');
    expect(doneHtml).toMatch(/class="hob-btn hob-btn-primary hc-btn-chosen"[^>]*disabled=""/);

    const liveCard: CardRecord = {
      id: "c-live-1",
      owner: { type: "assistant", assistantId: "hob" },
      status: "open",
      createdAt: "2026-01-01T00:00:00.000Z",
      values: { water: true },
      card: {
        schema: "2.0",
        header: { title: "露营装备清单" },
        body: {
          elements: [
            { tag: "checker", name: "water", text: "饮用水", checked: false },
            { tag: "checker", name: "lamp", text: "营地灯", checked: false },
          ],
        },
      },
    };
    const liveHtml = renderToStaticMarkup(<CardView record={liveCard} fresh={false} bare />);
    expect(liveHtml).not.toContain("改动会自动保存");
    expect(liveHtml).toContain('checked=""');

    const quickCard: CardRecord = {
      id: "c-quick-1",
      owner: { type: "assistant", assistantId: "hob" },
      status: "open",
      createdAt: "2026-01-01T00:00:00.000Z",
      card: {
        schema: "2.0",
        header: { title: "选一家餐厅" },
        body: {
          elements: [
            {
              tag: "select_static",
              name: "place",
              label: "今晚去哪",
              options: [{ text: "川菜馆", value: "川菜馆" }, { text: "面馆", value: "面馆" }],
            },
          ],
        },
      },
    };
    const quickOpenHtml = renderToStaticMarkup(<CardView record={quickCard} fresh={false} bare />);
    expect(quickOpenHtml).toContain("hc-quick-choices");
    expect(quickOpenHtml).toContain('<button type="button" class="hob-btn"');

    const quickDoneHtml = renderToStaticMarkup(
      <CardView
        record={{
          ...quickCard,
          status: "done",
          result: { action: { tag: "select_static", name: "place", option: "面馆" }, fields: { place: "面馆" }, values: { place: "面馆" } },
        }}
        fresh={false}
        bare
      />,
    );
    expect(quickDoneHtml).toContain("已提交");
    expect(quickDoneHtml).toMatch(/class="hob-btn hc-btn-chosen"[^>]*disabled=""[^>]*>.*?面馆<\/button>/);
  });

  it("427-3：卡片内 Markdown 混排时非 https 图片不渲染 img，自闭合与成对徽标同时画出", () => {
    const reply = [
      '<card title="混排检查">',
      "![示例](http://example.org/p.png)",
      "",
      '<badge text="甲"/> 和 <badge>乙</badge>',
      "",
      '状态 <badge tone="success" text="丙"/> 和 <badge tone="danger">丁</badge>',
      "</card>",
    ].join("\n");
    const parsed = parseReply(reply);
    const seg = parsed.segments.find((s) => s.type === "card");
    expect(seg?.type).toBe("card");
    if (!seg || seg.type !== "card") return;
    const html = renderToStaticMarkup(
      <CardView
        record={{ id: "c-mix", owner: { type: "assistant", assistantId: "hob" }, card: seg.card, status: "open", createdAt: "2026-01-01T00:00:00Z" }}
        fresh={false}
        bare
        readOnly
      />,
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("示例");
    expect(html).toContain('<span class="hc-badge hc-badge-neutral">甲</span> 和 <span class="hc-badge hc-badge-neutral">乙</span>');
    expect(html).toContain('<span class="hc-badge hc-badge-success">丙</span> 和 <span class="hc-badge hc-badge-danger">丁</span>');
  });

  it("文字里带徽标或计算结果时，列表还是列表", () => {
    const seg = parseReply('<card title="检查">\n<slider name="n" label="人数" min="1" max="9" default="4" />\n- 结果：<badge tone="success">正常</badge>\n- 总价：**{n * 120}** 元\n</card>').segments[0];
    if (seg?.type !== "card") throw new Error("应该是一张卡片");
    const html = renderToStaticMarkup(<CardView record={{ id: "c-list", owner: { type: "assistant", assistantId: "hob" }, card: seg.card, status: "open", createdAt: "2026-01-01T00:00:00Z" }} fresh={false} />);
    expect(html).toContain('<li>结果：<span class="hc-badge hc-badge-success">正常</span></li>');
    expect(html).toContain("<li>总价：<strong>480</strong> 元</li>");
  });

  it("473：SIU 0.4.3 图标覆盖（spark/search 走 Hob、tag 走 SIU）、别名归一与未知图标圆点占位", () => {
    const reply = [
      '<card title="图标核对">',
      '<stats>',
      '<stat label="响应" value="18ms" icon="mystery-metric" />',
      '<stat label="标签" value="12" icon="tag" />',
      '</stats>',
      '<item icon="spark" title="亮点" />',
      '<item icon="search" title="检索" />',
      '<item icon="tag" title="分类" />',
      '<item icon="apps" title="应用层" />',
      '<item icon="fa-info-circle" title="说明" />',
      '<item icon="madeup-glyph" title="未知图标" />',
      "</card>",
    ].join("\n");
    const parsed = parseReply(reply);
    const seg = parsed.segments.find((s) => s.type === "card");
    expect(seg?.type).toBe("card");
    if (!seg || seg.type !== "card") return;
    const html = renderToStaticMarkup(
      <CardView
        record={{ id: "c-icons-473", owner: { type: "assistant", assistantId: "hob" }, card: seg.card, status: "open", createdAt: "2026-01-01T00:00:00Z" }}
        fresh={false}
        bare
        readOnly
      />,
    );
    // Hob 自带 spark / search 覆盖同名图标
    expect(html).toContain('M11 3.5l1.8 4.9 4.9 1.8');
    expect(html).toContain('m20 20-3.5-3.5');
    // Hob 没有 tag，回退到 SIU 自带 tag 图标
    expect(html).toContain('M12 3.5H5.5a2 2 0 0 0-2 2V12');
    // 别名 apps -> layers、fa-info-circle -> info
    expect(html).toContain('M12 3 20.5 7.5 12 12 3.5 7.5Z');
    expect(html).toContain('M12 11v5M12 7.9h.01');
    // 未知图标在 stat 和 item 上都画中性小圆点占位，不丢整张卡
    expect(html.match(/hc-icon-fallback/g)).toHaveLength(2);
  });
});
