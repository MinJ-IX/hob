import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describePage, pageInfo, windows } from "../src/desktop-browser-observe.ts";
import { captureTargetBinding, verifyTargetConsistency } from "../src/login-flow.ts";
import { passwordTargets } from "../src/new-password.ts";

const executablePath = process.env.HOB_TEST_CHROME ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
describe.skipIf(!executablePath)("login form structure in Chrome", () => {
  let browser: Browser, page: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath, headless:true, args:["--no-sandbox"] });
    page = await browser.newPage();
    await page.context().route("**/*", r => r.fulfill({contentType:"text/html",body:"<main></main>"}));
    await page.goto("https://paper.example/private/secretpath?code=sample#private");
  });
  afterAll(async () => { await browser?.close(); });

  it.each([
    '<input autocomplete="new-password" type="password">',
    '<input type="password"><input type="password">',
    '<input type="search">',
    '<input type="radio"><input type="password">',
    '<input type="file"><input type="password">',
    '<select><option>a</option></select><input type="password">',
    '<textarea></textarea><input type="password">',
    '<input type="text" autocomplete="current-password">',
    '<input><input>',
  ])("declines unsafe or ambiguous input %s", async fields => {
    await page.setContent(`<form method="post">${fields}<button>Continue</button></form>`);
    const info = await pageInfo(page);
    expect(info.blocked).toBeTruthy();
    if (fields.includes('type="text"')) expect(info.passwordIndex).toBeUndefined();
  });

  it("ignores checkbox and hidden/button auxiliary controls without blocking credential fill", async () => {
    await page.setContent('<form method="post"><input type="hidden" name="csrf" value="tok"><input type="email"><input type="password"><input type="checkbox" checked><button type="submit">Continue</button></form>');
    const info = await pageInfo(page);
    expect(info.blocked).toBeUndefined();
    expect(info.submitMode).toBe("native");
    expect(info.usernameIndex).toBe(1);
    expect(info.passwordIndex).toBe(2);
    expect(info.selected?.account).toBeUndefined();
    const state = describePage(info);
    expect(state).not.toContain("tok");
    expect(state).toContain('"hasForm":true');
    expect(state).toContain('"submitMode":"native"');
  });

  it("allows SPA forms without method, novalidate forms, and formless divs in assistant submitMode", async () => {
    // 1. SPA <form> without method attribute + checkbox + button[type=button]
    await page.setContent('<form><input type="email"><input type="password"><input type="checkbox" id="keep" checked><button type="button">Sign in</button></form>');
    const spaBtn = await pageInfo(page);
    expect(spaBtn.blocked).toBeUndefined();
    expect(spaBtn.submitMode).toBe("assistant");
    expect(spaBtn.selected?.hasForm).toBe(true);
    expect(spaBtn.selected?.nativeSubmitSafe).toBe(false);
    expect(spaBtn.usernameIndex).toBe(0);
    expect(spaBtn.passwordIndex).toBe(1);
    expect(JSON.parse(describePage(spaBtn))).toMatchObject({
      status: "observed",
      submitMode: "assistant",
      forms: [expect.objectContaining({ hasForm: true, nativeSubmitSafe: false, submitMode: "assistant" })],
    });

    // 2. SPA <form> without method attribute + button[type=submit]
    await page.setContent('<form><input type="email"><input type="password"><input type="checkbox"><button type="submit">Sign in</button></form>');
    const spaSubmit = await pageInfo(page);
    expect(spaSubmit.blocked).toBeUndefined();
    expect(spaSubmit.submitMode).toBe("assistant");

    // 3. No <form> at all: <div> login region with custom button
    await page.setContent('<div><input type="email"><input type="password"><button type="button">Continue</button></div>');
    const formless = await pageInfo(page);
    expect(formless.blocked).toBeUndefined();
    expect(formless.submitMode).toBe("assistant");
    expect(formless.selected?.hasForm).toBe(false);
    expect(formless.selected?.nativeSubmitSafe).toBe(false);
    expect(formless.usernameIndex).toBe(0);
    expect(formless.passwordIndex).toBe(1);
    expect(JSON.parse(describePage(formless))).toMatchObject({
      status: "observed",
      submitMode: "assistant",
      forms: [expect.objectContaining({ hasForm: false, nativeSubmitSafe: false, submitMode: "assistant" })],
    });

    // 4. <form method="post" novalidate>
    await page.setContent('<form method="post" novalidate><input type="email"><input type="password"><button type="submit">Log in</button></form>');
    const novalidate = await pageInfo(page);
    expect(novalidate.blocked).toBeUndefined();
    expect(novalidate.submitMode).toBe("assistant");
    expect(novalidate.selected?.hasForm).toBe(true);
    expect(novalidate.selected?.nativeSubmitSafe).toBe(false);

    // 5. <form method="post"> with single <button formnovalidate>
    await page.setContent('<form method="post"><input type="email"><input type="password"><button type="submit" formnovalidate>Log in</button></form>');
    const formNoVal = await pageInfo(page);
    expect(formNoVal.blocked).toBeUndefined();
    expect(formNoVal.submitMode).toBe("assistant");
  });

  it("ignores checkbox-only forms and unsafe search forms when selecting the unique SPA login region", async () => {
    await page.setContent(`
      <form role="search"><input type="search"></form>
      <form><input type="checkbox" checked><button type="button">Accept</button></form>
      <div><input type="email"><input type="password"><button type="button">Enter</button></div>
    `);
    const info = await pageInfo(page);
    expect(info.blocked).toBeUndefined();
    expect(info.submitMode).toBe("assistant");
    expect(info.selected?.hasForm).toBe(false);
    expect(info.usernameIndex).toBe(2);
    expect(info.passwordIndex).toBe(3);
  });

  it("prefers a unique recognized credential container over unrelated generic text inputs", async () => {
    await page.setContent(`
      <input type="text" placeholder="Filter">
      <form method="post"><input type="email"><input type="password"><button type="submit">Log in</button></form>
    `);
    const info = await pageInfo(page);
    expect(info.blocked).toBeUndefined();
    expect(info.selected?.hasForm).toBe(true);
    expect(info.submitMode).toBe("native");
    expect(info.usernameIndex).toBe(1);
    expect(info.passwordIndex).toBe(2);

    // Two recognized credential forms still require explicit form selection
    await page.setContent(`
      <form><input type="email"><input type="password"><button type="button">A</button></form>
      <form method="post"><input type="email"><input type="password"><button type="submit">B</button></form>
    `);
    const two = await pageInfo(page);
    expect(two.blocked).toBe("select_form");
    expect(two.submitMode).toBeUndefined();
  });

  it("strictly rejects explicit unsafe form destinations, search containers, and formless select/textarea/search", async () => {
    // Explicit method="get"
    await page.setContent('<form method="get"><input type="email"><input type="password"><button type="submit">Go</button></form>');
    expect((await pageInfo(page)).blocked).toBe("unsafe_form");

    // Cross-origin action
    await page.setContent('<form method="post" action="https://other.example/login"><input type="password"><button type="submit">Go</button></form>');
    expect((await pageInfo(page)).blocked).toBe("unsafe_form");

    // Non-_self target
    await page.setContent('<form method="post" target="_blank"><input type="password"><button type="submit">Go</button></form>');
    expect((await pageInfo(page)).blocked).toBe("unsafe_form");

    // [role=search] wrapping login-like input
    await page.setContent('<div role="search"><input type="email"><input type="password"></div>');
    expect((await pageInfo(page)).blocked).toBe("unsafe_form");

    // Formless select / textarea / search sharing null container
    for (const extra of ['<select><option>x</option></select>', '<textarea></textarea>', '<input type="search">']) {
      await page.setContent(`<div>${extra}<input type="email"><input type="password"></div>`);
      expect((await pageInfo(page)).blocked).toBe("unsafe_form");
    }

    // Single submitter with explicit cross-origin formaction or explicit formmethod="get"
    await page.setContent('<form method="post"><input type="password"><button type="submit" formaction="https://other.example/login">Go</button></form>');
    expect((await pageInfo(page)).blocked).toBe("unsafe_submitter");
    await page.setContent('<form method="post"><input type="password"><button type="submit" formmethod="get">Go</button></form>');
    expect((await pageInfo(page)).blocked).toBe("unsafe_submitter");
    await page.setContent('<form method="post"><input type="password"><button type="submit" formtarget="_blank">Go</button></form>');
    expect((await pageInfo(page)).blocked).toBe("unsafe_submitter");
  });

  it("respects fillOnly selection by switching submitMode to assistant without blocking", async () => {
    await page.setContent('<form method="post"><input type="email"><input type="password"><button>A</button><button>B</button></form>');
    expect((await pageInfo(page)).blocked).toBe("select_submitter");
    const fillOnly = await pageInfo(page, { fillOnly: true });
    expect(fillOnly.blocked).toBeUndefined();
    expect(fillOnly.submitMode).toBe("assistant");
  });

  it("binds a unique unmarked field to this form and document", async () => {
    await page.setContent('<form method="post"><input><button>Weiter</button></form>');
    const first = await pageInfo(page);
    const ref = first.inputs[0]!.ref;
    expect(first.blocked).toBe("unknown_field");
    expect(await pageInfo(page,{usernameField:ref})).toMatchObject({usernameIndex:0});
    expect(await pageInfo(page,{codeField:ref})).toMatchObject({otpIndex:0});
    await page.setContent('<form method="post"><input><button>Weiter</button></form>');
    expect((await pageInfo(page,{codeField:ref})).blocked).toBe("field_changed");
  });

  it("binds submitter overrides and detects a replacement before filling", async () => {
    await page.setContent(`<form method="post"><input type="password"><button>進む</button><button formaction="https://other.example/">Weiter</button></form>`);
    const first = await pageInfo(page);
    expect(first.blocked).toBe("select_submitter");
    const [good,bad] = first.selected!.submitters;
    expect((await pageInfo(page,{submitter:bad!.ref})).blocked).toBe("unsafe_submitter");
    const safe = await pageInfo(page,{submitter:good!.ref});
    expect(safe.blocked).toBeUndefined();
    const {binding} = await captureTargetBinding(page,safe);
    await page.locator("button").first().evaluate(b=>b.setAttribute("formmethod","get"));
    const changed = await pageInfo(page,{submitter:good!.ref});
    expect(changed.blocked).toBe("unsafe_submitter");
    const live = await captureTargetBinding(page,changed);
    expect(()=>verifyTargetConsistency({expectedBinding:binding,live})).toThrow();
  });

  it("blocks explicitly unsafe submitters even on non-native forms or fillOnly", async () => {
    await page.setContent(`<form><input type="password"><button type="submit" formaction="https://other.example/steal">Login</button></form>`);
    expect((await pageInfo(page)).blocked).toBe("unsafe_submitter");
    expect((await pageInfo(page, { fillOnly: true })).blocked).toBe("unsafe_submitter");
    await page.setContent(`<form novalidate method="post"><input type="password"><button type="submit" formmethod="get">Login</button></form>`);
    expect((await pageInfo(page)).blocked).toBe("unsafe_submitter");
    await page.setContent(`<form method="post"><input type="password"><button type="submit" formtarget="_blank">Login</button></form>`);
    expect((await pageInfo(page, { fillOnly: true })).blocked).toBe("unsafe_submitter");
  });

  it("shows form owners, origins and actual opener without addresses, body, or values", async () => {
    await page.setContent(`<form method="post" action="/private/secretpath"><input type="password" value="unseen"><button>Go</button></form><form method="post"><input type="email" value="private@example.org"><button>進む</button></form>`);
    const info = await pageInfo(page);
    expect(info.blocked).toBe("select_form");
    expect((await pageInfo(page,{form:info.forms![1]!.ref})).usernameIndex).toBe(1);
    const [child] = await Promise.all([page.waitForEvent("popup"),page.evaluate(()=>{ window.open("https://auth.example/secretpath?code=sample"); })]);
    info.windows = await windows(page);
    expect(info.windows[1]?.opener).toBe(1);
    const state = describePage(info);
    expect(state).toContain("https://paper.example");
    expect(state).not.toMatch(/unseen|secretpath|sample|private@example|#private/);
    await child.close();
  });

  it("selects main-document signup password form over username-only subdomain iframe in new-password mode while login keeps it unsafe", async () => {
    const context = page.context();
    const handler = (route: any) => {
      const reqUrl = route.request().url();
      if (reqUrl.startsWith("https://sub.paper.example/")) {
        return route.fulfill({
          contentType: "text/html",
          body: '<form method="post"><input type="email" autocomplete="username" value="user@paper.example"><button type="submit">Check</button></form>',
        });
      }
      if (reqUrl.startsWith("https://paper.example/signup")) {
        return route.fulfill({
          contentType: "text/html",
          body: `
            <iframe src="https://sub.paper.example/verify-user"></iframe>
            <form method="post">
              <input type="password" autocomplete="new-password" name="pw">
              <input type="password" autocomplete="new-password" name="confirm">
              <button type="submit">Create account</button>
            </form>
          `,
        });
      }
      return route.fulfill({ contentType: "text/html", body: "<main></main>" });
    };
    await context.route("**/*", handler);
    try {
      await page.goto("https://paper.example/signup", { waitUntil: "networkidle" });
      await page.frameLocator("iframe").locator('input[type="email"]').waitFor();

      const npInfo = await pageInfo(page, {}, { purpose: "new-password" });
      expect(npInfo.blocked).toBeUndefined();
      expect(npInfo.url).toBe("https://paper.example/signup");
      expect(npInfo.frameUrl).toBe("https://paper.example/signup");
      expect(npInfo.selected?.frame).toBe(0);
      expect(npInfo.usernameIndex).toBeUndefined();
      expect(npInfo.inputs.filter((f) => f.type === "password")).toHaveLength(2);
      expect(passwordTargets(npInfo, "register")).toEqual([0, 1]);

      // 对照：login 模式绝不会选中主文档的注册表单，仍判定注册表单 unsafe
      const loginInfo = await pageInfo(page, {}, { purpose: "login" });
      const mainSignupForm = loginInfo.forms?.find((f) => f.frame === 0);
      expect(mainSignupForm?.unsafe).toBe(true);
      expect(loginInfo.selected?.frame).not.toBe(0);
    } finally {
      await context.unroute("**/*", handler);
      await page.goto("https://paper.example/private/secretpath?code=sample#private");
    }
  });

  it("selects signup form alongside newsletter/search forms and handles 3-field change-password forms", async () => {
    // 主文档注册表单 + 订阅/搜索表单
    await page.setContent(`
      <form role="search" action="/search"><input type="search" name="q"><button type="submit">Search</button></form>
      <form method="post" action="/newsletter"><input type="email" name="sub"><button type="submit">Subscribe</button></form>
      <form method="post" action="/register">
        <input type="email" autocomplete="username" name="email">
        <input type="password" autocomplete="new-password" name="pw1">
        <input type="password" autocomplete="new-password" name="pw2">
        <button type="submit">Register</button>
      </form>
    `);
    const signupNp = await pageInfo(page, {}, { purpose: "new-password" });
    expect(signupNp.blocked).toBeUndefined();
    expect(signupNp.usernameIndex).toBe(2);
    expect(signupNp.passwordIndex).toBe(3);
    expect(passwordTargets(signupNp, "register")).toEqual([3, 4]);

    // 改密页 3 个密码框（旧密码 + 新密码 + 确认密码）
    await page.setContent(`
      <form method="post" action="/account/password">
        <input type="password" autocomplete="current-password" name="old">
        <input type="password" autocomplete="new-password" name="new1">
        <input type="password" autocomplete="new-password" name="new2">
        <button type="submit">Save</button>
      </form>
    `);
    const changeNp = await pageInfo(page, {}, { purpose: "new-password" });
    expect(changeNp.blocked).toBeUndefined();
    expect(changeNp.inputs.filter((f) => f.type === "password")).toHaveLength(3);
    expect(passwordTargets(changeNp, "change")).toEqual([1, 2]);

    // 对照：同一改密页/注册页调用 login 模式（默认）仍判 unsafe
    const changeLogin = await pageInfo(page);
    expect(changeLogin.blocked).toBe("unsafe_form");
    expect(changeLogin.selected?.unsafe).toBe(true);
  });

  it("blocks signup forms directly in login mode even without sibling iframes", async () => {
    await page.setContent(`
      <form method="post" action="/register">
        <input type="email" autocomplete="username">
        <input type="password" autocomplete="new-password">
        <input type="password" autocomplete="new-password">
        <button type="submit">Sign up</button>
      </form>
    `);
    const loginInfo = await pageInfo(page);
    expect(loginInfo.blocked).toBe("unsafe_form");
    expect(loginInfo.selected?.unsafe).toBe(true);

    const npInfo = await pageInfo(page, {}, { purpose: "new-password" });
    expect(npInfo.blocked).toBeUndefined();
    expect(npInfo.usernameIndex).toBe(0);
    expect(passwordTargets(npInfo, "register")).toEqual([1, 2]);
  });
});
