/**
 * 夸克网盘 Surge 专用模块与脚本的静态检查 + vm 沙箱端到端测试。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const FILES = {
    sgmodule: path.join(ROOT, 'quark', 'quark_signin.sgmodule'),
    gettoken: path.join(ROOT, 'quark', 'quark_gettoken.js'),
    signin: path.join(ROOT, 'quark', 'quark_signin.js'),
    readme: path.join(ROOT, 'quark', 'README.md')
};

function readFile(key) {
    return fs.readFileSync(FILES[key], 'utf8');
}

function runGetToken(options = {}) {
    const {
        store = {},
        url = 'https://drive-m.quark.cn/1/clouddrive/capacity/growth/info',
        headers = {},
        argument,
        writeOk = true,
        timeoutMs = 2000
    } = options;

    const notifications = [];
    const logs = [];
    let doneCount = 0;
    let donePayload;

    const sandbox = {
        console: { log: (...args) => logs.push(args.join(' ')) },
        Date,
        JSON,
        Number,
        String,
        Object,
        Array,
        Error,
        RegExp,
        Math,
        parseInt,
        encodeURIComponent,
        decodeURIComponent,
        $environment: { 'surge-version': '5.0.0', system: 'iOS' },
        $request: { url, headers },
        $persistentStore: {
            read: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
            write: (v, k) => {
                if (!writeOk) return false;
                store[k] = v;
                return true;
            }
        },
        $notification: {
            post: (title, subtitle, body) => notifications.push({ title, subtitle, body })
        }
    };
    if (argument !== undefined) sandbox.$argument = argument;
    sandbox.global = sandbox;

    return new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`quark_gettoken.js did not call $done() within ${timeoutMs}ms`)),
            timeoutMs
        );

        sandbox.$done = (payload) => {
            doneCount++;
            donePayload = payload;
            if (doneCount === 1) {
                clearTimeout(timer);
                setTimeout(() => resolve({ store, notifications, logs, doneCount, donePayload }), 0);
            }
        };

        vm.createContext(sandbox);
        try {
            vm.runInContext(readFile('gettoken'), sandbox, { timeout: timeoutMs });
        } catch (err) {
            clearTimeout(timer);
            reject(err);
        }
    });
}

function runSignIn(options = {}) {
    const {
        store = {},
        argument,
        input,
        trigger,
        event,
        network,
        now,
        httpHandler,
        timeoutMs = 3000
    } = options;

    const notifications = [];
    const logs = [];
    const requests = [];
    let doneCount = 0;
    let donePayload;

    let SandboxedDate = Date;
    if (now !== undefined) {
        const fixedTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
        SandboxedDate = class extends Date {
            constructor(...args) {
                if (args.length === 0) {
                    super(fixedTime);
                } else {
                    super(...args);
                }
            }
            static now() {
                return fixedTime;
            }
        };
    }

    const dispatchHttp = (method, opts, cb) => {
        requests.push({ method, ...opts });
        if (!httpHandler) {
            cb('unexpected http call', null, '');
            return;
        }
        setTimeout(() => httpHandler(method, opts, cb), 0);
    };

    const sandbox = {
        console: { log: (...args) => logs.push(args.join(' ')) },
        setTimeout,
        clearTimeout,
        Date: SandboxedDate,
        JSON,
        Number,
        String,
        Object,
        Array,
        Boolean,
        Error,
        RegExp,
        Math,
        parseInt,
        parseFloat,
        isNaN,
        encodeURIComponent,
        decodeURIComponent,
        $environment: { 'surge-version': '5.0.0', system: 'iOS' },
        $persistentStore: {
            read: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
            write: (v, k) => {
                store[k] = v;
                return true;
            }
        },
        $notification: {
            post: (title, subtitle, body) => notifications.push({ title, subtitle, body })
        },
        $httpClient: {
            get: (opts, cb) => dispatchHttp('GET', opts, cb),
            post: (opts, cb) => dispatchHttp('POST', opts, cb)
        }
    };
    if (argument !== undefined) sandbox.$argument = argument;
    if (input !== undefined) sandbox.$input = input;
    if (trigger !== undefined) sandbox.$trigger = trigger;
    if (event !== undefined) sandbox.$event = event;
    if (network !== undefined) sandbox.$network = network;
    sandbox.global = sandbox;

    return new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`quark_signin.js did not call $done() within ${timeoutMs}ms`)),
            timeoutMs
        );

        sandbox.$done = (payload) => {
            doneCount++;
            donePayload = payload;
            if (doneCount === 1) {
                clearTimeout(timer);
                setTimeout(() => resolve({ store, notifications, logs, requests, doneCount, donePayload }), 0);
            }
        };

        vm.createContext(sandbox);
        try {
            vm.runInContext(readFile('signin'), sandbox, { timeout: timeoutMs });
        } catch (err) {
            clearTimeout(timer);
            reject(err);
        }
    });
}

// ============= 1. 模块与脚本静态检查 =============

test('quark 模块元数据、QUIC 降级规则、MITM 与 Panel 语法符合 Surge 规范', () => {
    const sgmodule = readFile('sgmodule');

    assert.match(sgmodule, /^#!name=夸克网盘每日签到/m);
    assert.match(sgmodule, /^#!system=ios$/m);
    assert.match(sgmodule, /^#!arguments=cron:0 9 \* \* \*,account_count:1,capture_slot:1,notify_mode:all$/m);
    assert.match(sgmodule, /^#!arguments-desc=.+/m);
    assert.match(
        sgmodule,
        /\[Rule\][\s\S]*AND,\(\(DOMAIN,drive-m\.quark\.cn\),\(PROTOCOL,UDP\),\(DEST-PORT,443\)\),REJECT-NO-DROP/
    );
    assert.match(sgmodule, /\[MITM\][\s\S]*hostname\s*=\s*%APPEND%\s*drive-m\.quark\.cn/);

    assert.match(
        sgmodule,
        /^quark_gettoken\s*=\s*type=http-request,\s*pattern=\^https\?:\\\/\\\/drive-m\\\.quark\\\.cn\\\/1\\\/clouddrive\\\/,\s*requires-body=0,\s*max-size=0,\s*timeout=10,/m
    );
    assert.match(
        sgmodule,
        /^quark_signin\s*=\s*type=cron,\s*cronexp="\{\{\{cron\}\}\}",\s*wake-system=true,\s*timeout=60,/m
    );
    assert.match(sgmodule, /^quark_panel\s*=\s*type=generic,\s*timeout=60,/m);
    assert.match(sgmodule, /^quark_catchup_start\s*=\s*type=event,\s*event-name=engine-started,\s*timeout=60,/m);
    assert.match(sgmodule, /^quark_catchup_net\s*=\s*type=event,\s*event-name=network-changed,\s*timeout=60,/m);

    const panelLine = sgmodule.match(/^quark_panel\s*=\s*script-name=([a-z_]+),.+$/m);
    assert.ok(panelLine, '应声明 [Panel] quark_panel');
    assert.match(sgmodule, new RegExp(`^${panelLine[1]}\\s*=\\s*type=generic`, 'm'));
    assert.doesNotMatch(panelLine[0], /\bstyle=/);
    assert.match(panelLine[0], /\bicon=icloud\.fill\b/);
    assert.match(panelLine[0], /\bicon-color=#2B7BFF\b/);
});

test('quark 超时预算与并发锁 TTL 嵌套正确', () => {
    const sgmodule = readFile('sgmodule');
    const signinSrc = readFile('signin');

    const moduleTimeout = Number(sgmodule.match(/quark_signin\s*=[^\n]*timeout=(\d+)/)[1]);
    const catchupStartTimeout = Number(sgmodule.match(/quark_catchup_start\s*=[^\n]*timeout=(\d+)/)[1]);
    const catchupNetTimeout = Number(sgmodule.match(/quark_catchup_net\s*=[^\n]*timeout=(\d+)/)[1]);
    const requestTimeout = Number(signinSrc.match(/const REQUEST_TIMEOUT = (\d+);/)[1]);
    const lockTtl = Number(signinSrc.match(/const RUN_LOCK_TTL = (\d+);/)[1]);

    assert.ok(requestTimeout >= 1 && requestTimeout <= 15, `REQUEST_TIMEOUT (${requestTimeout}) 必须以秒为单位`);
    assert.ok(requestTimeout * 4 < moduleTimeout);
    assert.ok(lockTtl > moduleTimeout * 1000);
    assert.ok(lockTtl > catchupStartTimeout * 1000);
    assert.ok(lockTtl > catchupNetTimeout * 1000);
});

test('quark 远程 script-path 全部指向 smileyxy/jd_surge/main/quark 且本地存在', () => {
    const sgmodule = readFile('sgmodule');
    const urls = [...sgmodule.matchAll(/script-path=(https:\/\/\S+?)(?:,|\s|$)/g)].map((m) => m[1]);
    assert.equal(urls.length, 5);

    for (const url of urls) {
        assert.match(
            url,
            /^https:\/\/raw\.githubusercontent\.com\/smileyxy\/jd_surge\/main\/quark\/(quark_gettoken|quark_signin)\.js$/
        );
        const fileName = path.basename(url);
        assert.ok(fs.existsSync(path.join(ROOT, 'quark', fileName)), `本地缺少 ${fileName}`);
    }
});

test('quark 脚本不包含 Loon/QX 残留 API 且不混入 IBL_ 键前缀', () => {
    for (const key of ['gettoken', 'signin']) {
        const src = readFile(key);
        for (const forbidden of ['$loon', '$task', '$notify', '$base64', '$prefs', 'IBL_']) {
            assert.equal(src.includes(forbidden), false, `${key} 不应包含 ${forbidden}`);
        }
    }
});

// ============= 2. quark_gettoken.js 沙箱测试 =============

test('quark_gettoken：从 URL Query 提取凭证、保留百分号编码与 fr=ios 并脱敏通知', async () => {
    const encodedKps = 'abc%2Bdef%2F123456%3D%3D';
    const encodedSign = 'sig%2Bxyz%2F789%3D';
    const vcode = '111111111';

    const res = await runGetToken({
        url: `https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?pr=ucpro&fr=ios&kps=${encodedKps}&sign=${encodedSign}&vcode=${vcode}`
    });

    assert.equal(res.doneCount, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(res.donePayload)), {});
    assert.deepEqual(JSON.parse(res.store.QUARK_Creds_1), {
        kps: encodedKps,
        sign: encodedSign,
        vcode,
        pr: 'ucpro',
        fr: 'ios'
    });
    assert.equal(res.notifications.length, 1);
    assert.equal(res.notifications[0].subtitle, '账号1 已更新');
    assert.equal(res.notifications[0].body.includes(encodedKps), false);
    assert.equal(res.logs.join('\n').includes(encodedKps), false);
});

test('quark_gettoken：从请求头提取原始 Base64 并自动编码为 Query 安全格式', async () => {
    const rawKps = 'header+kps/value==';
    const rawSign = 'header+sign/value=';
    const rawVcode = '999888777';

    const res = await runGetToken({
        url: 'https://drive-m.quark.cn/1/clouddrive/file/sort',
        headers: {
            'X-U-KPS-WG': rawKps,
            'x-u-sign-wg': rawSign,
            'X-U-VCode': rawVcode
        }
    });

    assert.equal(res.doneCount, 1);
    assert.deepEqual(JSON.parse(res.store.QUARK_Creds_1), {
        kps: encodeURIComponent(rawKps),
        sign: encodeURIComponent(rawSign),
        vcode: rawVcode,
        pr: 'ucpro',
        fr: 'android'
    });
    assert.equal(res.notifications.length, 1);
});

test('quark_gettoken：槽位切换、占位符回退及保留旧 user 备注', async () => {
    const resSlot2 = await runGetToken({
        argument: 'slot=2',
        url: 'https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?kps=kps_slot2_abcdef&sign=sig2&vcode=v2'
    });
    assert.equal(JSON.parse(resSlot2.store.QUARK_Creds_2).kps, 'kps_slot2_abcdef');
    assert.equal(resSlot2.store.QUARK_Creds_1, undefined);
    assert.equal(resSlot2.notifications[0].subtitle, '账号2 已更新');

    const resFallback = await runGetToken({
        argument: 'slot={{{capture_slot}}}',
        store: {
            QUARK_CaptureSlot: '3',
            QUARK_Creds_3: 'user=老账号; kps=old_kps_123456; sign=old_sig; vcode=old_vc'
        },
        url: 'https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?kps=new_kps_123456&sign=new_sig&vcode=new_vc'
    });
    assert.deepEqual(JSON.parse(resFallback.store.QUARK_Creds_3), {
        kps: 'new_kps_123456',
        sign: 'new_sig',
        vcode: 'new_vc',
        pr: 'ucpro',
        fr: 'android',
        user: '老账号'
    });
});

test('quark_gettoken：凭证相同跳过、同 kps 仅改签名静默更新、缺字段静默、写失败告警', async () => {
    const initial = JSON.stringify({
        kps: 'kps_same_12345678',
        sign: 'sign_v1',
        vcode: 'v1',
        pr: 'ucpro',
        fr: 'ios'
    });

    const sameRes = await runGetToken({
        store: { QUARK_Creds_1: initial },
        url: 'https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?pr=ucpro&fr=ios&kps=kps_same_12345678&sign=sign_v1&vcode=v1'
    });
    assert.equal(sameRes.notifications.length, 0);
    assert.equal(sameRes.store.QUARK_Creds_1, initial);

    const signUpdated = await runGetToken({
        store: { QUARK_Creds_1: initial },
        url: 'https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?pr=ucpro&fr=ios&kps=kps_same_12345678&sign=sign_v2&vcode=v2'
    });
    assert.equal(signUpdated.notifications.length, 0, '同账号仅更新 sign/vcode 时静默不弹窗');
    assert.equal(JSON.parse(signUpdated.store.QUARK_Creds_1).sign, 'sign_v2');

    const missingField = await runGetToken({
        url: 'https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?kps=only_kps'
    });
    assert.equal(missingField.doneCount, 1);
    assert.equal(missingField.notifications.length, 0);
    assert.equal(Object.keys(missingField.store).length, 0);

    const writeFail = await runGetToken({
        url: 'https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?kps=kps_fail_123456&sign=s&vcode=v',
        writeOk: false
    });
    assert.equal(writeFail.notifications.length, 1);
    assert.equal(writeFail.notifications[0].subtitle, '账号1 保存失败');
});

// ============= 3. quark_signin.js 沙箱测试 =============

test('quark_signin：未签到时先 GET info 再 POST sign、保留编码、格式化容量与写 QUARK_LastRun', async () => {
    const creds1 = {
        kps: 'kps%2Bencoded%2F01%3D%3D',
        sign: 'sign%2Bencoded%3D',
        vcode: 'vc123456',
        pr: 'ucpro',
        fr: 'ios',
        user: '主号'
    };

    const res = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=all',
        store: { QUARK_Creds_1: JSON.stringify(creds1) },
        httpHandler: (method, opts, cb) => {
            assert.equal(opts.timeout, 8, 'Surge timeout 必须为 8 秒');
            assert.ok(opts.url.includes('kps=kps%2Bencoded%2F01%3D%3D'), 'URL 中的百分号编码不得被二次编码');
            assert.ok(opts.url.includes('fr=ios'), '应保留抓取到的 fr=ios');

            if (method === 'GET' && opts.url.includes('/capacity/growth/info?')) {
                cb(null, { status: 200 }, JSON.stringify({
                    data: {
                        '88VIP': true,
                        total_capacity: 6 * 1024 * 1024 * 1024 * 1024,
                        cap_composition: { sign_reward: 500 * 1024 * 1024 },
                        cap_sign: {
                            sign_daily: false,
                            sign_daily_reward: 0,
                            sign_progress: 3,
                            sign_target: 7
                        }
                    }
                }));
            } else if (method === 'POST' && opts.url.includes('/capacity/growth/sign?')) {
                assert.equal(opts.body, '{"sign_cyclic":true}');
                cb(null, { status: 200 }, JSON.stringify({
                    data: { sign_daily_reward: 50 * 1024 * 1024 }
                }));
            } else {
                cb('unexpected request', null, '');
            }
        }
    });

    assert.equal(res.doneCount, 1);
    assert.equal(res.requests.length, 2);
    assert.equal(res.notifications.length, 1);
    assert.equal(res.notifications[0].title, '夸克网盘签到');
    assert.equal(res.notifications[0].subtitle, '今日 +50.00 MB · 连签 4/7');
    assert.equal(
        res.notifications[0].body,
        '签到：今日 +50.00 MB · 连签 4/7\n容量：6.00 TB · 累计 +500.00 MB'
    );
    assert.equal(res.logs.join('\n').includes(creds1.kps), false);

    const lastRun = JSON.parse(res.store.QUARK_LastRun);
    assert.equal(lastRun.gainedBytes, 50 * 1024 * 1024);
    assert.equal(lastRun.signedCount, 1);
    assert.equal(lastRun.hasError, false);
    assert.equal(lastRun.accounts.length, 1);
});

test('quark_signin：今日已签到只发 GET 不发 POST 且 gainedBytes 为 0', async () => {
    const res = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=all',
        store: {
            QUARK_Creds_1: JSON.stringify({
                kps: 'kps_signed_123456',
                sign: 'sig1',
                vcode: 'vc1'
            })
        },
        httpHandler: (method, opts, cb) => {
            assert.equal(method, 'GET');
            cb(null, { status: 200 }, JSON.stringify({
                data: {
                    '88VIP': false,
                    total_capacity: 1024 * 1024 * 1024 * 1024,
                    cap_composition: { sign_reward: 128 * 1024 * 1024 },
                    cap_sign: {
                        sign_daily: true,
                        sign_daily_reward: 20 * 1024 * 1024,
                        sign_progress: 5,
                        sign_target: 7
                    }
                }
            }));
        }
    });

    assert.equal(res.doneCount, 1);
    assert.equal(res.requests.length, 1);
    assert.equal(res.notifications[0].subtitle, '今日已签 · 连签 5/7');
    assert.match(res.notifications[0].body, /^签到：已签 \+20\.00 MB · 连签 5\/7/);
    assert.equal(JSON.parse(res.store.QUARK_LastRun).gainedBytes, 0);
});

test('quark_signin：兼容原青龙分号格式与多账号故障隔离', async () => {
    const res = await runSignIn({
        argument: 'mode=cron&account_count=3&notify_mode=all',
        store: {
            QUARK_Creds_1: 'user=张三; kps=raw+kps/1==; sign=raw+sig/1=; vcode=123456;',
            QUARK_Creds_2: '{bad json'
            // QUARK_Creds_3 缺失
        },
        httpHandler: (method, opts, cb) => {
            assert.ok(opts.url.includes('kps=raw%2Bkps%2F1%3D%3D'), '青龙分号格式里的原始 Base64 应被正确编码');
            if (method === 'GET') {
                cb(null, { status: 200 }, JSON.stringify({
                    data: {
                        '88VIP': false,
                        total_capacity: 2 * 1024 * 1024 * 1024 * 1024,
                        cap_composition: { sign_reward: 10 * 1024 * 1024 },
                        cap_sign: { sign_daily: true, sign_daily_reward: 10 * 1024 * 1024, sign_progress: 1, sign_target: 7 }
                    }
                }));
            }
        }
    });

    assert.equal(res.doneCount, 1);
    assert.equal(res.requests.length, 1);
    const lastRun = JSON.parse(res.store.QUARK_LastRun);
    assert.equal(lastRun.hasError, true);
    assert.match(res.notifications[0].body, /账号1\(张三·普通用户\)：今日已签 \+10\.00 MB \(1\/7\)/);
    assert.match(res.notifications[0].body, /账号2：凭证格式错误/);
    assert.match(res.notifications[0].body, /账号3：未配置凭证/);
});

test('quark_signin：4 种 notify_mode 在已签 / 新签到 / 失败场景下行为准确', async () => {
    const storeBase = {
        QUARK_Creds_1: JSON.stringify({ kps: 'kps_notify_123456', sign: 's', vcode: 'v' })
    };

    const makeHandler = (scenario) => (method, opts, cb) => {
        if (scenario === 'fail') {
            cb(null, { status: 200 }, JSON.stringify({ status: 500, message: '参数无效' }));
            return;
        }
        if (method === 'GET') {
            cb(null, { status: 200 }, JSON.stringify({
                data: {
                    '88VIP': false,
                    total_capacity: 1024 * 1024 * 1024,
                    cap_composition: { sign_reward: 0 },
                    cap_sign: {
                        sign_daily: scenario === 'already',
                        sign_daily_reward: 1024 * 1024,
                        sign_progress: 1,
                        sign_target: 7
                    }
                }
            }));
        } else if (method === 'POST') {
            cb(null, { status: 200 }, JSON.stringify({
                data: { sign_daily_reward: 32 * 1024 * 1024 }
            }));
        }
    };

    const allAlready = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=all',
        store: { ...storeBase },
        httpHandler: makeHandler('already')
    });
    assert.equal(allAlready.notifications.length, 1);

    const smartAlready = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=smart',
        store: { ...storeBase },
        httpHandler: makeHandler('already')
    });
    assert.equal(smartAlready.notifications.length, 0);

    const smartGain = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=smart',
        store: { ...storeBase },
        httpHandler: makeHandler('gain')
    });
    assert.equal(smartGain.notifications.length, 1);

    const errorGain = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=error',
        store: { ...storeBase },
        httpHandler: makeHandler('gain')
    });
    assert.equal(errorGain.notifications.length, 0);

    const errorFail = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=error',
        store: { ...storeBase },
        httpHandler: makeHandler('fail')
    });
    assert.equal(errorFail.notifications.length, 1);

    const offFail = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=off',
        store: { ...storeBase },
        httpHandler: makeHandler('fail')
    });
    assert.equal(offFail.notifications.length, 0);
});

test('quark_signin：Panel 自动刷新只读本地状态（零请求），按钮点击立即签到并更新面板', async () => {
    const store = {
        QUARK_Creds_1: JSON.stringify({ kps: 'kps_panel_secret_123456', sign: 's', vcode: 'v', user: '测试号' })
    };

    const autoRefresh = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'quark_panel' },
        store
    });
    assert.equal(autoRefresh.doneCount, 1);
    assert.equal(autoRefresh.requests.length, 0);
    assert.equal(autoRefresh.notifications.length, 0);
    assert.equal(autoRefresh.donePayload.title, '夸克网盘 · 待签到');
    assert.equal(autoRefresh.donePayload.icon, 'icloud.fill');
    assert.equal(autoRefresh.donePayload['icon-color'], '#2B7BFF');
    assert.equal(
        autoRefresh.donePayload.content,
        '状态：凭证已就绪，今日待签到\n提示：点击右上角按钮立即执行'
    );

    const buttonTrigger = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'quark_panel' },
        trigger: 'button',
        now: new Date(2026, 11, 5, 15, 43, 2),
        store,
        httpHandler: (method, opts, cb) => {
            if (method === 'GET') {
                cb(null, { status: 200 }, JSON.stringify({
                    data: {
                        '88VIP': false,
                        total_capacity: 1024 * 1024 * 1024,
                        cap_composition: { sign_reward: 0 },
                        cap_sign: { sign_daily: false, sign_progress: 0, sign_target: 7 }
                    }
                }));
            } else {
                cb(null, { status: 200 }, JSON.stringify({
                    data: { sign_daily_reward: 64 * 1024 * 1024 }
                }));
            }
        }
    });
    assert.equal(buttonTrigger.doneCount, 1);
    assert.equal(buttonTrigger.requests.length, 2);
    assert.equal(buttonTrigger.notifications.length, 0);
    assert.equal(buttonTrigger.donePayload.title, '夸克网盘 · 已签到');
    assert.equal(buttonTrigger.donePayload.icon, 'icloud.fill');
    assert.equal(buttonTrigger.donePayload['icon-color'], '#34C759');
    assert.equal(
        buttonTrigger.donePayload.content,
        '签到：今日 +64.00 MB · 连签 1/7\n容量：1.00 GB · 累计 +0.00 B\n时间：12-05 15:43 · 普通'
    );
    assert.ok(store.QUARK_LastRun);

    // 自动刷新与按钮点击后产出完全一致的排版
    const afterRefresh = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'quark_panel' },
        now: new Date(2026, 11, 5, 16, 0, 0),
        store
    });
    assert.equal(afterRefresh.donePayload.title, buttonTrigger.donePayload.title);
    assert.equal(afterRefresh.donePayload.content, buttonTrigger.donePayload.content);
});

// ============= 4. 漏跑自动补跑与网络异常处理测试 =============

test('quark_signin catchup：未到定时点跳过、过定时点正常补跑并显示 [补跑] 标记', async () => {
    const creds = JSON.stringify({ kps: 'kps_catchup_123456', sign: 's', vcode: 'v' });

    const earlyRes = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'engine-started' },
        now: new Date(2026, 11, 5, 8, 59, 59),
        store: { QUARK_Creds_1: creds }
    });
    assert.equal(earlyRes.doneCount, 1);
    assert.equal(earlyRes.requests.length, 0);
    assert.equal(earlyRes.store.QUARK_LastRun, undefined);

    const store = { QUARK_Creds_1: creds };
    const catchupRes = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'engine-started' },
        now: new Date(2026, 11, 5, 10, 15, 0),
        store,
        httpHandler: (method, opts, cb) => {
            if (method === 'GET') {
                cb(null, { status: 200 }, JSON.stringify({
                    data: {
                        '88VIP': false,
                        total_capacity: 1024 * 1024 * 1024,
                        cap_composition: { sign_reward: 0 },
                        cap_sign: { sign_daily: false, sign_progress: 1, sign_target: 7 }
                    }
                }));
            } else {
                cb(null, { status: 200 }, JSON.stringify({
                    data: { sign_daily_reward: 16 * 1024 * 1024 }
                }));
            }
        }
    });
    assert.equal(catchupRes.doneCount, 1);
    assert.equal(catchupRes.requests.length, 2);
    assert.equal(catchupRes.notifications[0].title, '夸克网盘签到（补跑）');
    assert.equal(store.QUARK_RunLock, '');
    const lastRun = JSON.parse(store.QUARK_LastRun);
    assert.equal(lastRun.date, '2026-12-05');
    assert.equal(lastRun.source, 'catchup');

    const panelRes = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'quark_panel' },
        now: new Date(2026, 11, 5, 11, 0, 0),
        store
    });
    assert.equal(panelRes.donePayload.title, '夸克网盘 · 已签到');
    assert.match(panelRes.donePayload.content, /时间：12-05 10:15 \[补跑\] · 普通/);
});

test('quark_signin catchup：周几匹配、今日已跑跳过（含失败/旧格式）、断网跳过与并发锁', async () => {
    const creds = JSON.stringify({ kps: 'kps_catchup_guard_1234', sign: 's', vcode: 'v' });
    const sunday = new Date(2026, 11, 6, 10, 0, 0);
    assert.equal(sunday.getDay(), 0);

    const dowSkip = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * 1-5&account_count=1&notify_mode=all',
        event: { name: 'engine-started' },
        now: sunday,
        store: { QUARK_Creds_1: creds }
    });
    assert.equal(dowSkip.requests.length, 0);

    const saturday = new Date(2026, 11, 5, 11, 0, 0);
    for (const record of [
        { date: '2026-12-05', time: '2026-12-05 09:00:05', hasError: false },
        { date: '2026-12-05', time: '2026-12-05 09:05:10', hasError: true },
        { time: '2026-12-05 09:00:01', hasError: false }
    ]) {
        const ranSkip = await runSignIn({
            argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
            event: { name: 'network-changed' },
            network: { v4: { primaryAddress: '192.168.1.3' }, v6: { primaryAddress: null } },
            now: saturday,
            store: { QUARK_Creds_1: creds, QUARK_LastRun: JSON.stringify(record) }
        });
        assert.equal(ranSkip.requests.length, 0);
    }

    const netStore = { QUARK_Creds_1: creds };
    const offline = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'network-changed' },
        network: { v4: { primaryAddress: null }, v6: { primaryAddress: null } },
        now: saturday,
        store: netStore
    });
    assert.equal(offline.requests.length, 0);
    assert.equal(netStore.QUARK_LastRun, undefined);

    const activeLock = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'network-changed' },
        now: saturday,
        store: { QUARK_Creds_1: creds, QUARK_RunLock: String(saturday.getTime() - 5000) }
    });
    assert.equal(activeLock.requests.length, 0);

    const expiredStore = { QUARK_Creds_1: creds, QUARK_RunLock: String(saturday.getTime() - 95000) };
    const expiredPass = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'network-changed' },
        network: { v4: { primaryAddress: '192.168.1.3' }, v6: { primaryAddress: null } },
        now: saturday,
        store: expiredStore,
        httpHandler: (method, opts, cb) => {
            cb(null, { status: 200 }, JSON.stringify({
                data: {
                    '88VIP': false,
                    total_capacity: 1024,
                    cap_composition: { sign_reward: 0 },
                    cap_sign: { sign_daily: true, sign_daily_reward: 1024, sign_progress: 1, sign_target: 7 }
                }
            }));
        }
    });
    assert.equal(expiredPass.requests.length, 1);
    assert.equal(expiredStore.QUARK_RunLock, '');
});

test('quark_signin：网络异常与 HTTP 500 不挂起，正确标记失败并调用 $done()', async () => {
    const res = await runSignIn({
        argument: 'mode=cron&account_count=2&notify_mode=all',
        store: {
            QUARK_Creds_1: JSON.stringify({ kps: 'kps_err_1_123456', sign: 's1', vcode: 'v1' }),
            QUARK_Creds_2: JSON.stringify({ kps: 'kps_err_2_123456', sign: 's2', vcode: 'v2' })
        },
        httpHandler: (method, opts, cb) => {
            if (opts.url.includes('kps_err_1')) {
                cb('Request timeout', null, '');
            } else {
                cb(null, { status: 500 }, 'Internal Server Error');
            }
        }
    });

    assert.equal(res.doneCount, 1);
    const lastRun = JSON.parse(res.store.QUARK_LastRun);
    assert.equal(lastRun.hasError, true);
    assert.equal(res.notifications.length, 1);
    assert.match(res.notifications[0].body, /获取成长信息失败: 请求异常 - Request timeout/);
    assert.match(res.notifications[0].body, /获取成长信息失败: HTTP 500/);
});

function calcDisplayWidth(line) {
    let w = 0;
    for (let i = 0; i < line.length; i++) {
        const code = line.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < line.length) {
            w += 2;
            i++;
        } else {
            w += code > 0x7f ? 2 : 1;
        }
    }
    return w;
}

test('panel：夸克各状态排版单行宽度均 <= 33 半角单位，并支持昨日回退待签到与旧版兼容', async () => {
    const assertLinesFit = (payload) => {
        for (const line of payload.content.split('\n')) {
            assert.ok(
                calcDisplayWidth(line) <= 33,
                `单行过长(${calcDisplayWidth(line)} > 33): "${line}"`
            );
        }
    };

    // 1. 未配置与凭证格式错误
    const missingRes = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'quark_panel' },
        store: {}
    });
    assert.equal(missingRes.donePayload.title, '夸克网盘 · 未配置');
    assert.equal(missingRes.donePayload['icon-color'], '#FF9500');
    assertLinesFit(missingRes.donePayload);

    const invalidRes = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'quark_panel' },
        store: { QUARK_Creds_1: 'kps=only_kps' }
    });
    assert.equal(invalidRes.donePayload.title, '夸克网盘 · 异常');
    assert.equal(invalidRes.donePayload['icon-color'], '#FF3B30');
    assertLinesFit(invalidRes.donePayload);

    // 2. 88VIP + 补跑最长单行组合
    const creds = JSON.stringify({ kps: 'kps_width_123456', sign: 's', vcode: 'v' });
    const vipStore = { QUARK_Creds_1: creds };
    await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'engine-started' },
        now: new Date(2026, 11, 5, 10, 15, 0),
        store: vipStore,
        httpHandler: (method, opts, cb) => {
            if (method === 'GET') {
                cb(null, { status: 200 }, JSON.stringify({
                    data: {
                        '88VIP': true,
                        total_capacity: 6.02 * 1024 * 1024 * 1024 * 1024,
                        cap_composition: { sign_reward: 19.9 * 1024 * 1024 * 1024 },
                        cap_sign: { sign_daily: false, sign_progress: 3, sign_target: 7 }
                    }
                }));
            } else {
                cb(null, { status: 200 }, JSON.stringify({
                    data: { sign_daily_reward: 20 * 1024 * 1024 }
                }));
            }
        }
    });

    const vipPanel = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'quark_panel' },
        now: new Date(2026, 11, 5, 12, 0, 0),
        store: vipStore
    });
    assert.equal(vipPanel.donePayload.title, '夸克网盘 · 已签到');
    assert.match(vipPanel.donePayload.content, /时间：12-05 10:15 \[补跑\] · 88VIP/);
    assertLinesFit(vipPanel.donePayload);

    // 3. 昨日 LastRun：只读刷新标题回退为 待签到（蓝色）
    const nextDayPanel = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'quark_panel' },
        now: new Date(2026, 11, 6, 8, 30, 0),
        store: vipStore
    });
    assert.equal(nextDayPanel.donePayload.title, '夸克网盘 · 待签到');
    assert.equal(nextDayPanel.donePayload['icon-color'], '#2B7BFF');
    assertLinesFit(nextDayPanel.donePayload);

    // 4. 运行报错状态（长错误信息截断不超宽）
    const errStore = { QUARK_Creds_1: creds };
    const errPanel = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'quark_panel' },
        trigger: 'button',
        now: new Date(2026, 11, 6, 9, 0, 0),
        store: errStore,
        httpHandler: (method, opts, cb) => {
            cb('超长的网络连接超时异常信息用于测试宽度截断是否准确生效', null, '');
        }
    });
    assert.equal(errPanel.donePayload.title, '夸克网盘 · 异常');
    assert.equal(errPanel.donePayload['icon-color'], '#FF3B30');
    assertLinesFit(errPanel.donePayload);

    // 5. 旧版不含 accounts 字段的 LastRun 平滑兼容
    const legacyPanel = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'quark_panel' },
        now: new Date(2026, 11, 6, 10, 0, 0),
        store: {
            QUARK_Creds_1: creds,
            QUARK_LastRun: JSON.stringify({
                date: '2026-12-06',
                time: '2026-12-06 09:00:01',
                gainedBytes: 20 * 1024 * 1024,
                hasError: false,
                results: ['账号1(88VIP): 签到成功 +20.00 MB (3/7) | 总容量 6.02 TB']
            })
        }
    });
    assert.equal(legacyPanel.donePayload.title, '夸克网盘 · 已签到');
    assertLinesFit(legacyPanel.donePayload);
});
