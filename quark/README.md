# 夸克网盘每日签到（Surge 专用模块）

将原青龙 Python 脚本改写为 **Surge iOS 专用模块**，支持打开夸克 App 进入网盘自动抓取凭证、每日定时签到领空间、单面板智能交互及重启/联网后漏跑自动补跑。

## 模块安装链接

在 Surge iOS 的「模块 → 安装新模块」中粘贴以下链接：

```text
https://raw.githubusercontent.com/smileyxy/jd_surge/main/quark/quark_signin.sgmodule
```

> 使用自动抓包前，请确认 Surge 已开启 **MITM** 并在 iOS「设置 → 通用 → 关于本机 → 证书信任设置」中开启 Surge CA 证书的**完全信任**。

## 文件说明

| 文件 | 说明 |
| --- | --- |
| `quark_signin.sgmodule` | Surge 专用模块（`http-request` 抓包 + `cron` 定时 + `panel` 面板 + `event` 补跑 + 单域名 QUIC 降级规则 + `MITM`） |
| `quark_gettoken.js` | Surge 抓包脚本，自动从 URL Query 或请求头提取 `kps` / `sign` / `vcode` / `pr` / `fr` |
| `quark_signin.js` | Surge 签到、信息面板与漏跑补跑脚本 |

## 模块参数说明（`#!arguments`）

安装模块后可在 Surge 模块详情页直接修改以下参数：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `cron` | `0 9 * * *` | 每日定时签到 Cron 表达式（5 段式，**请勿包含逗号**） |
| `account_count` | `1` | 参与签到的账号数量，依次读取 `QUARK_Creds_1` ~ `QUARK_Creds_N` |
| `capture_slot` | `1` | 抓包写入槽位，切换为 `2`/`3` 后进入夸克网盘即可抓取对应账号凭证 |
| `notify_mode` | `all` | 定时任务通知策略：`all`（始终通知）/ `smart`（仅异常或本次新签到成功时通知）/ `error`（仅异常通知）/ `off`（静默） |

> 兼容兜底：当脚本未收到对应模块参数时，会回退读取持久化存储键 `QUARK_AccountCount`、`QUARK_CaptureSlot`、`QUARK_NotifyMode`、`QUARK_Cron`。模块参数优先级高于持久化存储兜底值。

## 获取与配置凭证

### 方式一：自动抓包（推荐）

1. 安装模块并开启 Surge MITM，保持默认 `capture_slot=1`。
2. 打开「夸克」App 并进入**夸克网盘**页面，脚本会自动拦截 `drive-m.quark.cn/1/clouddrive/` 请求并保存凭证。
3. 收到 `夸克网盘 Token - 账号1 已更新` 通知后即完成配置；后续同一账号仅刷新 `sign`/`vcode` 时会静默更新，不重复弹窗打扰。
4. 如需添加账号 2：将模块参数 `capture_slot` 改为 `2`、`account_count` 改为 `2`，在夸克 App 切换账号后进入网盘触发抓取即可。

### 方式二：兼容原青龙格式手动填写（兜底）

若遇到网络环境或 App 版本差异导致无法触发 MITM，可直接在 Surge 脚本编辑器中写入 JSON 或原青龙 `COOKIE_QUARK` 分号字符串到 `QUARK_Creds_1`：

```javascript
$persistentStore.write('user=主号; kps=xxx; sign=yyy; vcode=zzz', 'QUARK_Creds_1');
$done();
```

### QUIC 降级与抓包排查

- 模块已在 `[Rule]` 中内置 `AND,((DOMAIN,drive-m.quark.cn),(PROTOCOL,UDP),(DEST-PORT,443)),REJECT-NO-DROP`，仅针对夸克网盘域名强制从 HTTP/3 (QUIC) 回退到 TCP HTTPS，避免流量绕过 MITM，不影响其他 App。
- 若仍未抓到包：请先彻底划掉后台的夸克 App，确认 Surge MITM 证书已在系统内启用完全信任后再重新打开进入网盘；若特定 iOS App 版本存在严格 SSL Pinning 校验无法解密，可改用上方的手动填写方案。

## 信息面板与漏跑自动补跑

- **信息面板（`夸克网盘`）**：采用对齐三行键值排版（适配 iPhone 窄屏防折行），标题自动展示 `夸克网盘 · 已签到` / `待签到` / `未配置` / `异常`；自动刷新仅读取本地 `QUARK_Creds_*` 与 `QUARK_LastRun`（零网络请求），手动点击面板立即执行签到并同步刷新卡片。
- **漏跑自动补跑**：通过 `engine-started`（需 Surge iOS 5.22.0+）与 `network-changed`（全版本兜底）双事件检查；仅在超过今日 `cron` 时间点且今日尚未执行过（无论成功或失败）时自动补跑 1 次，断网时跳过不消耗机会，补跑通知标题标注为「夸克网盘签到（补跑）」。
