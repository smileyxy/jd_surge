/**
 * 夸克网盘 - 每日签到 + 信息面板 + 漏跑补跑（Surge 专用版）
 *
 * 功能：
 *   1. 查询网盘成长信息与今日签到状态，未签到时自动执行每日签到领空间
 *   2. 支持 JSON 凭证及原青龙分号格式（user=...; kps=...; sign=...; vcode=...）兜底
 *   3. 支持 Surge 模块参数（cron / account_count / notify_mode / mode）及持久化存储兜底
 *   4. 支持 Surge [Panel] 单面板智能交互：自动刷新仅读本地状态，手动点击立即执行签到
 *   5. 支持 engine-started / network-changed 事件触发漏跑自动补跑（超过当日定时点且今日未执行过）
 */

// Surge $httpClient 的 timeout 单位为秒，必须严格小于模块中 script 的 timeout (60s)
const REQUEST_TIMEOUT = 8;
const RUN_LOCK_KEY = "QUARK_RunLock";
// 并发锁 TTL（毫秒）必须大于模块脚本 timeout (60000ms)，避免脚本被杀前锁提前过期
const RUN_LOCK_TTL = 90000;
const DEFAULT_CRON = "0 9 * * *";
const BASE_URL = "https://drive-m.quark.cn/1/clouddrive/capacity/growth";
const VALID_NOTIFY_MODES = { all: true, smart: true, error: true, off: true };

let doneCalled = false;
let holdsRunLock = false;

function finishDone(payload) {
  if (doneCalled) return;
  doneCalled = true;
  if (payload !== undefined) {
    $done(payload);
  } else {
    $done();
  }
}

function safeDecode(val) {
  try {
    return decodeURIComponent(val);
  } catch (e) {
    return val;
  }
}

function parseArgument(raw) {
  const result = {};
  if (typeof raw !== "string") return result;
  const cleaned = raw.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return result;

  const parts = cleaned.split("&");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = safeDecode(part.slice(0, eqIdx).trim());
    const val = safeDecode(part.slice(eqIdx + 1).trim());
    if (!key || !val || /^\{\{\{.*\}\}\}$/.test(val)) continue;
    result[key] = val;
  }
  return result;
}

function parsePositiveInt(val) {
  if (val === undefined || val === null) return 0;
  const str = String(val).trim();
  if (!/^\d+$/.test(str)) return 0;
  const num = parseInt(str, 10);
  return num >= 1 ? num : 0;
}

function resolveAccountCount(args) {
  const fromArg = parsePositiveInt(args.account_count);
  if (fromArg) return fromArg;
  const fromStore = parsePositiveInt($persistentStore.read("QUARK_AccountCount"));
  if (fromStore) return fromStore;
  return 1;
}

function resolveNotifyMode(args) {
  if (args.notify_mode) {
    const m = String(args.notify_mode).trim().toLowerCase();
    if (VALID_NOTIFY_MODES[m]) return m;
  }
  const saved = $persistentStore.read("QUARK_NotifyMode");
  if (saved) {
    const m = String(saved).trim().toLowerCase();
    if (VALID_NOTIFY_MODES[m]) return m;
  }
  return "all";
}

function resolveCronExpr(args) {
  if (args.cron && String(args.cron).trim()) {
    return String(args.cron).trim();
  }
  const saved = $persistentStore.read("QUARK_Cron");
  if (saved && String(saved).trim()) {
    return String(saved).trim();
  }
  return DEFAULT_CRON;
}

function resolveMode(args) {
  if (args.mode === "panel") return "panel";
  if (typeof $input !== "undefined" && $input && $input.purpose === "panel") return "panel";
  if (args.mode === "catchup") return "catchup";
  if (
    typeof $event !== "undefined" &&
    $event &&
    ($event.name === "engine-started" || $event.name === "network-changed")
  ) {
    return "catchup";
  }
  return "cron";
}

function shouldNotify(notifyMode, stats) {
  if (notifyMode === "off") return false;
  if (notifyMode === "error") return Boolean(stats.hasError);
  if (notifyMode === "smart") return Boolean(stats.hasError || stats.gainedBytes > 0);
  return true;
}

function maskSecret(str) {
  if (!str || typeof str !== "string") return "****";
  if (str.length <= 10) return "****";
  return str.slice(0, 6) + "****" + str.slice(-4);
}

function ensureQueryEncoded(val) {
  if (val === undefined || val === null) return "";
  const s = String(val).trim();
  if (!s) return "";
  if (/%[0-9A-Fa-f]{2}/.test(s) && !/[+/=\s]/.test(s)) {
    return s;
  }
  return encodeURIComponent(s);
}

function formatBytes(bytes) {
  let val = typeof bytes === "number" ? bytes : parseFloat(bytes);
  if (isNaN(val) || val < 0) val = 0;
  const units = ["B", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"];
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return val.toFixed(2) + " " + units[i];
}

function pad2(num) {
  return num < 10 ? "0" + num : String(num);
}

function formatDate(date) {
  return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate());
}

function formatTime(date) {
  return (
    formatDate(date) +
    " " +
    pad2(date.getHours()) +
    ":" +
    pad2(date.getMinutes()) +
    ":" +
    pad2(date.getSeconds())
  );
}

// === 双格式凭证解析（JSON 或原青龙分号格式） ===
function parseStoredCreds(raw) {
  if (!raw || typeof raw !== "string" || !raw.trim()) {
    return { error: "未配置凭证" };
  }
  const trimmed = raw.trim();
  let obj = null;

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed;
    } else {
      return { error: "凭证格式错误" };
    }
  } catch (e) {
    if (trimmed.charAt(0) === "{") {
      return { error: "凭证格式错误" };
    }
  }

  if (!obj) {
    obj = {};
    let pairCount = 0;
    const parts = trimmed.split(";");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i].trim();
      if (!part) continue;
      const eqIdx = part.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = part.slice(0, eqIdx).trim();
      const val = part.slice(eqIdx + 1).trim();
      if (key) {
        obj[key] = val;
        pairCount++;
      }
    }
    if (pairCount === 0) {
      return { error: "凭证格式错误" };
    }
  }

  const kps = ensureQueryEncoded(obj.kps);
  const sign = ensureQueryEncoded(obj.sign);
  const vcode = ensureQueryEncoded(obj.vcode);
  const missing = [];
  if (!kps) missing.push("kps");
  if (!sign) missing.push("sign");
  if (!vcode) missing.push("vcode");
  if (missing.length > 0) {
    return { error: "缺少 " + missing.join("/") };
  }

  return {
    creds: {
      kps: kps,
      sign: sign,
      vcode: vcode,
      pr: ensureQueryEncoded(obj.pr || "ucpro") || "ucpro",
      fr: ensureQueryEncoded(obj.fr || "android") || "android",
      user: obj.user !== undefined && obj.user !== null ? String(obj.user).trim() : ""
    }
  };
}

// === Cron 表达式解析与今日定时点判断 ===
function parseCronField(expr, min, max, isDow) {
  if (typeof expr !== "string") return null;
  const trimmed = expr.trim();
  if (!trimmed) return null;

  const effectiveMax = isDow ? 7 : max;
  const seen = {};
  const segments = trimmed.split(",");

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i].trim();
    if (!seg) return null;

    const slashParts = seg.split("/");
    if (slashParts.length > 2) return null;

    const rangePart = slashParts[0].trim();
    let step = 1;
    if (slashParts.length === 2) {
      const stepStr = slashParts[1].trim();
      if (!/^\d+$/.test(stepStr)) return null;
      step = parseInt(stepStr, 10);
      if (step < 1) return null;
    }

    let start;
    let end;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.indexOf("-") !== -1) {
      const dashParts = rangePart.split("-");
      if (dashParts.length !== 2) return null;
      const sStr = dashParts[0].trim();
      const eStr = dashParts[1].trim();
      if (!/^\d+$/.test(sStr) || !/^\d+$/.test(eStr)) return null;
      start = parseInt(sStr, 10);
      end = parseInt(eStr, 10);
    } else if (/^\d+$/.test(rangePart)) {
      const single = parseInt(rangePart, 10);
      start = single;
      end = slashParts.length === 2 ? max : single;
    } else {
      return null;
    }

    if (start < min || end > effectiveMax || start > end) return null;
    for (let v = start; v <= end; v += step) {
      const normalized = isDow && v === 7 ? 0 : v;
      seen[normalized] = true;
    }
  }

  const values = Object.keys(seen)
    .map(function (k) {
      return parseInt(k, 10);
    })
    .sort(function (a, b) {
      return a - b;
    });

  return values.length > 0 ? values : null;
}

function parseCronExpr(cronExp) {
  if (typeof cronExp !== "string") return null;
  const fields = cronExp.trim().split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) return null;

  const hasSeconds = fields.length === 6;
  const secExpr = hasSeconds ? fields[0] : "0";
  const minExpr = hasSeconds ? fields[1] : fields[0];
  const hourExpr = hasSeconds ? fields[2] : fields[1];
  const domExpr = hasSeconds ? fields[3] : fields[2];
  const monthExpr = hasSeconds ? fields[4] : fields[3];
  const dowExpr = hasSeconds ? fields[5] : fields[4];

  const secs = parseCronField(secExpr, 0, 59, false);
  const mins = parseCronField(minExpr, 0, 59, false);
  const hours = parseCronField(hourExpr, 0, 23, false);
  const doms = parseCronField(domExpr, 1, 31, false);
  const months = parseCronField(monthExpr, 1, 12, false);
  const dows = parseCronField(dowExpr, 0, 6, true);

  if (!secs || !mins || !hours || !doms || !months || !dows) return null;
  return {
    secs: secs,
    mins: mins,
    hours: hours,
    doms: doms,
    months: months,
    dows: dows,
    domRestricted: domExpr.trim() !== "*",
    dowRestricted: dowExpr.trim() !== "*"
  };
}

function hasTodayCronPassed(cronExp, now) {
  const parsed = parseCronExpr(cronExp) || parseCronExpr(DEFAULT_CRON);
  if (!parsed) return true;

  const month = now.getMonth() + 1;
  const dom = now.getDate();
  const dow = now.getDay();

  if (parsed.months.indexOf(month) === -1) return false;

  const domMatch = parsed.doms.indexOf(dom) !== -1;
  const dowMatch = parsed.dows.indexOf(dow) !== -1;
  if (parsed.domRestricted && parsed.dowRestricted) {
    if (!domMatch && !dowMatch) return false;
  } else if (!domMatch || !dowMatch) {
    return false;
  }

  const nowSeconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const targetSeconds = parsed.hours[0] * 3600 + parsed.mins[0] * 60 + parsed.secs[0];
  return nowSeconds >= targetSeconds;
}

function hasRunToday(lastRun, now) {
  if (!lastRun || typeof lastRun !== "object") return false;
  const today = formatDate(now);
  if (lastRun.date === today) return true;
  if (typeof lastRun.time === "string" && lastRun.time.indexOf(today) === 0) return true;
  return false;
}

function isNetworkAvailable() {
  if (typeof $network !== "object" || $network === null) return true;
  const hasV4 = Object.prototype.hasOwnProperty.call($network, "v4");
  const hasV6 = Object.prototype.hasOwnProperty.call($network, "v6");
  if (!hasV4 && !hasV6) return true;
  const v4Ready = Boolean($network.v4 && $network.v4.primaryAddress);
  const v6Ready = Boolean($network.v6 && $network.v6.primaryAddress);
  return v4Ready || v6Ready;
}

function acquireRunLock(nowMs) {
  const raw = $persistentStore.read(RUN_LOCK_KEY);
  if (raw) {
    const ts = parseInt(String(raw).trim(), 10);
    if (!isNaN(ts) && ts > 0 && nowMs >= ts && nowMs - ts < RUN_LOCK_TTL) {
      return false;
    }
  }
  $persistentStore.write(String(nowMs), RUN_LOCK_KEY);
  return true;
}

function releaseRunLock() {
  $persistentStore.write("", RUN_LOCK_KEY);
}

function releaseHeldLock() {
  if (holdsRunLock) {
    holdsRunLock = false;
    releaseRunLock();
  }
}

// === 夸克网盘 API 请求 ===
function buildGrowthUrl(endpoint, creds) {
  const params = [
    "pr=" + creds.pr,
    "fr=" + creds.fr,
    "kps=" + creds.kps,
    "sign=" + creds.sign,
    "vcode=" + creds.vcode
  ];
  return BASE_URL + endpoint + "?" + params.join("&");
}

function requestQuark(method, endpoint, creds, body, callback) {
  const opts = {
    url: buildGrowthUrl(endpoint, creds),
    timeout: REQUEST_TIMEOUT,
    headers: {
      Accept: "application/json"
    }
  };
  if (method === "POST") {
    opts.headers["Content-Type"] = "application/json";
    opts.body = body;
  }

  const onResponse = function (errormsg, response, data) {
    if (errormsg) {
      callback("请求异常 - " + errormsg, null);
      return;
    }
    const status = response && (response.status || response.statusCode);
    let parsed = null;
    if (typeof data === "string" && data.trim()) {
      try {
        parsed = JSON.parse(data);
      } catch (e) {
        parsed = null;
      }
    }
    if (!parsed || typeof parsed !== "object") {
      callback(status && status >= 400 ? "HTTP " + status : "响应解析失败", null);
      return;
    }
    if (status && status >= 400 && !parsed.data) {
      callback(parsed.message || parsed.msg || ("HTTP " + status), null);
      return;
    }
    callback(null, parsed);
  };

  if (method === "POST") {
    $httpClient.post(opts, onResponse);
  } else {
    $httpClient.get(opts, onResponse);
  }
}

function getGrowthInfo(creds, callback) {
  requestQuark("GET", "/info", creds, null, function (err, parsed) {
    if (err) {
      callback("获取成长信息失败: " + err, null);
      return;
    }
    if (!parsed.data || typeof parsed.data !== "object") {
      callback("获取成长信息失败: " + (parsed.message || parsed.msg || "无返回数据"), null);
      return;
    }
    callback(null, parsed.data);
  });
}

function doGrowthSign(creds, callback) {
  requestQuark("POST", "/sign", creds, JSON.stringify({ sign_cyclic: true }), function (err, parsed) {
    if (err) {
      callback(false, err);
      return;
    }
    if (parsed.data && parsed.data.sign_daily_reward !== undefined) {
      callback(true, Number(parsed.data.sign_daily_reward) || 0);
      return;
    }
    callback(false, parsed.message || parsed.msg || "未知错误");
  });
}

// === Panel 本地状态检查（零网络请求） ===
function inspectAccountCreds(accountCount) {
  const list = [];
  for (let i = 1; i <= accountCount; i++) {
    const raw = $persistentStore.read("QUARK_Creds_" + i);
    const label = "账号" + i;
    if (!raw || !String(raw).trim()) {
      list.push({ index: i, status: "missing", text: label + ": ⚠️ 未配置凭证" });
      continue;
    }
    const parsed = parseStoredCreds(raw);
    if (parsed.error) {
      list.push({ index: i, status: "invalid", text: label + ": ❌ " + parsed.error });
    } else {
      const userTag = parsed.creds.user ? "(" + parsed.creds.user + ")" : "";
      list.push({
        index: i,
        status: "ready",
        text: label + userTag + ": ✅ 就绪 (" + maskSecret(parsed.creds.kps) + ")"
      });
    }
  }
  return list;
}

function readLastRun() {
  const raw = $persistentStore.read("QUARK_LastRun");
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" ? obj : null;
  } catch (e) {
    return null;
  }
}

function renderPanelStatusOnly(accountCount) {
  const accounts = inspectAccountCreds(accountCount);
  const lastRun = readLastRun();
  let hasConfigIssue = false;

  const lines = [];
  for (let i = 0; i < accounts.length; i++) {
    if (accounts[i].status !== "ready") hasConfigIssue = true;
    lines.push(accounts[i].text);
  }

  if (lastRun) {
    const sourceTag = lastRun.source === "catchup" ? " [补跑]" : "";
    lines.push(
      "上次执行: " + (lastRun.time || "未知") + sourceTag + " (+" + formatBytes(lastRun.gainedBytes || 0) + ")"
    );
    if (Array.isArray(lastRun.results) && lastRun.results.length > 0) {
      for (let i = 0; i < lastRun.results.length; i++) {
        lines.push(lastRun.results[i]);
      }
    }
  } else {
    lines.push("上次执行: 暂无记录");
  }
  lines.push("点击面板立即执行网盘签到");

  let icon = "icloud.fill";
  let iconColor = "#2B7BFF";
  if (hasConfigIssue) {
    icon = "exclamationmark.triangle.fill";
    iconColor = "#FF9500";
  } else if (lastRun && lastRun.hasError) {
    icon = "xmark.circle.fill";
    iconColor = "#FF3B30";
  } else if (lastRun) {
    icon = "icloud.fill";
    iconColor = "#34C759";
  }

  console.log("🔄 夸克网盘面板只读刷新完成（" + accountCount + " 个账号）");
  finishDone({
    title: "夸克网盘每日签到",
    content: lines.join("\n"),
    icon: icon,
    "icon-color": iconColor
  });
}

// === 主执行流程 ===
function runAccounts(accountCount, notifyMode, options) {
  const isPanelButton = Boolean(options && options.isPanelButton);
  const isCatchup = Boolean(options && options.isCatchup);
  const runSource = isPanelButton ? "panel" : isCatchup ? "catchup" : "cron";

  const results = [];
  let gainedBytes = 0;
  let signedCount = 0;
  let hasError = false;
  let currentIndex = 1;

  function processAccount(index, callback) {
    const raw = $persistentStore.read("QUARK_Creds_" + index);
    const label = "账号" + index;
    const parsed = parseStoredCreds(raw);

    if (parsed.error) {
      hasError = true;
      console.log((parsed.error === "未配置凭证" ? "⚠️ " : "❌ ") + label + " " + parsed.error);
      results.push(label + ": " + parsed.error);
      callback();
      return;
    }

    const creds = parsed.creds;
    const baseLabel = creds.user ? label + "(" + creds.user + ")" : label;
    console.log("🔄 开始执行 " + baseLabel + " (kps: " + maskSecret(creds.kps) + ")");

    getGrowthInfo(creds, function (infoErr, info) {
      if (infoErr) {
        hasError = true;
        console.log("❌ " + baseLabel + " " + infoErr);
        results.push(baseLabel + ": " + infoErr);
        callback();
        return;
      }

      const vipLabel = info["88VIP"] ? "88VIP" : "普通用户";
      const accountLabel = creds.user
        ? label + "(" + creds.user + "·" + vipLabel + ")"
        : label + "(" + vipLabel + ")";
      const totalCap = formatBytes(info.total_capacity || 0);
      const signComp = info.cap_composition && info.cap_composition.sign_reward ? info.cap_composition.sign_reward : 0;
      const totalSignCap = formatBytes(signComp);
      const capSign = info.cap_sign || {};
      const progress = Number(capSign.sign_progress) || 0;
      const target = Number(capSign.sign_target) || 0;

      if (capSign.sign_daily) {
        const dailyReward = formatBytes(capSign.sign_daily_reward || 0);
        console.log(
          "⏭️ " + accountLabel + " 今日已签到 +" + dailyReward + " (" + progress + "/" + target + ") | 总容量 " + totalCap
        );
        results.push(
          accountLabel +
            ": 今日已签到 +" +
            dailyReward +
            " (" +
            progress +
            "/" +
            target +
            ") | 总容量 " +
            totalCap +
            " (累计+" +
            totalSignCap +
            ")"
        );
        callback();
        return;
      }

      doGrowthSign(creds, function (ok, rewardOrErr) {
        if (ok) {
          const reward = Number(rewardOrErr) || 0;
          const rewardStr = formatBytes(reward);
          gainedBytes += reward;
          signedCount++;
          console.log(
            "✅ " +
              accountLabel +
              " 签到成功 +" +
              rewardStr +
              " (" +
              (progress + 1) +
              "/" +
              target +
              ") | 总容量 " +
              totalCap
          );
          results.push(
            accountLabel +
              ": 签到成功 +" +
              rewardStr +
              " (" +
              (progress + 1) +
              "/" +
              target +
              ") | 总容量 " +
              totalCap +
              " (累计+" +
              totalSignCap +
              ")"
          );
        } else {
          hasError = true;
          console.log("❌ " + accountLabel + " 签到失败: " + rewardOrErr);
          results.push(accountLabel + ": 签到失败 - " + rewardOrErr);
        }
        callback();
      });
    });
  }

  function processNext() {
    if (currentIndex > accountCount) {
      const endNow = new Date();
      const dateStr = formatDate(endNow);
      const timeStr = formatTime(endNow);
      const lastRun = {
        date: dateStr,
        time: timeStr,
        source: runSource,
        accountCount: accountCount,
        gainedBytes: gainedBytes,
        signedCount: signedCount,
        hasError: hasError,
        results: results
      };
      $persistentStore.write(JSON.stringify(lastRun), "QUARK_LastRun");
      releaseHeldLock();

      const summary = results.join("\n");
      const sub = "共 " + accountCount + " 个账号，本次新增 +" + formatBytes(gainedBytes);
      console.log((hasError ? "⚠️ " : "✅ ") + "夸克网盘执行完毕：" + sub);

      if (isPanelButton) {
        finishDone({
          title: "夸克网盘每日签到",
          content: "本次完成 (" + timeStr + ") | 新增 +" + formatBytes(gainedBytes) + "\n" + summary,
          icon: hasError ? "xmark.circle.fill" : "icloud.fill",
          "icon-color": hasError ? "#FF3B30" : "#34C759"
        });
        return;
      }

      const notifyTitle = isCatchup ? "夸克网盘签到（补跑）" : "夸克网盘签到";
      if (shouldNotify(notifyMode, { hasError: hasError, gainedBytes: gainedBytes })) {
        $notification.post(notifyTitle, sub, summary);
      } else {
        console.log("⏭️ 通知策略为 " + notifyMode + "，本次跳过系统推送");
      }
      finishDone();
      return;
    }

    processAccount(currentIndex, function () {
      currentIndex++;
      processNext();
    });
  }

  processNext();
}

(function main() {
  try {
    const args = parseArgument(typeof $argument !== "undefined" ? $argument : "");
    const mode = resolveMode(args);
    const isPanelButton = mode === "panel" && typeof $trigger !== "undefined" && $trigger === "button";
    const accountCount = resolveAccountCount(args);
    const notifyMode = resolveNotifyMode(args);

    if (mode === "panel" && !isPanelButton) {
      renderPanelStatusOnly(accountCount);
      return;
    }

    if (isPanelButton) {
      runAccounts(accountCount, notifyMode, { isPanelButton: true, isCatchup: false });
      return;
    }

    const now = new Date();
    if (mode === "catchup") {
      const cronExp = resolveCronExpr(args);
      const eventName =
        typeof $event !== "undefined" && $event && $event.name ? String($event.name) : "catchup";

      if (!isNetworkAvailable()) {
        console.log("⏭️ 补跑跳过 (" + eventName + ")：当前网络未连接");
        finishDone();
        return;
      }
      if (!hasTodayCronPassed(cronExp, now)) {
        console.log("⏭️ 补跑跳过 (" + eventName + ")：未到今日定时点 (" + cronExp + ")");
        finishDone();
        return;
      }
      if (hasRunToday(readLastRun(), now)) {
        console.log("⏭️ 补跑跳过 (" + eventName + ")：今日已执行过");
        finishDone();
        return;
      }
      if (!acquireRunLock(now.getTime())) {
        console.log("⏭️ 补跑跳过 (" + eventName + ")：已有执行任务正在进行");
        finishDone();
        return;
      }
      holdsRunLock = true;
      console.log("🔄 触发今日漏跑补跑（事件：" + eventName + "，定时：" + cronExp + "）");
      runAccounts(accountCount, notifyMode, { isPanelButton: false, isCatchup: true });
      return;
    }

    if (!acquireRunLock(now.getTime())) {
      console.log("⏭️ 定时任务跳过：已有执行任务正在进行");
      finishDone();
      return;
    }
    holdsRunLock = true;
    runAccounts(accountCount, notifyMode, { isPanelButton: false, isCatchup: false });
  } catch (err) {
    releaseHeldLock();
    console.log("❌ 夸克网盘脚本运行异常: " + (err && err.message ? err.message : String(err)));
    if (typeof $input !== "undefined" && $input && $input.purpose === "panel") {
      finishDone({
        title: "夸克网盘每日签到",
        content: "❌ 执行异常：" + (err && err.message ? err.message : String(err)),
        icon: "xmark.circle.fill",
        "icon-color": "#FF3B30"
      });
    } else {
      finishDone();
    }
  }
})();
