import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PluginView } from '../../../shared/types.ts';
vi.mock('../store.ts', () => ({ MOCK: false, useApp: () => ({ assistants: [] }) }));
vi.mock('./Plugins.tsx', () => ({}));
import { configGroups, FileField, MoreSettings, PluginPasskeyRow, PluginRunModeRow, PluginTotpRow, ToolPluginLoginRow } from './PluginDetail.tsx';
import { DeviceCodeLoginCard } from './DeviceCodeCard.tsx';
import { canSignIn, pluginOverallStatus } from './plugin-meta.ts';

describe('optional plugin settings', () => {
  it('starts closed when required fields exist and optional fields are empty', () => {
    const result = configGroups({ address: { required: true }, host: { type: 'string' }, secret: { sensitive: true, configured: false } }, {});
    expect(result.required.map(([key]) => key)).toEqual(['address']);
    expect(result.optional).toHaveLength(2);
    expect(renderToStaticMarkup(<MoreSettings initialOpen={result.initialOpen}>fields</MoreSettings>)).toContain('<button type="button" class="disclosure-row" aria-expanded="false"');
  });
  it('opens for saved values, saved secrets, and forms without required fields', () => {
    expect(configGroups({ address: { required: true }, host: { value: 'server.test' } }, {}).initialOpen).toBe(true);
    expect(configGroups({ address: { required: true }, secret: { sensitive: true, configured: true } }, {}).initialOpen).toBe(true);
    expect(configGroups({ host: {} }, {}).initialOpen).toBe(true);
  });
  it('does not provide a more-settings section when all fields are required', () => {
    expect(configGroups({ token: { required: true } }, {}).optional).toHaveLength(0);
  });
});

describe('service sign-in button', () => {
  it('shows for services that declare sign-in and for those that asked for it when connecting', () => {
    expect(canSignIn({ status: 'needs_login', oauth: { declared: false, loggedIn: false } })).toBe(true);
    expect(canSignIn({ status: 'needs_relogin', oauth: { declared: false, loggedIn: true } })).toBe(true);
    expect(canSignIn({ status: 'connecting', oauth: { declared: true, loggedIn: false } })).toBe(true);
    expect(canSignIn({ status: 'connecting', oauth: { declared: false, loggedIn: false } })).toBe(false);
    expect(canSignIn({ status: 'needs_login' })).toBe(false);
  });
});

describe('file config field', () => {
  it('offers a file picker instead of a path box, and says when a file is already saved', () => {
    const empty = renderToStaticMarkup(<FileField configured={false} onChange={() => {}} />);
    expect(empty).toContain('type="file"');
    expect(empty).toContain('选择文件');
    expect(empty).toContain('尚未选择文件');
    const saved = renderToStaticMarkup(<FileField configured onChange={() => {}} />);
    expect(saved).toContain('重新选择文件');
    expect(saved).toContain('已上传');
  });
});

describe('tool plugin login UI', () => {
  const noop = () => {};

  it('shows 未登录 and 登录 button when signed out, plus verbatim error if present', () => {
    const html = renderToStaticMarkup(
      <ToolPluginLoginRow
        status={{ signedIn: false, error: '上游接口返回 502' }}
        canStart
        canLogout
        onStart={noop}
        onLogout={noop}
      />,
    );
    expect(html).toContain('未登录');
    expect(html).toContain('登录');
    expect(html).toContain('上游接口返回 502');
    expect(html).not.toContain('退出登录');
  });

  it('offers sign-in as an add-on without 未登录 when login is optional', () => {
    const html = renderToStaticMarkup(
      <ToolPluginLoginRow
        status={{ signedIn: false, optional: true, detail: '正在用个人访问令牌（alex）' }}
        canStart
        canLogout
        onStart={noop}
        onLogout={noop}
      />,
    );
    expect(html).toContain('正在用个人访问令牌（alex）');
    expect(html).toContain('登录');
    expect(html).not.toContain('未登录');
    expect(html).not.toContain('退出登录');
  });

  it('shows status.detail with Markdown links and 退出登录 when signed in', () => {
    const html = renderToStaticMarkup(
      <ToolPluginLoginRow
        status={{ signedIn: true, account: 'alex', detail: '已登录 alex · [管理授权](https://codeforge.example/apps)' }}
        canStart
        canLogout
        onStart={noop}
        onLogout={noop}
      />,
    );
    expect(html).toContain('已登录 alex');
    expect(html).toContain('href="https://codeforge.example/apps"');
    expect(html).toContain('管理授权');
    expect(html).toContain('退出登录');
  });

  it('reuses DeviceCodeLoginCard and renders verbatim poll error without rewriting', () => {
    const waiting = renderToStaticMarkup(
      <DeviceCodeLoginCard
        userCode="F7K2-9QMX"
        url="https://codeforge.example/login/device"
        status="waiting"
        verbatimError
        onRestart={noop}
        onCancel={noop}
      />,
    );
    expect(waiting).toContain('F7K2-9QMX');
    expect(waiting).toContain('https://codeforge.example/login/device');
    expect(waiting).toContain('打开网页');
    expect(waiting).toContain('取消');
    expect(waiting.match(/class="hob-icon-btn"/g)?.length).toBe(2);

    const failed = renderToStaticMarkup(
      <DeviceCodeLoginCard
        userCode="F7K2-9QMX"
        url="https://codeforge.example/login/device"
        status="failed"
        error="authorization_declined: user cancelled"
        verbatimError
        onRestart={noop}
        onCancel={noop}
      />,
    );
    expect(failed).toContain('authorization_declined: user cancelled');
    expect(failed).not.toContain('登录失败：');
    expect(failed).toContain('重新发起');
    expect(failed).not.toContain('打开网页');

    const unsafe = renderToStaticMarkup(
      <DeviceCodeLoginCard
        userCode="F7K2-9QMX"
        url="javascript:alert(1)"
        status="waiting"
        verbatimError
        onRestart={noop}
        onCancel={noop}
      />,
    );
    expect(unsafe).not.toContain('打开网页');
    expect(unsafe).not.toContain('javascript:');
  });

  it('reports 未登录 badge in plugins list when tool plugin login is signed out', () => {
    const base: PluginView = {
      plugin: { id: 'codeforge', version: '1.0.0', source: 'official', enabled: true, tools: {}, config: {} },
      manifest: { name: 'codeforge', displayName: 'CodeForge' },
      config: {},
      missing: [],
      services: [{ pluginId: 'codeforge', name: 'cf', status: 'connected', tools: [] }],
      login: { service: 'cf', roles: ['status', 'start', 'poll', 'logout'], status: { signedIn: false } },
    };
    expect(pluginOverallStatus(base)).toEqual({ tone: 'needs_login', label: '未登录', rank: 1 });

    const signedIn: PluginView = {
      ...base,
      login: { service: 'cf', roles: ['status', 'start', 'poll', 'logout'], status: { signedIn: true, account: 'alex' } },
    };
    expect(pluginOverallStatus(signedIn)).toEqual({ tone: 'connected', label: '已连接', rank: 9 });

    // Sign-in is an add-on when the plugin already works (e.g. a token is filled in)
    const optional: PluginView = {
      ...base,
      login: { service: 'cf', roles: ['status', 'start', 'poll', 'logout'], status: { signedIn: false, optional: true } },
    };
    expect(pluginOverallStatus(optional)).toEqual({ tone: 'connected', label: '已连接', rank: 9 });

    const pendingConfig: PluginView = {
      ...base,
      services: [{ pluginId: 'codeforge', name: 'cf', status: 'pending_config', tools: [] }],
    };
    expect(pluginOverallStatus(pendingConfig)).toEqual({ tone: 'pending_config', label: '待配置', rank: 0 });
  });
});

describe('plugin run mode row', () => {
  it('renders resident and idle sleep options without internal status or description', () => {
    const html = renderToStaticMarkup(<PluginRunModeRow value="resident" onChange={() => {}} />);
    expect(html).toContain('运行方式');
    expect(html).toContain('常驻');
    expect(html).toContain('闲置休眠');
    expect(html).toContain('aria-checked="true"');
    expect(html).not.toContain('运行中');
    expect(html).not.toContain('已休眠');
  });

  it('reflects idle selection on the segmented control', () => {
    const html = renderToStaticMarkup(<PluginRunModeRow value="idle" onChange={() => {}} />);
    expect(html).toContain('--seg-index:1');
  });
});

describe('plugin fill-2FA row', () => {
  it('explains what the switch does and why it is off by default, and reflects the current state', () => {
    const off = renderToStaticMarkup(<PluginTotpRow value={false} onChange={() => {}} />);
    expect(off).toContain('代填两步验证码');
    expect(off).toContain('所以默认关');
    expect(off).toContain('role="switch"');
    expect(off).toContain('aria-checked="false"');
    const on = renderToStaticMarkup(<PluginTotpRow value onChange={() => {}} />);
    expect(on).toContain('aria-checked="true"');
    expect(on).not.toContain('tog off');
    // 开关是卡片文案，不是给模型的提示词：不写「必须」「绝不」这类重话
    expect(off).not.toMatch(/必须|绝不|一定/);
  });
});

describe('plugin passkey row', () => {
  it('says what the switch lets the assistant do, that it needs approval, and why it is off by default', () => {
    const off = renderToStaticMarkup(<PluginPasskeyRow value={false} onChange={() => {}} />);
    expect(off).toContain('使用通行密钥');
    // 讲清三件事：批准后才用、登录用、添加通行密钥也存进来
    expect(off).toContain('在你批准后');
    expect(off).toContain('登录');
    expect(off).toContain('添加通行密钥');
    expect(off).toContain('所以默认关');
    expect(off).toContain('role="switch"');
    expect(off).toContain('aria-checked="false"');
    const on = renderToStaticMarkup(<PluginPasskeyRow value onChange={() => {}} />);
    expect(on).toContain('aria-checked="true"');
    expect(off).not.toMatch(/必须|绝不|一定/);
  });
});
