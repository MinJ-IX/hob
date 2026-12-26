import { describe, expect, it, vi } from "vitest";
import { Marked } from "marked";
import { hasCode, hasMath, isHighlightLoaded, loadHighlight, loadMath, renderInlineMarkdown, renderMarkdown, splitTables } from "../src/markdown.ts";

describe("renderMarkdown", () => {
  it("公式异步加载后渲染，代码和钱数不受影响", async () => {
    expect(hasMath("$5 和 $10，以及 `$x$`" )).toBe(false);
    expect(hasMath("$x^2$")).toBe(true);
    await loadMath();
    for (const input of ["$x^2$", "$$x^2$$", "\\(x^2\\)", "\\[x^2\\]"]) {
      expect(renderMarkdown(input)).toContain('class="katex');
    }
    expect(renderMarkdown("$5 和 $10")).toContain("$5 和 $10");
    expect(renderMarkdown("`$x$`\n\n```\n$x$\n```")).not.toContain('class="katex');
    expect(renderMarkdown("$\\notacommand$ ")).toContain("$\\notacommand$");
    expect(renderMarkdown("$\\href{javascript:alert(1)}{bad}$")).not.toContain("<a ");
  });

  it("模板变量、Shell 变量、金额和裸中文不误匹配为行内公式", async () => {
    await loadMath();
    const repro = "删掉了「，是『${name}』指定的现成目录」，改为：工作目录：${job.cwd}：你的命令默认在这里运行，改动直接落在这里。任务自己的目录是 ${ownDir}：要另拉一份代码隔离着执行。";
    expect(hasMath(repro)).toBe(false);
    const reproHtml = renderMarkdown(repro);
    expect(reproHtml).not.toContain('class="katex');
    expect(reproHtml).toContain("${name}");
    expect(reproHtml).toContain("${job.cwd}");
    expect(reproHtml).toContain("${ownDir}");

    const nonMathCases = [
      "${a} 和 ${b}",
      "${a}和${b}",
      "${a}/${b}",
      "$HOME 到 $PATH",
      "$HOME到$PATH",
      "$HOME 和 $PATH",
      "$HOME/$PATH",
      "$10 到 $20",
      "$10到$20",
      "foo$bar$baz",
      "正则 /^foo$/ 和 /^bar$/",
      "价格 $10（原价 $20）",
      "变量以$开头，这里用$符号",
    ];
    for (const input of nonMathCases) {
      expect(hasMath(input), input).toBe(false);
      const html = renderMarkdown(input);
      expect(html, input).not.toContain('class="katex');
      expect(html, input).toContain(input);
    }

    // 模板变量与合法公式同段出现：前者原样保留，后者正常渲染
    const mixed = "目录是 ${job.cwd}，公式是 $\\alpha + \\beta$；还有 ${a}:$\\gamma$";
    expect(hasMath(mixed)).toBe(true);
    const mixedHtml = renderMarkdown(mixed);
    expect(mixedHtml).toContain("${job.cwd}");
    expect(mixedHtml).toContain("${a}:");
    expect(mixedHtml).toContain('class="katex');
  });

  it("合法单字符、中文 \\text 命令和块级公式继续正常渲染", async () => {
    await loadMath();
    const validCases = [
      "$x$",
      "$E=mc^2$",
      "$x + y$",
      "$x_1 + y_1$",
      "$\\alpha + \\beta$",
      "$\\frac{a}{b}$",
      "$a + \\text{中文}$",
      "$\\text{总价} = n \\times p$",
      "$\\mathrm{速度} = \\frac{\\text{路程}}{\\text{时间}}$",
      "令$x=1$时",
      "$a$和$b$",
      "${x}^2$",
      "CO$_2$",
      "面积 100 m$^2$",
      "转 90$^\\circ$",
      "$利润 = 收入 - 成本$",
      "$v = \\frac{路程}{时间}$",
      "\\(a+b\\)",
      "$$x^2$$",
    ];
    for (const input of validCases) {
      expect(hasMath(input), input).toBe(true);
      expect(renderMarkdown(input), input).toContain('class="katex');
    }
  });

  it("代码块显示语言和复制按钮且保留代码原文", () => {
    const result = renderMarkdown('```js\nconst x = "<&";\n```');
    expect(result).toContain('class="code-copy"');
    expect(result).toContain('<div class="code-head">js</div>');
    expect(result).toContain('const x = &quot;&lt;&amp;&quot;;');
    // 没写语言就不出语言那一行，复制按钮照样有
    const bare = renderMarkdown("```\nls\n```");
    expect(bare).not.toContain("code-head");
    expect(bare).toContain('class="code-copy"');
  });
  it("行内代码和代码块里的引号、尖括号原样显示，不双重转义", () => {
    expect(renderMarkdown('看 `sprite: "wifi"` 这段')).toContain('<code>sprite: &quot;wifi&quot;</code>');
    expect(renderMarkdown('看 `sprite: "wifi"` 这段')).not.toContain("&amp;quot;");
    expect(renderMarkdown("比较 `a < b && c > d`")).toContain("<code>a &lt; b &amp;&amp; c &gt; d</code>");
    const block = renderMarkdown('```\n<a href="x">y</a>\n```');
    expect(block).toContain("&lt;a href=&quot;x&quot;&gt;y&lt;/a&gt;");
    expect(block).not.toContain("&amp;");
    // 正文里的引号被 marked 转义成实体（浏览器里照原样显示），但不能被转义两次
    const plain = renderMarkdown("正文里写 \"引号\" 和 '单引号'");
    expect(plain).toContain("&quot;引号&quot;");
    expect(plain).not.toContain("&amp;");
  });

  it("原始 HTML 不生效，一律当文本输出", () => {
    const script = renderMarkdown("hello <script>alert(1)</script>");
    expect(script).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(script).not.toContain("<script>");
    expect(renderMarkdown("<b>粗体</b>")).toContain("&lt;b&gt;粗体&lt;/b&gt;");
    expect(renderMarkdown("<b>粗体</b>")).not.toContain("<b>");
    expect(renderMarkdown('<img src=x onerror="alert(1)">')).not.toContain("<img");
  });

  it("行内写的 <badge> 画成徽标、跟着文字排；没配对的、代码里的当文字", () => {
    const list = renderMarkdown("- 血常规：<badge tone=\"success\">正常</badge>\n- 牙结石：<badge>轻度</badge>");
    expect(list).toContain('<li>血常规：<span class="hc-badge hc-badge-success">正常</span></li>');
    expect(list).toContain('<span class="hc-badge hc-badge-neutral">轻度</span>');
    expect(renderMarkdown('<badge tone="info">进行中</badge>')).toContain('class="hc-badge hc-badge-active"');
    expect(renderMarkdown('<badge tone="neon">待定</badge>')).toContain('class="hc-badge hc-badge-neutral"');
    expect(renderMarkdown('状态 <badge tone="warning" text="下月到期" /> 正常')).toContain('<span class="hc-badge hc-badge-warning">下月到期</span>');
    // 写坏了（没配对）和代码里的照旧当文字
    expect(renderMarkdown('<badge tone="success">正常')).toContain("&lt;badge tone=&quot;success&quot;&gt;正常");
    expect(renderMarkdown("`<badge>正常</badge>`")).toContain("&lt;badge&gt;正常&lt;/badge&gt;");
    expect(renderMarkdown("```\n<badge>正常</badge>\n```")).not.toContain("hc-badge");
  });

  it("链接仍然生成，并且新窗口打开", () => {
    const html = renderMarkdown("[点这里](http://a.b/c)");
    expect(html).toContain('<a target="_blank" rel="noreferrer" href="http://a.b/c">点这里</a>');
  });

  it("服务器上的文件路径链接标成文件链接，不当网页新开", () => {
    expect(renderMarkdown("[报告.md](/srv/data/work/报告.md)")).toMatch(/<a class="file-link" href="\/srv\/data\/work\/[^"]+">报告.md<\/a>/);
    expect(renderMarkdown("[x](/api/files?path=a)")).toContain('target="_blank"');
  });

  it("javascript: 这类链接不生成可点的地址", () => {
    for (const bad of ["[x](javascript:alert(1))", "[x](  JaVaScRiPt:alert(1))", "[x](data:text/html,hi)"]) {
      const html = renderMarkdown(bad);
      expect(html).not.toMatch(/href=/i);
      expect(html).toContain("<a>x</a>");
    }
    expect(renderMarkdown("[信](mailto:a@b.c)")).toContain('href="mailto:a@b.c"');
  });
  it("中文标点紧挨 ** 时照样加粗（marked 15 在这里漏掉，原样显示两个星号）", () => {
    const reply = renderMarkdown("好的，**目前稳定可用的是 `node-a`、`node b`、`node c` 这三个。** `backup` 也有成功记录");
    expect(reply).toContain("<strong>目前稳定可用的是 <code>node-a</code>、<code>node b</code>、<code>node c</code> 这三个。</strong>");
    expect(renderMarkdown("- 结果：**明确 token 被拒**（401）")).toContain("<strong>明确 token 被拒</strong>");
    expect(renderMarkdown("**两层架构。**Router 长期在线")).toContain("<strong>两层架构。</strong>");
  });

  it("表格从回复里切出来单独成卡片，前后文字各成一段；代码块里的 | 不算", () => {
    const parts = splitTables("看这张：\n\n| 方式 | 适合 |\n| --- | --- |\n| 聊天 | 简单 |\n\n还有别的。");
    expect(parts.map((p) => p.table)).toEqual([false, true, false]);
    expect(parts[1].md).toContain("| 聊天 | 简单 |");
    expect(splitTables("```\n| a | b |\n| - | - |\n```").map((p) => p.table)).toEqual([false]);
    expect(splitTables("没有表格")).toEqual([{ table: false, md: "没有表格" }]);
  });

  it("renderInlineMarkdown 渲染行内格式与链接且不包外层段落、不留原始 HTML", () => {
    const html = renderInlineMarkdown("重点看 **体积变化**、`v4.0` 和 [指南](https://example.org/guide) <b>raw</b>");
    expect(html).toBe('重点看 <strong>体积变化</strong>、<code>v4.0</code> 和 <a target="_blank" rel="noreferrer" href="https://example.org/guide">指南</a> &lt;b&gt;raw&lt;/b&gt;');
    expect(html).not.toContain("<p>");
    expect(renderInlineMarkdown("1. 不把序号当成有序列表")).toBe("1. 不把序号当成有序列表");
  });

  it("代码块按需加载高亮：带语言的出高亮标记，不带语言的保持原样，未知语言不报错", async () => {
    expect(hasCode("```\nls\n```")).toBe(false);
    expect(hasCode("行内 `const x = 1` 不算")).toBe(false);
    expect(hasCode("```ts\nconst x = 1;\n```")).toBe(true);
    expect(hasCode("  ~~~bash\necho ok\n  ~~~")).toBe(true);

    // 加载前同步渲染不带 hljs 高亮
    expect(isHighlightLoaded()).toBe(false);
    expect(renderMarkdown("```ts\nconst x = 1;\n```")).not.toContain('class="hljs"');

    await loadHighlight();
    expect(isHighlightLoaded()).toBe(true);

    const tsHtml = renderMarkdown('```ts\n// note\nexport const n: number = 42;\n```');
    expect(tsHtml).toContain('<div class="code-head">ts</div>');
    expect(tsHtml).toContain('<code class="hljs">');
    expect(tsHtml).toContain('class="hljs-keyword"');
    expect(tsHtml).toContain('class="hljs-comment"');
    expect(tsHtml).toContain('class="hljs-number"');

    const jsonHtml = renderMarkdown('```json\n{"ok": true, "port": 8080}\n```');
    expect(jsonHtml).toContain('<code class="hljs">');
    expect(jsonHtml).toContain('class="hljs-attr"');

    const diffHtml = renderMarkdown("```diff\n-old\n+new\n```");
    expect(diffHtml).toContain('<code class="hljs">');
    expect(diffHtml).toContain('class="hljs-deletion"');
    expect(diffHtml).toContain('class="hljs-addition"');

    const bashHtml = renderMarkdown('```bash\nexport PORT=8080\necho "ok"\n```');
    expect(bashHtml).toContain('<code class="hljs">');
    expect(bashHtml).toContain('class="hljs-built_in"');

    // 不带语言的代码块不猜语言，不变成 hljs
    const bareHtml = renderMarkdown("```\nconst x = 1;\n```");
    expect(bareHtml).not.toContain("code-head");
    expect(bareHtml).not.toContain('class="hljs"');
    expect(bareHtml).not.toContain("hljs-");
    expect(bareHtml).toContain("<code>const x = 1;\n</code>");

    // 未知语言不报错，保留头部标签与转义原文
    const unknownHtml = renderMarkdown('```mysterylang\n<tag attr="v">\n```');
    expect(unknownHtml).toContain('<div class="code-head">mysterylang</div>');
    expect(unknownHtml).not.toContain('class="hljs"');
    expect(unknownHtml).not.toContain("hljs-");
    expect(unknownHtml).toContain("&lt;tag attr=&quot;v&quot;&gt;");

    // 群聊 @点名不破坏高亮标签里的内容
    const mentioned = renderMarkdown("看 @Alice 的片段：\n\n```ts\nconst user = '@Alice';\n```", ["Alice"]);
    expect(mentioned).toContain('<span class="at">@Alice</span>');
    expect(mentioned).toContain('<code class="hljs">');
    expect(mentioned.split("<pre>")[1]).not.toContain('class="at"');
  });

  it("hasMath 对没有公式定界符的长文本不调用 lexer，有公式的照常判对", () => {
    const lexer = vi.spyOn(Marked.prototype, "lexer");
    try {
      const longPlain = ("这是一段很长的流式回复正文，包含 **加粗**、`行内代码` 和列表。\n- 项目一\n- 项目二\n").repeat(80);
      expect(hasMath(longPlain)).toBe(false);
      expect(lexer).not.toHaveBeenCalled();

      expect(hasMath("普通句子里有括号 (a+b) 和方括号 [c]，没有公式")).toBe(false);
      expect(lexer).not.toHaveBeenCalled();

      expect(hasMath("公式是 $a^2 + b^2 = c^2$")).toBe(true);
      expect(hasMath("块公式：$$\\int_0^1 x\\,dx$$")).toBe(true);
      expect(hasMath("行内括号公式 \\(E = mc^2\\)")).toBe(true);
      expect(hasMath("\\[x + y = z\\]")).toBe(true);
      expect(hasMath("价格 $10 和 $20，不是公式")).toBe(false);
      expect(lexer).toHaveBeenCalled();
    } finally {
      lexer.mockRestore();
    }
  });

  it("427-3：图片只放 https://，不合规地址显示成转义文字，原有链接与 HTML 转义保留", () => {
    // 合法 https 图片正常出 <img>
    expect(renderMarkdown("![架构图](https://example.org/arch.png)")).toContain('<img src="https://example.org/arch.png" alt="架构图">');
    expect(renderInlineMarkdown("看 ![图标](https://example.org/i.png)")).toContain('<img src="https://example.org/i.png" alt="图标">');

    // http / javascript / data / 相对路径都不出 <img>，输出转义后的原文
    for (const bad of [
      "![示例](http://example.org/p.png)",
      "![<b>恶</b>](http://example.org/p.png)",
      "![脚本](javascript:alert(1))",
      "![数据](data:image/svg+xml,<svg/>)",
      "![本地](/local/a.png)",
    ]) {
      const block = renderMarkdown(bad);
      const inline = renderInlineMarkdown(bad);
      expect(block, bad).not.toContain("<img");
      expect(inline, bad).not.toContain("<img");
      expect(block, bad).not.toContain("<b>");
      expect(block, bad).not.toContain("<svg");
    }
    expect(renderMarkdown("![示例](http://example.org/p.png)")).toContain("![示例](http://example.org/p.png)");
    expect(renderMarkdown("![<b>图</b>](http://example.org/p.png)")).toContain("&lt;b&gt;图&lt;/b&gt;");

    // 原有 HTML 转义和链接协议检查保留
    const linkAndHtml = renderMarkdown('<img src="x" onerror="alert(1)"> [坏链](javascript:alert(1)) [好链](https://example.org)');
    expect(linkAndHtml).not.toContain("<img");
    expect(linkAndHtml).toContain("&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;");
    expect(linkAndHtml).not.toContain('href="javascript:');
    expect(linkAndHtml).toContain('href="https://example.org"');
  });

  it("427-3：徽标先认自闭合，成对规则不吃自闭合开头；行首、行中与列表均正常渲染", () => {
    // 行首混写
    const startLine = renderMarkdown('<badge text="甲"/> 和 <badge>乙</badge>');
    expect(startLine).toContain('<span class="hc-badge hc-badge-neutral">甲</span> 和 <span class="hc-badge hc-badge-neutral">乙</span>');
    // 行中混写
    const midLine = renderMarkdown('状态 <badge tone="success" text="甲"/> 和 <badge tone="warning">乙</badge>');
    expect(midLine).toContain('状态 <span class="hc-badge hc-badge-success">甲</span> 和 <span class="hc-badge hc-badge-warning">乙</span>');
    // 独占一行的自闭合徽标（不被 HTML 块吞掉）与后续段落
    const standalone = renderMarkdown('<badge tone="active" text="甲"/>\n\n<badge>乙</badge>');
    expect(standalone).toContain('<span class="hc-badge hc-badge-active">甲</span>');
    expect(standalone).toContain('<span class="hc-badge hc-badge-neutral">乙</span>');
    expect(standalone).not.toContain("&lt;badge");
    // 行内渲染器一致
    expect(renderInlineMarkdown('<badge text="甲"/> 和 <badge>乙</badge>')).toBe(
      '<span class="hc-badge hc-badge-neutral">甲</span> 和 <span class="hc-badge hc-badge-neutral">乙</span>',
    );
    // 缺文字的自闭合不吞掉后面的成对徽标
    const emptySelf = renderMarkdown('<badge/> 和 <badge>乙</badge>');
    expect(emptySelf).toContain("&lt;badge/&gt;");
    expect(emptySelf).toContain('<span class="hc-badge hc-badge-neutral">乙</span>');
    // 徽标内部 HTML 转义、未知 tone 回退 neutral
    const safe = renderMarkdown('<badge tone="nope"><b>粗体</b></badge> <badge tone="weird" text="<i>斜体</i>"/>');
    expect(safe).toContain('<span class="hc-badge hc-badge-neutral">&lt;b&gt;粗体&lt;/b&gt;</span>');
    expect(safe).toContain('<span class="hc-badge hc-badge-neutral">&lt;i&gt;斜体&lt;/i&gt;</span>');
    expect(safe).not.toContain("<b>");
    expect(safe).not.toContain("<i>");
  });

  it("写完的图示在哪一层都留出画图的位置，没写完的和别的语言照旧是代码", () => {
    const fence = (indent: string, end = "```") => ["```mermaid", 'flowchart LR', '  A["<b>"] --> B', end].map((line) => indent + line).join("\n");
    for (const input of [fence(""), `- 甲\n\n${fence("  ")}`, fence("> ")]) {
      const html = renderMarkdown(input);
      expect(html).toContain('<div class="md-diagram" data-source="flowchart LR\n  A[&quot;&lt;b&gt;&quot;] --&gt; B">');
      expect(html).not.toContain("<b>");
    }
    expect(renderMarkdown(fence("", ""))).not.toContain("md-diagram");
    expect(renderMarkdown("```js\nlet a;\n```")).not.toContain("md-diagram");
  });

  it("脚注、换行和上下标照写的意思显示，别的标签和没有正文的脚注照原样", () => {
    const html = renderMarkdown("先看乙[^b]，再看甲[^a]，正则 [^x]。\n\n[^a]: 甲的出处\n[^b]: https://example.com\n\nH<sub>2</sub>O<br>换行 <b onclick=x>不认</b> <sub onclick=x>");
    expect(html).toContain("先看乙<sup>1</sup>，再看甲<sup>2</sup>，正则 [^x]。");
    expect(html).toContain("<p><sup>2</sup> 甲的出处</p>");
    expect(html).toMatch(/<p><sup>1<\/sup> <a [^>]*href="https:\/\/example\.com"/);
    expect(html).toContain("H<sub>2</sub>O<br>换行 &lt;b onclick=x&gt;不认&lt;/b&gt; &lt;sub onclick=x&gt;");
    // 编号不带到下一段
    expect(renderMarkdown("丙[^c]\n\n[^c]: 丙")).toContain("丙<sup>1</sup>");
    expect(renderMarkdown("又见 [^c]")).toContain("[^c]");
  });

  it("有序列表从写的数字开始", () => {
    expect(renderMarkdown("5. 五\n6. 六")).toContain('<ol start="5" style="counter-reset:n 4">');
    expect(renderMarkdown("1. 一")).toContain("<ol>");
  });
});
