// 密码页和服务端都要用的：网址取主机名、判断两条登录是不是同一条。
export function hostOf(uri: string): string {
  const trimmed = uri.trim();
  return URL.parse(trimmed)?.host || URL.parse(`https://${trimmed}`)?.host || trimmed;
}

/**
 * 名称、用户名一样，又有一个网址在同一个网站，就算同一条：有的密码管理器存整份网址，有的只存网站地址。
 * 每个网站给一个键，两条登录有一个键相同就是重复；都没有网址的也算。
 */
export function loginKeys(login: { name: string; username: string; uris: readonly string[] }): string[] {
  const hosts = new Set(login.uris.map(hostOf).filter(Boolean));
  return [...(hosts.size ? hosts : [""])].map((host) => JSON.stringify([login.name, login.username, host]));
}
