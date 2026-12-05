/**
 * 夸克网盘 - 凭证自动抓取（Surge 专用版）
 *
 * 功能：拦截 drive-m.quark.cn/1/clouddrive/ 请求，从 URL Query 或请求头
 *       （x-u-kps-wg / x-u-sign-wg / x-u-vcode）提取 kps + sign + vcode + pr + fr，
 *       持久化到 QUARK_Creds_{slot}。
 *       - 保留 URL 原始百分号编码，不二次编码；请求头原始值自动编码为 Query 安全格式
 *       - 仅当 kps 变化时才弹通知（仅 sign / vcode 刷新时静默更新）
 *       - 默认写入账号1，可通过模块参数 capture_slot（或 QUARK_CaptureSlot）切换槽位
 */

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

function resolveSlot(args) {
  const fromArg = parsePositiveInt(args.slot);
  if (fromArg) return fromArg;
  const fromStore = parsePositiveInt($persistentStore.read("QUARK_CaptureSlot"));
  if (fromStore) return fromStore;
  return 1;
}

function parseRawQuery(url) {
  const result = {};
  if (typeof url !== "string") return result;
  const qIdx = url.indexOf("?");
  if (qIdx === -1) return result;
  const hashIdx = url.indexOf("#", qIdx);
  const queryStr = hashIdx === -1 ? url.slice(qIdx + 1) : url.slice(qIdx + 1, hashIdx);
  if (!queryStr) return result;

  const parts = queryStr.split("&");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key && val) {
      result[key] = val;
    }
  }
  return result;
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

function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return null;
  const target = name.toLowerCase();
  for (const key in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, key) && key.toLowerCase() === target) {
      return headers[key];
    }
  }
  return null;
}

function maskSecret(str) {
  if (!str || typeof str !== "string") return "****";
  if (str.length <= 10) return "****";
  return str.slice(0, 6) + "****" + str.slice(-4);
}

function readExistingCreds(saved) {
  if (!saved || typeof saved !== "string") return { kps: "", user: "" };
  const trimmed = saved.trim();
  if (!trimmed) return { kps: "", user: "" };

  try {
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return {
        kps: ensureQueryEncoded(obj.kps),
        user: obj.user ? String(obj.user).trim() : ""
      };
    }
  } catch (e) {
    if (trimmed.charAt(0) === "{") {
      return { kps: "", user: "" };
    }
  }

  let kps = "";
  let user = "";
  const parts = trimmed.split(";");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "kps") kps = ensureQueryEncoded(val);
    if (key === "user") user = val;
  }
  return { kps: kps, user: user };
}

(function main() {
  try {
    if (typeof $request === "undefined" || !$request) return;

    const query = parseRawQuery($request.url);
    const headers = $request.headers || {};

    const rawKps = query.kps || getHeader(headers, "x-u-kps-wg");
    const rawSign = query.sign || getHeader(headers, "x-u-sign-wg");
    const rawVcode = query.vcode || getHeader(headers, "x-u-vcode");

    const kps = ensureQueryEncoded(rawKps);
    const sign = ensureQueryEncoded(rawSign);
    const vcode = ensureQueryEncoded(rawVcode);
    if (!kps || !sign || !vcode) {
      return;
    }

    const pr = ensureQueryEncoded(query.pr || "ucpro") || "ucpro";
    const fr = ensureQueryEncoded(query.fr || "android") || "android";

    const args = parseArgument(typeof $argument !== "undefined" ? $argument : "");
    const slot = resolveSlot(args);
    const storeKey = "QUARK_Creds_" + slot;
    const saved = $persistentStore.read(storeKey);
    const existing = readExistingCreds(saved);

    const newCreds = {
      kps: kps,
      sign: sign,
      vcode: vcode,
      pr: pr,
      fr: fr
    };
    if (existing.user) {
      newCreds.user = existing.user;
    }

    const newStr = JSON.stringify(newCreds);
    if (saved === newStr) {
      console.log("⏭️ 账号" + slot + " 夸克凭证无变化，跳过");
      return;
    }

    const ok = $persistentStore.write(newStr, storeKey);
    const maskedKps = maskSecret(kps);

    if (existing.kps !== kps) {
      if (ok) {
        console.log("✅ 账号" + slot + " 夸克凭证已更新 (kps: " + maskedKps + ")");
        $notification.post("夸克网盘 Token", "账号" + slot + " 已更新", "凭证已保存 (kps: " + maskedKps + ")");
      } else {
        console.log("❌ 账号" + slot + " 夸克凭证写入持久化存储失败");
        $notification.post("夸克网盘 Token", "账号" + slot + " 保存失败", "写入持久化存储失败");
      }
    } else if (ok) {
      console.log("🔄 账号" + slot + " 夸克签名参数已静默更新 (kps: " + maskedKps + ")");
    } else {
      console.log("❌ 账号" + slot + " 夸克签名参数静默更新失败（写入持久化存储失败）");
    }
  } catch (err) {
    console.log("❌ 夸克凭证抓取异常: " + (err && err.message ? err.message : String(err)));
  } finally {
    $done({});
  }
})();
