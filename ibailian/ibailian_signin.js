/**
 * i百联 - 每日签到 + 积分任务 + 信息面板 + 漏跑补跑（Surge 专用版）
 *
 * 功能：
 *   1. 每日签到赚积分（连续签到递增，7天档最高 5 积分）
 *   2. 自动完成所有未完成的浏览类积分任务
 *   3. 支持 Surge 模块参数（cron / account_count / notify_mode / mode）及持久化存储兜底
 *   4. 支持 Surge [Panel] 单面板智能交互：自动刷新仅读本地状态，手动点击立即执行签到
 *   5. 支持 engine-started / network-changed 事件触发漏跑自动补跑（超过当日定时点且今日未执行过）
 */

// Surge $httpClient 的 timeout 单位为秒，必须严格小于模块中 script 的 timeout (60s)
const REQUEST_TIMEOUT = 8;
const RUN_LOCK_KEY = "IBL_RunLock";
// 并发锁 TTL（毫秒）必须大于模块脚本 timeout (60000ms)，避免脚本被杀前锁提前过期
const RUN_LOCK_TTL = 90000;
const DEFAULT_CRON = "0 9 * * *";
const BASE_URL = "https://mh5.bl.com/h5_gateway";
const DEFAULT_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 djAppVersion=9.20.0 iBailian";
const VALID_NOTIFY_MODES = { all: true, smart: true, error: true, off: true };
const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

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
  const fromStore = parsePositiveInt($persistentStore.read("IBL_AccountCount"));
  if (fromStore) return fromStore;
  return 1;
}

function resolveNotifyMode(args) {
  if (args.notify_mode) {
    const m = String(args.notify_mode).trim().toLowerCase();
    if (VALID_NOTIFY_MODES[m]) return m;
  }
  const saved = $persistentStore.read("IBL_NotifyMode");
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
  const saved = $persistentStore.read("IBL_Cron");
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
  if (notifyMode === "smart") return Boolean(stats.hasError || stats.totalPoints > 0);
  return true;
}

function maskToken(token) {
  if (!token || typeof token !== "string") return "****";
  if (token.length <= 10) return "****";
  return token.slice(0, 6) + "****" + token.slice(-4);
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

// === 纯 JS Base64 + UTF-8 解码（兼容 Surge JSC 无内置 Base64 API 环境，修复补位 \0 Bug） ===
function utf8Decode(bytes) {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i++];
    if (b < 0x80) {
      out += String.fromCharCode(b);
    } else if (b >= 0xc2 && b < 0xe0) {
      if (i >= bytes.length) throw new Error("Invalid UTF-8 sequence");
      const b2 = bytes[i++];
      out += String.fromCharCode(((b & 0x1f) << 6) | (b2 & 0x3f));
    } else if (b >= 0xe0 && b < 0xf0) {
      if (i + 1 >= bytes.length) throw new Error("Invalid UTF-8 sequence");
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      out += String.fromCharCode(((b & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
    } else if (b >= 0xf0 && b <= 0xf4) {
      if (i + 2 >= bytes.length) throw new Error("Invalid UTF-8 sequence");
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      const b4 = bytes[i++];
      let cp = ((b & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f);
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      throw new Error("Invalid UTF-8 byte");
    }
  }
  return out;
}

function b64decode(str) {
  const clean = String(str).replace(/\s+/g, "").replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!clean) return "";
  if (clean.length % 4 === 1) throw new Error("Invalid Base64 length");

  const bytes = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c1 = BASE64_CHARS.indexOf(clean.charAt(i));
    const c2 = i + 1 < clean.length ? BASE64_CHARS.indexOf(clean.charAt(i + 1)) : -1;
    if (c1 < 0 || c2 < 0) throw new Error("Invalid Base64 char");
    bytes.push((c1 << 2) | (c2 >> 4));

    if (i + 2 < clean.length) {
      const c3 = BASE64_CHARS.indexOf(clean.charAt(i + 2));
      if (c3 < 0) throw new Error("Invalid Base64 char");
      bytes.push(((c2 & 15) << 4) | (c3 >> 2));

      if (i + 3 < clean.length) {
        const c4 = BASE64_CHARS.indexOf(clean.charAt(i + 3));
        if (c4 < 0) throw new Error("Invalid Base64 char");
        bytes.push(((c3 & 3) << 6) | c4);
      }
    }
  }
  return utf8Decode(bytes);
}

// === 解析响应（明文 JSON 或 Base64 编码 JSON） ===
function parseResponse(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    try {
      const decoded = b64decode(text);
      if (!decoded) return null;
      data = JSON.parse(decoded);
    } catch (e2) {
      return null;
    }
  }
  if (!data || typeof data !== "object") return null;

  if (typeof data.obj === "string" && data.obj) {
    try {
      data._obj = JSON.parse(data.obj);
    } catch (e) {
      data._obj = {};
    }
  }
  return data;
}

// === 请求封装 ===
function buildHeaders(creds) {
  const h = {
    "content-type": "application/json",
    "channelid": "1",
    "chnflg": "app-h5",
    "membertoken": creds.membertoken,
    "origin": "https://mh5.bl.com",
    "referer": "https://mh5.bl.com/bl-front-end/pages/mypoints/myPoints?hidebar=true&blappversion=9.20.0",
    "Accept-Encoding": "gzip, deflate, br",
    "User-Agent": DEFAULT_UA
  };
  if (creds.devicekey) h["devicekey"] = creds.devicekey;
  if (creds.smDeviceid) h["sm-deviceid"] = creds.smDeviceid;
  return h;
}

function postGateway(path, creds, body, callback) {
  $httpClient.post(
    {
      url: BASE_URL + path,
      timeout: REQUEST_TIMEOUT,
      headers: buildHeaders(creds),
      body: body
    },
    function (errormsg, response, data) {
      if (errormsg) {
        callback("请求异常 - " + errormsg, null);
        return;
      }
      const status = response && (response.status || response.statusCode);
      const parsed = parseResponse(data);
      if (!parsed) {
        callback(status && status >= 400 ? "HTTP " + status : "响应解析失败", null);
        return;
      }
      if (status && status >= 400 && parsed.resCode !== "00100000") {
        const inner = parsed._obj || {};
        const msg = inner.errMsg || parsed.errMsg || parsed.msg || ("HTTP " + status);
        callback(msg, null);
        return;
      }
      callback(null, parsed);
    }
  );
}

// === 1. 每日签到 ===
function doSignIn(creds, callback) {
  const body = '{"channelId":1,"buId":"3000","shopId":"-1"}';
  postGateway("/signIn/submitSignInv2.htm", creds, body, function (err, parsed) {
    if (err) {
      callback({ ok: false, signedNow: false, points: 0, keepDays: 0, error: err, message: "签到失败: " + err });
      return;
    }
    if (parsed.resCode === "00100000") {
      const obj = parsed._obj || {};
      if (obj.signStatus === "1") {
        callback({ ok: true, signedNow: false, points: 0, keepDays: obj.keepDays || 0, message: "今日已签到" });
      } else {
        const pts = parseInt(obj.signPoint, 10) || 0;
        const keepDays = obj.keepDays || "?";
        callback({
          ok: true,
          signedNow: true,
          points: pts,
          keepDays: keepDays,
          message: "签到成功 +" + pts + "积分（连续" + keepDays + "天）"
        });
      }
      return;
    }
    const inner = parsed._obj || {};
    const msg = inner.errMsg || parsed.errMsg || parsed.msg || ("resCode " + parsed.resCode);
    callback({ ok: false, signedNow: false, points: 0, keepDays: 0, error: msg, message: "签到失败: " + msg });
  });
}

// === 2. 获取任务列表 ===
function getTaskList(creds, callback) {
  postGateway("/signIn/getTaskListv2.htm", creds, "{}", function (err, parsed) {
    if (err) {
      callback("获取任务列表失败：" + err, []);
      return;
    }
    if (parsed.resCode !== "00100000") {
      const inner = parsed._obj || {};
      const errMsg = inner.errMsg || parsed.msg || parsed.errMsg || ("错误码 " + parsed.resCode);
      callback("获取任务列表失败：" + errMsg, []);
      return;
    }
    const obj = parsed._obj || {};
    const tasks = Array.isArray(obj.pointTaskList) ? obj.pointTaskList : [];
    callback(null, tasks);
  });
}

// === 3. 完成单个任务 ===
function doTask(creds, task, callback) {
  const body = JSON.stringify({
    actId: task.taskCode,
    taskCode: task.taskCode,
    taskId: String(task.taskId || "14"),
    memberToken: creds.membertoken
  });
  postGateway("/jkTask/addTaskv2.htm", creds, body, function (err, parsed) {
    if (err) {
      callback(false, err);
      return;
    }
    if (parsed.resCode === "00100000") {
      callback(true, "完成 +" + (task.pointValues || "?") + "积分");
      return;
    }
    const inner = parsed._obj || {};
    const msg = inner.errMsg || parsed.errMsg || parsed.msg || ("resCode " + parsed.resCode);
    callback(false, msg);
  });
}

// === 4. 执行全部未完成任务 ===
function doAllTasks(creds, label, callback) {
  getTaskList(creds, function (err, tasks) {
    if (err) {
      console.log("❌ [" + label + "] " + err);
      callback({
        ok: false,
        message: err,
        error: err.replace(/^获取任务列表失败：/, ""),
        points: 0,
        doneCount: 0,
        todoDone: 0,
        failCount: 0,
        total: 0
      });
      return;
    }

    const todo = [];
    const done = [];
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      if (t && t.buttonText === "已完成") {
        done.push(t);
      } else if (t) {
        todo.push(t);
      }
    }

    if (todo.length === 0) {
      console.log("⏭️ [" + label + "] 任务已全部完成 (" + done.length + "/" + tasks.length + ")");
      callback({
        ok: true,
        message: "任务：已完成 " + done.length + "/" + tasks.length + "（无待做任务）",
        points: 0,
        doneCount: done.length,
        todoDone: 0,
        failCount: 0,
        total: tasks.length
      });
      return;
    }

    let taskPoints = 0;
    let taskDone = 0;
    let taskFail = 0;

    function processTask(idx) {
      if (idx >= todo.length) {
        const summary = "任务：完成" + taskDone + "个 失败" + taskFail + "个 共+" + taskPoints + "积分";
        callback({
          ok: taskFail === 0,
          message: summary,
          error: taskFail > 0 ? "失败 " + taskFail + " 个任务" : "",
          points: taskPoints,
          doneCount: done.length,
          todoDone: taskDone,
          failCount: taskFail,
          total: tasks.length
        });
        return;
      }

      const task = todo[idx];
      const taskLabel = task.taskName || task.taskCode || ("任务" + (idx + 1));
      doTask(creds, task, function (ok, msg) {
        if (ok) {
          taskDone++;
          taskPoints += parseInt(task.pointValues, 10) || 0;
          console.log("  ✅ [" + label + "] " + taskLabel + " " + msg);
        } else {
          taskFail++;
          console.log("  ❌ [" + label + "] " + taskLabel + " " + msg);
        }
        processTask(idx + 1);
      });
    }

    processTask(0);
  });
}

// === 排版与宽度控制（确保 Surge 面板单行不自动折行） ===
function charDisplayWidth(code) {
  return code > 0x7f ? 2 : 1;
}

function truncateText(str, maxHalfWidth) {
  const s = String(str || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  let width = 0;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    let step = 1;
    let w = charDisplayWidth(code);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      step = 2;
      w = 2;
    }
    if (width + w > maxHalfWidth) {
      while (out.length > 0 && width + 2 > maxHalfWidth) {
        const lastCode = out.charCodeAt(out.length - 1);
        if (lastCode >= 0xdc00 && lastCode <= 0xdfff && out.length >= 2) {
          width -= 2;
          out = out.slice(0, -2);
        } else {
          width -= charDisplayWidth(lastCode);
          out = out.slice(0, -1);
        }
      }
      if (maxHalfWidth >= 2) out += "…";
      break;
    }
    out += s.slice(i, i + step);
    width += w;
    if (step === 2) i++;
  }
  return out;
}

function formatShortTime(timeStr) {
  if (typeof timeStr !== "string" || !timeStr.trim()) return "未知";
  const m = timeStr.trim().match(/^\d{4}-(\d{2}-\d{2}\s+\d{2}:\d{2})/);
  if (m) return m[1];
  return truncateText(timeStr, 16);
}

function formatIblSignLine(rec) {
  if (!rec.signOk) {
    return "签到：❌ " + truncateText(rec.signError || "签到失败", 23);
  }
  if (rec.signedNow) {
    return "签到：今日 +" + rec.signPoints + " 积分 · 连续 " + (rec.keepDays || "?") + " 天";
  }
  return "签到：今日已签到";
}

function formatIblTaskLine(rec) {
  if (!rec.taskOk && rec.taskTotal === 0) {
    return "任务：❌ " + truncateText(rec.taskError || "获取失败", 23);
  }
  if (rec.taskFail > 0) {
    return "任务：成 " + rec.taskTodoDone + " / 败 " + rec.taskFail + " · +" + rec.taskPoints + " 积分";
  }
  if (rec.taskTodoDone > 0) {
    return "任务：完成 " + rec.taskTodoDone + " 个 · 共 +" + rec.taskPoints + " 积分";
  }
  return "任务：已完成 " + rec.taskDoneCount + "/" + rec.taskTotal + "（无待做）";
}

function formatIblTimeLine(shortTime, source, totalPoints) {
  if (source === "catchup") {
    return "时间：" + shortTime + " · 补跑";
  }
  if (totalPoints > 0) {
    return "时间：" + shortTime + " · 共 +" + totalPoints + " 分";
  }
  return "时间：" + shortTime;
}

// === Panel 本地状态检查（零网络请求） ===
function inspectAccountCreds(accountCount) {
  const list = [];
  for (let i = 1; i <= accountCount; i++) {
    const raw = $persistentStore.read("IBL_Creds_" + i);
    if (!raw || !String(raw).trim()) {
      list.push({ index: i, status: "missing", error: "未配置凭证" });
      continue;
    }
    try {
      const creds = JSON.parse(raw);
      if (!creds || !creds.membertoken) {
        list.push({ index: i, status: "invalid", error: "缺少 membertoken" });
      } else {
        list.push({ index: i, status: "ready" });
      }
    } catch (e) {
      list.push({ index: i, status: "invalid", error: "凭证格式错误" });
    }
  }
  return list;
}

function readLastRun() {
  const raw = $persistentStore.read("IBL_LastRun");
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" ? obj : null;
  } catch (e) {
    return null;
  }
}

function formatIblMultiAccountLine(rec) {
  if (rec.status !== "ok") {
    return "账号" + rec.index + "：❌ " + truncateText(rec.error || "执行异常", 22);
  }
  const completedCount = rec.taskDoneCount + rec.taskTodoDone;
  const taskBrief = !rec.taskOk ? "任务异常" : "任务 " + completedCount + "/" + rec.taskTotal;
  const signBrief =
    rec.accountPoints > 0 ? "+" + rec.accountPoints + " 积分" : rec.signedNow ? "+0 积分" : "已签到";
  return "账号" + rec.index + "：" + signBrief + " · " + taskBrief;
}

function buildPanelPayload(accountCount, lastRun, now) {
  const accounts = inspectAccountCreds(accountCount);
  let hasMissing = false;
  let hasInvalid = false;
  for (let i = 0; i < accounts.length; i++) {
    if (accounts[i].status === "missing") hasMissing = true;
    if (accounts[i].status === "invalid") hasInvalid = true;
  }

  const ranToday = hasRunToday(lastRun, now);
  const shortTime = lastRun ? formatShortTime(lastRun.time) : "";
  const catchupTag = lastRun && lastRun.source === "catchup" ? " · 补跑" : "";

  let statusTag = "待签到";
  let icon = "gift.fill";
  let iconColor = "#FF6B35";
  if (hasInvalid || (ranToday && lastRun && lastRun.hasError)) {
    statusTag = "异常";
    icon = "xmark.circle.fill";
    iconColor = "#FF3B30";
  } else if (hasMissing) {
    statusTag = "未配置";
    icon = "exclamationmark.triangle.fill";
    iconColor = "#FF9500";
  } else if (ranToday) {
    statusTag = "已签到";
    icon = "gift.fill";
    iconColor = "#34C759";
  }

  const lines = [];
  if (hasMissing || hasInvalid) {
    if (accountCount === 1) {
      const acc = accounts[0];
      lines.push(
        acc.status === "missing"
          ? "状态：⚠️ 账号1 未配置凭证"
          : "状态：❌ 账号1 " + truncateText(acc.error, 18)
      );
      lines.push("提示：打开 App 积分页自动抓包");
    } else {
      const recMap = {};
      if (lastRun && Array.isArray(lastRun.accounts)) {
        for (let i = 0; i < lastRun.accounts.length; i++) {
          recMap[lastRun.accounts[i].index] = lastRun.accounts[i];
        }
      }
      for (let i = 0; i < accounts.length; i++) {
        const acc = accounts[i];
        if (acc.status === "missing") {
          lines.push("账号" + acc.index + "：⚠️ 未配置凭证");
        } else if (acc.status === "invalid") {
          lines.push("账号" + acc.index + "：❌ " + truncateText(acc.error, 20));
        } else if (recMap[acc.index]) {
          lines.push(formatIblMultiAccountLine(recMap[acc.index]));
        } else {
          lines.push("账号" + acc.index + "：✅ 已就绪");
        }
      }
      lines.push(lastRun ? "时间：" + shortTime + catchupTag : "提示：打开 App 积分页自动抓包");
    }
  } else if (!lastRun) {
    lines.push("状态：凭证已就绪，今日待签到");
    lines.push("提示：点击右上角按钮立即执行");
  } else if (!Array.isArray(lastRun.accounts) || lastRun.accounts.length === 0) {
    if (Array.isArray(lastRun.results)) {
      for (let i = 0; i < lastRun.results.length; i++) {
        lines.push(truncateText(lastRun.results[i], 32));
      }
    }
    lines.push(formatIblTimeLine(shortTime, lastRun.source, lastRun.totalPoints || 0));
  } else if (accountCount === 1) {
    const rec = lastRun.accounts[0];
    if (rec && rec.status === "ok") {
      lines.push(formatIblSignLine(rec));
      lines.push(formatIblTaskLine(rec));
      lines.push(formatIblTimeLine(shortTime, lastRun.source, lastRun.totalPoints || 0));
    } else if (rec) {
      lines.push("状态：❌ " + truncateText(rec.error || "执行异常", 24));
      lines.push("提示：打开 App 积分页更新凭证");
      lines.push("时间：" + shortTime + catchupTag);
    }
  } else {
    for (let i = 0; i < accountCount; i++) {
      const rec = lastRun.accounts[i];
      if (!rec) {
        lines.push("账号" + (i + 1) + "：⏳ 待执行");
      } else {
        lines.push(formatIblMultiAccountLine(rec));
      }
    }
    lines.push(formatIblTimeLine(shortTime, lastRun.source, lastRun.totalPoints || 0));
  }

  return {
    title: "i百联 · " + statusTag,
    content: lines.join("\n"),
    icon: icon,
    "icon-color": iconColor
  };
}

function renderPanelStatusOnly(accountCount) {
  const payload = buildPanelPayload(accountCount, readLastRun(), new Date());
  console.log("🔄 i百联面板只读刷新完成（" + accountCount + " 个账号）");
  finishDone(payload);
}

// === 主执行流程 ===
function runAccounts(accountCount, notifyMode, options) {
  const isPanelButton = Boolean(options && options.isPanelButton);
  const isCatchup = Boolean(options && options.isCatchup);
  const runSource = isPanelButton ? "panel" : isCatchup ? "catchup" : "cron";

  const results = [];
  const accountRecords = [];
  let totalPoints = 0;
  let hasError = false;
  let currentIndex = 1;

  function processAccount(index, callback) {
    const storeKey = "IBL_Creds_" + index;
    const raw = $persistentStore.read(storeKey);
    const label = "账号" + index;

    if (!raw) {
      hasError = true;
      console.log("⚠️ " + label + " 未配置凭证");
      accountRecords.push({ index: index, status: "missing", error: "未配置凭证", accountPoints: 0 });
      results.push(label + "：⚠️ 未配置凭证");
      callback();
      return;
    }

    let creds;
    try {
      creds = JSON.parse(raw);
    } catch (e) {
      hasError = true;
      console.log("❌ " + label + " 凭证 JSON 解析失败");
      accountRecords.push({ index: index, status: "invalid", error: "凭证格式错误", accountPoints: 0 });
      results.push(label + "：❌ 凭证格式错误");
      callback();
      return;
    }

    if (!creds || !creds.membertoken) {
      hasError = true;
      console.log("❌ " + label + " 凭证缺少 membertoken");
      accountRecords.push({ index: index, status: "invalid", error: "缺少 membertoken", accountPoints: 0 });
      results.push(label + "：❌ 缺少 membertoken");
      callback();
      return;
    }

    console.log("🔄 开始执行 " + label + " (" + maskToken(String(creds.membertoken)) + ")");
    let accountPoints = 0;

    doSignIn(creds, function (signRes) {
      if (!signRes.ok) hasError = true;
      accountPoints += signRes.points;
      console.log((signRes.ok ? "✅ " : "❌ ") + label + " " + signRes.message);

      doAllTasks(creds, label, function (taskRes) {
        if (!taskRes.ok) hasError = true;
        accountPoints += taskRes.points;
        totalPoints += accountPoints;

        const rec = {
          index: index,
          status: "ok",
          signOk: signRes.ok,
          signedNow: signRes.signedNow,
          signPoints: signRes.points,
          keepDays: signRes.keepDays,
          signError: signRes.error || "",
          taskOk: taskRes.ok,
          taskPoints: taskRes.points,
          taskDoneCount: taskRes.doneCount,
          taskTodoDone: taskRes.todoDone,
          taskFail: taskRes.failCount,
          taskTotal: taskRes.total,
          taskError: taskRes.error || "",
          accountPoints: accountPoints
        };
        accountRecords.push(rec);
        results.push(label + "：" + signRes.message + " · " + taskRes.message);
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
        totalPoints: totalPoints,
        hasError: hasError,
        results: results,
        accounts: accountRecords
      };
      $persistentStore.write(JSON.stringify(lastRun), "IBL_LastRun");
      releaseHeldLock();

      console.log(
        (hasError ? "⚠️ " : "✅ ") +
          "i百联执行完毕：共 " +
          accountCount +
          " 个账号，总计 +" +
          totalPoints +
          " 积分"
      );

      if (isPanelButton) {
        finishDone(buildPanelPayload(accountCount, lastRun, endNow));
        return;
      }

      const notifyTitle = isCatchup ? "i百联签到+任务（补跑）" : "i百联签到+任务";
      if (shouldNotify(notifyMode, { hasError: hasError, totalPoints: totalPoints })) {
        let sub = "共 " + accountCount + " 个账号 · 总计 +" + totalPoints + " 积分";
        let body = results.join("\n");

        if (accountCount === 1 && accountRecords[0]) {
          const rec = accountRecords[0];
          if (rec.status === "ok") {
            sub =
              totalPoints > 0
                ? "本次共 +" + totalPoints + " 积分"
                : hasError
                  ? "执行存在异常"
                  : "今日签到与任务已完成";
            body = formatIblSignLine(rec) + "\n" + formatIblTaskLine(rec);
          } else {
            sub = "执行存在异常";
            body =
              rec.status === "missing"
                ? "状态：⚠️ 未配置凭证\n提示：打开 App 积分页自动抓包"
                : "状态：❌ " + rec.error;
          }
        }

        $notification.post(notifyTitle, sub, body);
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
    console.log("❌ i百联脚本运行异常: " + (err && err.message ? err.message : String(err)));
    if (typeof $input !== "undefined" && $input && $input.purpose === "panel") {
      finishDone({
        title: "i百联 · 异常",
        content: "状态：❌ 脚本运行异常\n原因：" + truncateText(err && err.message ? err.message : String(err), 26),
        icon: "xmark.circle.fill",
        "icon-color": "#FF3B30"
      });
    } else {
      finishDone();
    }
  }
})();
