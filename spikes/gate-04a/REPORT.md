# GATE-04A 微博公开源可行性报告

基线 `769cbcb07f75ad2b400438d507a5b8d371619b3e`。本次只做选型证据。没有实现或注册微博 Provider，没有改 Instagram、调度、后台或迁移，没有连接生产 Worker 或 D1，没有部署。

结论：**当前不能进入 Provider 开发。** 在没有 MG 确认的公开博主、也没有官方授权可以读取任意公开 UID 的前提下，这条路线是不可行的。只有在下面两个条件之一成立时，才谈得上条件可行：MG 拿到明确允许读取指定公开 UID 的官方授权；或者 MG 另行批准在已有 VPS 上使用用户自己配置的登录会话。两分钟可见是目标，不是这次的实测，也不等于手机摘要已经可用。通知不在本次范围。

## 缺什么才能做真实样本

- MG 确认的 3 类公开博主：普通、多媒体或长文、置顶或转发。现在是 0 个。
- 若走官方接口：应用 appkey、OAuth `access_token`，以及书面确认该 token 可以读指定 UID，而不是只能读授权用户自己。
- 若走移动站公开接口：一次真实 UID 的允许访问结果。本次没有跟登录跳转，也没有使用 Cookie。
- 60/120 秒轮询、24 小时和 72 小时稳定性：未测。平台文档建议 3–5 分钟，并反对无人值守的机器人轮询。在没有授权和允许证明之前，不继续打上游。

## 候选对比

| 路线 | 这次看到的事实 | 许可 | 判断 |
| --- | --- | --- | --- |
| 官方 `statuses/user_timeline` | 文档写明需要登录。升级后 uid 与 screen_name 只能是当前授权用户。最多返回最新 5 条（官方移动 SDK 10 条）。有频次限制。文档更新时间 2015-03-30。无 token 的一次请求返回 HTTP 400，`error_code` 10006，`source paramter(appkey) is missing`。 | 官方接口，需应用审核 | 不能当作任意公开博主时间线 |
| 频次说明 | 单授权用户每天累计 100 次开放接口；单 IP 每小时 15000 次。未过审应用只能授权 15 个测试账号。平台写明这是轮询不是推送，建议 3–5 分钟一次，并反对服务器机器人抓取。超量或非用户主动调用可封禁 appkey 和 IP。文档更新时间 2025-05-15。付费通道指向商业开放平台，页面没有给出可直接采用的公开价目。 | 官方政策 | 1 分钟轮询和「任意公开 UID」都超出当前文档 |
| 开放平台 CLI | 页面展示 `weibo statuses user_timeline/biz`，并写「限时免费领取 7 天体验包」。没有写清体验包之后的价格，也没有写明能否读任意公开 UID。 | 官方连接器 | 不能假定免费或可用于本项目 |
| 移动站首页 | 一次 GET `https://m.weibo.cn/` 返回 HTTP 302，Location 主机是 `visitor.passport.weibo.cn`。没有跟随跳转，没有保存 Cookie。 | 平台自己的访问控制 | 记为访客/登录挑战，停止 |
| RSSHub `lib/routes/weibo/user.ts` | 路由声明 `antiCrawler: true`，`WEIBO_COOKIES` 可选。说明写明部分博主仅登录可见。实现走 `m.weibo.cn` 的 container 接口并带 Cookie。仓库许可证是 AGPL-3.0。 | AGPL-3.0 | 只作数据契约参考。不依赖公共实例，不把代码拷进 Worker |
| weibo-crawler / weiboSpider | GitHub API 没有给出 SPDX 许可证。 | 未核实 | 不复制 |
| OpenMediaCrawl | GitHub API 许可证为 MIT，最近推送 2026-11-01。没有做运行验证。 | MIT | 仅候选，不接入 |
| ForgeRSS | GitHub API 许可证为 AGPL-3.0，最近推送 2026-12-16。适合已有 VPS 的登录会话对照，本次不改 VPS、不部署。 | AGPL-3.0 | 不接入 |
| MediaCrawler | GitHub API 未给出 SPDX，仓库已于 2026-12-08 归档。Issue 记录其学习许可证限制商用。 | 未在本次重新取得许可证原文 | 不复制、不部署 |

公共 RSSHub、商业 API 和全量爬虫都不是生产依赖。

## 可复现方法

官方接口，只请求了一次，没有带 UID，没有带 token：

```bash
curl -sS -D - -o /tmp/weibo-api-body.txt \
  -A 'personalrss-spike/1.0' --max-time 20 \
  'https://api.weibo.com/2/statuses/user_timeline.json'
```

结果：HTTP 400，正文只有 `error_code` 10006 和缺少 appkey。时间是 2026-12-16 20:15（北京时间）。

移动站首页，只请求了一次，没有 `-L`，因此没有进入访客登录：

```bash
curl -sS -D - -o /tmp/mweibo-body.txt \
  -A 'Mozilla/5.0 (compatible; personalrss-spike/1.0)' --max-time 20 \
  'https://m.weibo.cn/'
```

结果：HTTP 302，Location 主机 `visitor.passport.weibo.cn`。正文长度为 0。没有保存 `Set-Cookie`。

本地合成样本不访问网络：

```bash
node --test spikes/gate-04a/check.mjs
```

样本覆盖普通、空、已见置顶、转发、长文、视频、HTML、同文不同 ID、缺发布时间，以及 403、429、302 的失败分类。同文不同 ID 都保留。置顶且已经见过的 ID 不当作新帖。HTML 标签从文本里去掉。没有 `created_at` 的发布时间记为 unknown。

## 实测和估算分开

真实发布到 RSS 可读的 P50、P95：未测。样本量 0。漏帖 0 条实测，重复 0 条实测。不能用成功样本证明达标，因为没有成功读到任何一条真实博文。

失败分类，各 1 次请求，没有重试：

| 请求 | 结果 | 分类 |
| --- | --- | --- |
| 官方 user_timeline，无 appkey | HTTP 400，error_code 10006 | 缺少应用身份，不是公开读取 |
| m.weibo.cn 首页 | HTTP 302 到访客通行证 | visitor_challenge，已停止 |

60 秒、120 秒轮询，24 小时和 72 小时：未测。

Workers 限额来自 Cloudflare 文档，页面标注更新到 2026-12-15。这是限额，不是这次的计时：

- 免费套餐每天 10 万次请求，Cron CPU 10 ms。
- 付费套餐单次 Cron 默认 CPU 30 秒，上限 5 分钟；墙钟时间最长 15 分钟。
- 免费套餐每次调用最多 50 个子请求，付费默认 1 万。

用量估算，不是账单。按微博自己的 3–5 分钟建议、3 个博主、每轮 1 次列表请求：每天约 864 到 1440 次上游请求。若改成 1 分钟，3 个博主每天约 4320 次，而且和平台「不要用机器人轮询」的说明冲突，所以不测、不建议。D1 读写没有对真实库取样。若将来每条新帖写一行，量级会接近 G02 里按条写入的估算，但这次没有测量。

免费套餐 Cron CPU 10 ms 对解析一份时间线是否够用，没有测量。文档里较重的 JSON 常见是 10–20 ms。这只说明免费 Cron 可能不够，不是计时结果。

## 是否进入 Provider 开发

不进入。正式实现仍等选型确认。现有 VPS 只作为未验证的候选，这次没有改配置，也没有部署。
