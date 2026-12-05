/**
 * i百联 Surge 专用模块与脚本的静态检查 + vm 沙箱端到端测试。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const FILES = {
    sgmodule: path.join(ROOT, 'ibailian', 'ibailian_signin.sgmodule'),
    gettoken: path.join(ROOT, 'ibailian', 'ibailian_gettoken.js'),
    signin: path.join(ROOT, 'ibailian', 'ibailian_signin.js'),
    readme: path.join(ROOT, 'ibailian', 'README.md')
};

function readFile(key) {
    return fs.readFileSync(FILES[key], 'utf8');
}

function runGetToken(options = {}) {
    const {
        store = {},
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
        $request: { headers },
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
            () => reject(new Error(`ibailian_gettoken.js did not call $done() within ${timeoutMs}ms`)),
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
        postHandler,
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
        isNaN,
        encodeURIComponent,
        decodeURIComponent,
        // 故意不注入 atob / btoa / $base64，以贴近 Surge JSC 运行环境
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
            post: (opts, cb) => {
                requests.push(opts);
                if (!postHandler) {
                    cb('unexpected http call', null, '');
                    return;
                }
                setTimeout(() => postHandler(opts, cb), 0);
            }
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
            () => reject(new Error(`ibailian_signin.js did not call $done() within ${timeoutMs}ms`)),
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

function encodeBase64WithPadding(obj, targetPadCount) {
    const data = { ...obj };
    let b64 = Buffer.from(JSON.stringify(data), 'utf8').toString('base64');
    let pad = '';
    while (
        (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0) !== targetPadCount
    ) {
        pad += ' ';
        data._pad = pad;
        b64 = Buffer.from(JSON.stringify(data), 'utf8').toString('base64');
    }
    return b64;
}

// ============= 1. 模块与脚本静态检查 =============

test('ibailian 模块元数据、MITM 与 Panel 语法符合 Surge 规范', () => {
    const sgmodule = readFile('sgmodule');

    assert.match(sgmodule, /^#!name=i百联每日签到/m);
    assert.match(sgmodule, /^#!system=ios$/m);
    assert.match(sgmodule, /^#!arguments=cron:0 9 \* \* \*,account_count:1,capture_slot:1,notify_mode:all$/m);
    assert.match(sgmodule, /^#!arguments-desc=.+/m);
    assert.match(sgmodule, /\[MITM\][\s\S]*hostname\s*=\s*%APPEND%\s*mh5\.bl\.com/);

    // [Script] 使用 Surge 语法
    assert.match(
        sgmodule,
        /^ibailian_gettoken\s*=\s*type=http-request,\s*pattern=\^https\?:\\\/\\\/mh5\\\.bl\\\.com\\\/h5_gateway\\\/,\s*requires-body=0,\s*max-size=0,\s*timeout=10,/m
    );
    assert.match(
        sgmodule,
        /^ibailian_signin\s*=\s*type=cron,\s*cronexp="\{\{\{cron\}\}\}",\s*wake-system=true,\s*timeout=60,/m
    );
    assert.match(
        sgmodule,
        /^ibailian_panel\s*=\s*type=generic,\s*timeout=60,/m
    );
    assert.match(
        sgmodule,
        /^ibailian_catchup_start\s*=\s*type=event,\s*event-name=engine-started,\s*timeout=60,/m
    );
    assert.match(
        sgmodule,
        /^ibailian_catchup_net\s*=\s*type=event,\s*event-name=network-changed,\s*timeout=60,/m
    );

    // [Panel] 引用存在的 script-name，且不混用 style= 与 icon=
    const panelLine = sgmodule.match(/^ibailian_panel\s*=\s*script-name=([a-z_]+),.+$/m);
    assert.ok(panelLine, '应声明 [Panel] ibailian_panel');
    assert.match(sgmodule, new RegExp(`^${panelLine[1]}\\s*=\\s*type=generic`, 'm'));
    assert.doesNotMatch(panelLine[0], /\bstyle=/);
    assert.match(panelLine[0], /\bicon=gift\.fill\b/);
    assert.match(panelLine[0], /\bicon-color=#FF6B35\b/);
});

test('ibailian 超时预算与并发锁 TTL 嵌套正确', () => {
    const sgmodule = readFile('sgmodule');
    const signinSrc = readFile('signin');

    const moduleTimeout = Number(sgmodule.match(/ibailian_signin\s*=[^\n]*timeout=(\d+)/)[1]);
    const catchupStartTimeout = Number(sgmodule.match(/ibailian_catchup_start\s*=[^\n]*timeout=(\d+)/)[1]);
    const catchupNetTimeout = Number(sgmodule.match(/ibailian_catchup_net\s*=[^\n]*timeout=(\d+)/)[1]);
    const requestTimeout = Number(signinSrc.match(/const REQUEST_TIMEOUT = (\d+);/)[1]);
    const lockTtl = Number(signinSrc.match(/const RUN_LOCK_TTL = (\d+);/)[1]);

    assert.ok(requestTimeout >= 1 && requestTimeout <= 15, `REQUEST_TIMEOUT (${requestTimeout}) 必须以秒为单位`);
    assert.ok(requestTimeout * 4 < moduleTimeout, `单次请求超时 ${requestTimeout}s 需远小于模块 timeout=${moduleTimeout}s`);
    assert.ok(lockTtl > moduleTimeout * 1000, `RUN_LOCK_TTL (${lockTtl}ms) 需大于 ibailian_signin timeout (${moduleTimeout}s)`);
    assert.ok(lockTtl > catchupStartTimeout * 1000, `RUN_LOCK_TTL (${lockTtl}ms) 需大于 engine-started timeout (${catchupStartTimeout}s)`);
    assert.ok(lockTtl > catchupNetTimeout * 1000, `RUN_LOCK_TTL (${lockTtl}ms) 需大于 network-changed timeout (${catchupNetTimeout}s)`);
});

test('ibailian 远程 script-path 全部指向 smileyxy/jd_surge/main/ibailian 且本地存在', () => {
    const sgmodule = readFile('sgmodule');
    const urls = [...sgmodule.matchAll(/script-path=(https:\/\/\S+?)(?:,|\s|$)/g)].map((m) => m[1]);
    assert.equal(urls.length, 5);

    for (const url of urls) {
        assert.match(url, /^https:\/\/raw\.githubusercontent\.com\/smileyxy\/jd_surge\/main\/ibailian\/(ibailian_gettoken|ibailian_signin)\.js$/);
        const fileName = path.basename(url);
        assert.ok(fs.existsSync(path.join(ROOT, 'ibailian', fileName)), `本地缺少 ${fileName}`);
    }
});

test('ibailian 两个脚本不包含 Loon / QX 残留 API', () => {
    for (const key of ['gettoken', 'signin']) {
        const src = readFile(key);
        for (const forbidden of ['$loon', '$task', '$notify', '$base64', '$prefs']) {
            assert.equal(src.includes(forbidden), false, `${key} 不应包含 ${forbidden}`);
        }
    }
});

// ============= 2. ibailian_gettoken.js 沙箱测试 =============

test('gettoken：默认写入槽位 1，header 大小写无关，通知与日志均脱敏', async () => {
    const rawToken = 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
    const res = await runGetToken({
        headers: {
            MemberToken: rawToken,
            DeviceKey: 'dev-key-1',
            'SM-DeviceID': 'sm-id-1'
        }
    });

    assert.equal(res.doneCount, 1);
    assert.equal(typeof res.donePayload, 'object');
    assert.notEqual(res.donePayload, null);
    assert.deepEqual(JSON.parse(JSON.stringify(res.donePayload)), {});
    assert.deepEqual(JSON.parse(res.store.IBL_Creds_1), {
        membertoken: rawToken,
        devicekey: 'dev-key-1',
        smDeviceid: 'sm-id-1'
    });
    assert.equal(res.notifications.length, 1);
    assert.equal(res.notifications[0].subtitle, '账号1 已更新');
    assert.equal(res.notifications[0].body.includes(rawToken), false, '通知不能暴露完整 token');
    assert.equal(res.logs.join('\n').includes(rawToken), false, '日志不能暴露完整 token');
});

test('gettoken：通过 $argument="slot=2" 写入槽位 2，未展开占位符时回退 IBL_CaptureSlot', async () => {
    const token2 = '2222222222aaaaaaaabbbbbbbbccccccccdddddddd';
    const resArg = await runGetToken({
        argument: 'slot=2',
        headers: { membertoken: token2 }
    });
    assert.equal(JSON.parse(resArg.store.IBL_Creds_2).membertoken, token2);
    assert.equal(resArg.store.IBL_Creds_1, undefined);
    assert.equal(resArg.notifications[0].subtitle, '账号2 已更新');

    const token3 = '3333333333aaaaaaaabbbbbbbbccccccccdddddddd';
    const resFallback = await runGetToken({
        argument: 'slot={{{capture_slot}}}',
        store: { IBL_CaptureSlot: '3' },
        headers: { membertoken: token3 }
    });
    assert.equal(JSON.parse(resFallback.store.IBL_Creds_3).membertoken, token3);
    assert.equal(resFallback.notifications[0].subtitle, '账号3 已更新');
});

test('gettoken：凭证一致跳过；仅设备标识变更时静默更新不弹通知', async () => {
    const token = '111111222222333333444444555555666666';
    const initial = JSON.stringify({ membertoken: token, devicekey: 'd1', smDeviceid: 's1' });

    const sameRes = await runGetToken({
        store: { IBL_Creds_1: initial },
        headers: { membertoken: token, devicekey: 'd1', 'sm-deviceid': 's1' }
    });
    assert.equal(sameRes.notifications.length, 0);
    assert.equal(sameRes.store.IBL_Creds_1, initial);

    const deviceChangedRes = await runGetToken({
        store: { IBL_Creds_1: initial },
        headers: { membertoken: token, devicekey: 'd2', 'sm-deviceid': 's2' }
    });
    assert.equal(deviceChangedRes.notifications.length, 0);
    assert.deepEqual(JSON.parse(deviceChangedRes.store.IBL_Creds_1), {
        membertoken: token,
        devicekey: 'd2',
        smDeviceid: 's2'
    });
});

test('gettoken：缺少 membertoken 静默退出；写入失败弹出失败通知', async () => {
    const noTokenRes = await runGetToken({
        headers: { devicekey: 'd1' }
    });
    assert.equal(noTokenRes.doneCount, 1);
    assert.equal(noTokenRes.notifications.length, 0);
    assert.equal(Object.keys(noTokenRes.store).length, 0);

    const writeFailRes = await runGetToken({
        headers: { membertoken: 'tok_abcdef1234567890' },
        writeOk: false
    });
    assert.equal(writeFailRes.doneCount, 1);
    assert.equal(writeFailRes.notifications.length, 1);
    assert.equal(writeFailRes.notifications[0].subtitle, '账号1 保存失败');
});

// ============= 3. ibailian_signin.js 沙箱测试 =============

test('signin：明文 JSON 签到 + 仅执行未完成任务 + timeout 为 8 秒 + 写 IBL_LastRun', async () => {
    const creds1 = {
        membertoken: 'tok_account_1_secret_value',
        devicekey: 'dk1',
        smDeviceid: 'sm1'
    };

    const res = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=all',
        store: { IBL_Creds_1: JSON.stringify(creds1) },
        postHandler: (opts, cb) => {
            assert.equal(opts.timeout, 8, 'Surge timeout 必须为 8 秒');
            assert.equal(opts.headers.membertoken, creds1.membertoken);
            assert.equal(opts.headers.devicekey, 'dk1');
            assert.equal(opts.headers['sm-deviceid'], 'sm1');

            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                assert.equal(opts.body, '{"channelId":1,"buId":"3000","shopId":"-1"}');
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({ signStatus: '0', signPoint: '5', keepDays: 7 })
                }));
            } else if (opts.url.endsWith('/signIn/getTaskListv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({
                        pointTaskList: [
                            { taskCode: 'T_DONE', taskId: 10, taskName: '已完成浏览', buttonText: '已完成', pointValues: '2' },
                            { taskCode: 'T_TODO', taskId: 14, taskName: '逛逛好物', buttonText: '去完成', pointValues: '2' }
                        ]
                    })
                }));
            } else if (opts.url.endsWith('/jkTask/addTaskv2.htm')) {
                const payload = JSON.parse(opts.body);
                assert.equal(payload.taskCode, 'T_TODO');
                assert.equal(payload.actId, 'T_TODO');
                assert.equal(payload.taskId, '14');
                assert.equal(payload.memberToken, creds1.membertoken);
                cb(null, { status: 200 }, JSON.stringify({ resCode: '00100000', obj: '{}' }));
            } else {
                cb('unknown url', null, '');
            }
        }
    });

    assert.equal(res.doneCount, 1);
    assert.equal(res.requests.length, 3);
    assert.equal(res.notifications.length, 1);
    assert.equal(res.notifications[0].subtitle, '本次共 +7 积分');
    assert.equal(res.notifications[0].body, '签到：今日 +5 积分 · 连续 7 天\n任务：完成 1 个 · 共 +2 积分');
    assert.ok(res.logs.some((line) => line.includes('逛逛好物') && line.includes('完成 +2积分')));
    assert.equal(res.logs.join('\n').includes(creds1.membertoken), false, '日志不应打印明文 token');

    const lastRun = JSON.parse(res.store.IBL_LastRun);
    assert.equal(lastRun.totalPoints, 7);
    assert.equal(lastRun.hasError, false);
    assert.equal(lastRun.accountCount, 1);
    assert.equal(lastRun.accounts.length, 1);
});

test('signin：纯 JSC 下 Base64 中文响应解码（覆盖无 =、1 个 =、2 个 = 补位）', async () => {
    const signPayload = encodeBase64WithPadding({
        resCode: '00100000',
        obj: JSON.stringify({ signStatus: '0', signPoint: '3', keepDays: 2, msg: '签到中文测试' })
    }, 0);
    const listPayload = encodeBase64WithPadding({
        resCode: '00100000',
        obj: JSON.stringify({
            pointTaskList: [
                { taskCode: 'T1', taskId: 18, taskName: '中文任务名称测试', buttonText: '去浏览', pointValues: '2' }
            ]
        })
    }, 1);
    const taskPayload = encodeBase64WithPadding({
        resCode: '00100000',
        obj: JSON.stringify({ tip: '完成中文补位' })
    }, 2);

    assert.equal(signPayload.endsWith('='), false);
    assert.match(listPayload, /[^=]=$/);
    assert.equal(taskPayload.endsWith('=='), true);

    const res = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=all',
        store: { IBL_Creds_1: JSON.stringify({ membertoken: 'tok_base64_test_1234' }) },
        postHandler: (opts, cb) => {
            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                cb(null, { status: 200 }, signPayload);
            } else if (opts.url.endsWith('/signIn/getTaskListv2.htm')) {
                cb(null, { status: 200 }, listPayload);
            } else if (opts.url.endsWith('/jkTask/addTaskv2.htm')) {
                cb(null, { status: 200 }, taskPayload);
            }
        }
    });

    assert.equal(res.doneCount, 1);
    assert.equal(res.notifications[0].subtitle, '本次共 +5 积分');
    assert.ok(res.logs.some((line) => line.includes('中文任务名称测试')));
});

test('signin：多账号包含异常槽位时隔离互不影响并标记 hasError', async () => {
    const res = await runSignIn({
        argument: 'mode=cron&account_count=3&notify_mode=all',
        store: {
            IBL_Creds_1: JSON.stringify({ membertoken: 'tok_valid_1_12345678' }),
            IBL_Creds_2: '{bad json'
            // IBL_Creds_3 缺失
        },
        postHandler: (opts, cb) => {
            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({ signStatus: '1' })
                }));
            } else if (opts.url.endsWith('/signIn/getTaskListv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({ pointTaskList: [] })
                }));
            }
        }
    });

    assert.equal(res.doneCount, 1);
    assert.equal(res.requests.length, 2);
    const lastRun = JSON.parse(res.store.IBL_LastRun);
    assert.equal(lastRun.hasError, true);
    assert.equal(lastRun.totalPoints, 0);
    assert.equal(res.notifications[0].subtitle, '共 3 个账号 · 总计 +0 积分');
    assert.match(res.notifications[0].body, /账号1：今日已签到 · 任务：已完成 0\/0（无待做任务）/);
    assert.match(res.notifications[0].body, /账号2：❌ 凭证格式错误/);
    assert.match(res.notifications[0].body, /账号3：⚠️ 未配置凭证/);
});

test('signin：4 种 notify_mode 在无新积分 / 得积分 / 有报错场景下行为准确', async () => {
    const validStore = { IBL_Creds_1: JSON.stringify({ membertoken: 'tok_notify_test_1234' }) };

    const makeHandler = (pts, signFail) => (opts, cb) => {
        if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
            if (signFail) {
                cb(null, { status: 200 }, JSON.stringify({ resCode: '9999', msg: '凭证无效' }));
            } else if (pts > 0) {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({ signStatus: '0', signPoint: String(pts), keepDays: 1 })
                }));
            } else {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({ signStatus: '1' })
                }));
            }
        } else if (opts.url.endsWith('/signIn/getTaskListv2.htm')) {
            cb(null, { status: 200 }, JSON.stringify({
                resCode: '00100000',
                obj: JSON.stringify({ pointTaskList: [] })
            }));
        }
    };

    // all: 无积分也通知
    const allZero = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=all',
        store: { ...validStore },
        postHandler: makeHandler(0, false)
    });
    assert.equal(allZero.notifications.length, 1);

    // smart: 无积分无报错跳过通知；有积分或报错则通知
    const smartZero = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=smart',
        store: { ...validStore },
        postHandler: makeHandler(0, false)
    });
    assert.equal(smartZero.notifications.length, 0);

    const smartGain = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=smart',
        store: { ...validStore },
        postHandler: makeHandler(2, false)
    });
    assert.equal(smartGain.notifications.length, 1);

    // error: 有积分无报错跳过；有报错才通知
    const errorGain = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=error',
        store: { ...validStore },
        postHandler: makeHandler(2, false)
    });
    assert.equal(errorGain.notifications.length, 0);

    const errorFail = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=error',
        store: { ...validStore },
        postHandler: makeHandler(0, true)
    });
    assert.equal(errorFail.notifications.length, 1);

    // off: 有报错也不发通知
    const offFail = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=off',
        store: { ...validStore },
        postHandler: makeHandler(0, true)
    });
    assert.equal(offFail.notifications.length, 0);
});

test('signin：Panel 自动刷新只读本地状态（零请求），点击按钮立即签到并更新面板', async () => {
    const store = {
        IBL_Creds_1: JSON.stringify({ membertoken: 'tok_panel_test_123456' })
    };

    const autoRefresh = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'ibailian_panel' },
        store
    });
    assert.equal(autoRefresh.doneCount, 1);
    assert.equal(autoRefresh.requests.length, 0, '自动刷新禁止发起网络请求');
    assert.equal(autoRefresh.notifications.length, 0);
    assert.equal(autoRefresh.donePayload.title, 'i百联 · 待签到');
    assert.equal(autoRefresh.donePayload.icon, 'gift.fill');
    assert.equal(autoRefresh.donePayload['icon-color'], '#FF6B35');
    assert.equal(
        autoRefresh.donePayload.content,
        '状态：凭证已就绪，今日待签到\n提示：点击右上角按钮立即执行'
    );

    const buttonTrigger = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'ibailian_panel' },
        trigger: 'button',
        now: new Date(2026, 11, 5, 9, 30, 0),
        store,
        postHandler: (opts, cb) => {
            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({ signStatus: '0', signPoint: '4', keepDays: 4 })
                }));
            } else if (opts.url.endsWith('/signIn/getTaskListv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({ pointTaskList: [] })
                }));
            }
        }
    });
    assert.equal(buttonTrigger.doneCount, 1);
    assert.equal(buttonTrigger.requests.length, 2);
    assert.equal(buttonTrigger.notifications.length, 0, '手动点击面板不重复弹系统通知');
    assert.equal(buttonTrigger.donePayload.title, 'i百联 · 已签到');
    assert.equal(buttonTrigger.donePayload.icon, 'gift.fill');
    assert.equal(buttonTrigger.donePayload['icon-color'], '#34C759');
    assert.equal(
        buttonTrigger.donePayload.content,
        '签到：今日 +4 积分 · 连续 4 天\n任务：已完成 0/0（无待做）\n时间：12-05 09:30 · 共 +4 分'
    );
    assert.ok(store.IBL_LastRun, '按钮触发后应更新 IBL_LastRun');

    // 自动只读刷新与按钮触发后应产出完全一致的三行排版
    const afterRefresh = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'ibailian_panel' },
        now: new Date(2026, 11, 5, 10, 0, 0),
        store
    });
    assert.equal(afterRefresh.donePayload.title, buttonTrigger.donePayload.title);
    assert.equal(afterRefresh.donePayload.content, buttonTrigger.donePayload.content);
});

test('signin：网络异常与 HTTP 500 不挂起，正确标记失败并调用 $done()', async () => {
    const res = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=all',
        store: { IBL_Creds_1: JSON.stringify({ membertoken: 'tok_network_error_1234' }) },
        postHandler: (opts, cb) => {
            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                cb('Request timeout', null, '');
            } else if (opts.url.endsWith('/signIn/getTaskListv2.htm')) {
                cb(null, { status: 500 }, 'Internal Server Error');
            }
        }
    });

    assert.equal(res.doneCount, 1);
    const lastRun = JSON.parse(res.store.IBL_LastRun);
    assert.equal(lastRun.hasError, true);
    assert.equal(res.notifications.length, 1);
    assert.equal(res.notifications[0].subtitle, '执行存在异常');
    assert.match(res.notifications[0].body, /签到：❌ 请求异常 - Request/);
    assert.match(res.notifications[0].body, /任务：❌ HTTP 500/);
    assert.match(lastRun.results[0], /Request timeout/);
});

// ============= 4. 漏跑自动补跑测试 =============

test('catchup：未到今日定时点（08:59:59 vs 0 9 * * *）零请求跳过且不写 IBL_LastRun', async () => {
    const res = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'engine-started' },
        now: new Date(2026, 11, 1, 8, 59, 59),
        store: { IBL_Creds_1: JSON.stringify({ membertoken: 'tok_catchup_early_1234' }) }
    });

    assert.equal(res.doneCount, 1);
    assert.equal(res.requests.length, 0);
    assert.equal(res.notifications.length, 0);
    assert.equal(res.store.IBL_LastRun, undefined);
    assert.ok(res.logs.some((line) => line.includes('未到今日定时点')));
});

test('catchup：超过定时点且今日未执行（空记录与昨日记录）正常补跑、写 source=catchup 并释放锁', async () => {
    const okHandler = (opts, cb) => {
        if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
            cb(null, { status: 200 }, JSON.stringify({
                resCode: '00100000',
                obj: JSON.stringify({ signStatus: '0', signPoint: '3', keepDays: 5 })
            }));
        } else if (opts.url.endsWith('/signIn/getTaskListv2.htm')) {
            cb(null, { status: 200 }, JSON.stringify({
                resCode: '00100000',
                obj: JSON.stringify({ pointTaskList: [] })
            }));
        }
    };

    // 场景 A：无历史记录
    const freshRes = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'engine-started' },
        now: new Date(2026, 11, 1, 9, 5, 0),
        store: { IBL_Creds_1: JSON.stringify({ membertoken: 'tok_catchup_fresh_1234' }) },
        postHandler: okHandler
    });

    assert.equal(freshRes.doneCount, 1);
    assert.equal(freshRes.requests.length, 2);
    assert.equal(freshRes.notifications.length, 1);
    assert.equal(freshRes.notifications[0].title, 'i百联签到+任务（补跑）');
    assert.equal(freshRes.notifications[0].subtitle, '本次共 +3 积分');
    assert.equal(freshRes.store.IBL_RunLock, '');

    const lastRunA = JSON.parse(freshRes.store.IBL_LastRun);
    assert.equal(lastRunA.date, '2026-12-01');
    assert.equal(lastRunA.source, 'catchup');
    assert.equal(lastRunA.totalPoints, 3);

    // 场景 B：仅昨天执行过
    const yesterdayRes = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'network-changed' },
        network: { v4: { primaryAddress: '192.168.1.2' }, v6: { primaryAddress: null } },
        now: new Date(2026, 11, 1, 11, 0, 0),
        store: {
            IBL_Creds_1: JSON.stringify({ membertoken: 'tok_catchup_yday_1234' }),
            IBL_LastRun: JSON.stringify({ date: '2026-11-30', time: '2026-11-30 09:00:01', totalPoints: 2, hasError: false })
        },
        postHandler: okHandler
    });

    assert.equal(yesterdayRes.doneCount, 1);
    assert.equal(yesterdayRes.requests.length, 2);
    assert.equal(yesterdayRes.notifications[0].title, 'i百联签到+任务（补跑）');
    assert.equal(JSON.parse(yesterdayRes.store.IBL_LastRun).date, '2026-12-01');
});

test('catchup：非命中周几跳过补跑，命中周几正常补跑（0 9 * * 1-5）', async () => {
    const sunday = new Date(2026, 11, 6, 10, 0, 0);
    const monday = new Date(2026, 11, 7, 10, 0, 0);
    assert.equal(sunday.getDay(), 0);
    assert.equal(monday.getDay(), 1);

    const sundayRes = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * 1-5&account_count=1&notify_mode=all',
        event: { name: 'engine-started' },
        now: sunday,
        store: { IBL_Creds_1: JSON.stringify({ membertoken: 'tok_catchup_dow_1234' }) }
    });
    assert.equal(sundayRes.doneCount, 1);
    assert.equal(sundayRes.requests.length, 0);

    const mondayRes = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * 1-5&account_count=1&notify_mode=all',
        event: { name: 'engine-started' },
        now: monday,
        store: { IBL_Creds_1: JSON.stringify({ membertoken: 'tok_catchup_dow_1234' }) },
        postHandler: (opts, cb) => {
            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({ resCode: '00100000', obj: JSON.stringify({ signStatus: '1' }) }));
            } else {
                cb(null, { status: 200 }, JSON.stringify({ resCode: '00100000', obj: JSON.stringify({ pointTaskList: [] }) }));
            }
        }
    });
    assert.equal(mondayRes.doneCount, 1);
    assert.equal(mondayRes.requests.length, 2);
    assert.equal(JSON.parse(mondayRes.store.IBL_LastRun).date, '2026-12-07');
});

test('catchup：今日已执行过（成功 / 失败 / 旧版无 date 字段）均跳过，每日最多自动尝试 1 次', async () => {
    const now = new Date(2026, 11, 1, 14, 0, 0);
    const creds = JSON.stringify({ membertoken: 'tok_catchup_once_1234' });
    const records = [
        { date: '2026-12-01', time: '2026-12-01 09:00:05', hasError: false, source: 'cron' },
        { date: '2026-12-01', time: '2026-12-01 09:05:10', hasError: true, source: 'catchup' },
        { time: '2026-12-01 09:00:02', totalPoints: 5, hasError: false }
    ];

    for (const record of records) {
        const res = await runSignIn({
            argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
            event: { name: 'network-changed' },
            network: { v4: { primaryAddress: '10.0.0.5' }, v6: { primaryAddress: null } },
            now,
            store: {
                IBL_Creds_1: creds,
                IBL_LastRun: JSON.stringify(record)
            }
        });
        assert.equal(res.doneCount, 1);
        assert.equal(res.requests.length, 0);
        assert.equal(res.notifications.length, 0);
        assert.ok(res.logs.some((line) => line.includes('今日已执行过')));
    }
});

test('catchup：断网状态跳过且不消耗当日补跑机会，联网恢复后可正常补跑', async () => {
    const store = { IBL_Creds_1: JSON.stringify({ membertoken: 'tok_catchup_net_1234' }) };
    const now = new Date(2026, 11, 1, 10, 30, 0);

    const offlineRes = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'network-changed' },
        network: { v4: { primaryAddress: null }, v6: { primaryAddress: null } },
        now,
        store
    });
    assert.equal(offlineRes.doneCount, 1);
    assert.equal(offlineRes.requests.length, 0);
    assert.equal(store.IBL_LastRun, undefined, '断网跳过不得写入 IBL_LastRun');
    assert.ok(offlineRes.logs.some((line) => line.includes('当前网络未连接')));

    const onlineRes = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'network-changed' },
        network: { v4: { primaryAddress: '172.20.10.2' }, v6: { primaryAddress: null } },
        now,
        store,
        postHandler: (opts, cb) => {
            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({ signStatus: '0', signPoint: '2', keepDays: 1 })
                }));
            } else {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({ pointTaskList: [] })
                }));
            }
        }
    });
    assert.equal(onlineRes.doneCount, 1);
    assert.equal(onlineRes.requests.length, 2);
    assert.equal(JSON.parse(store.IBL_LastRun).source, 'catchup');
});

test('catchup & cron：并发锁防重叠执行，过期锁自动放行并在完成后释放', async () => {
    const now = new Date(2026, 11, 1, 10, 0, 0);
    const activeLockTs = String(now.getTime() - 10000); // 10s 前（未满 90s TTL）
    const expiredLockTs = String(now.getTime() - 95000); // 95s 前（已超过 90s TTL）
    const creds = JSON.stringify({ membertoken: 'tok_lock_test_123456' });

    const blockedCatchup = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'network-changed' },
        now,
        store: { IBL_Creds_1: creds, IBL_RunLock: activeLockTs }
    });
    assert.equal(blockedCatchup.doneCount, 1);
    assert.equal(blockedCatchup.requests.length, 0);
    assert.ok(blockedCatchup.logs.some((line) => line.includes('已有执行任务正在进行')));

    const blockedCron = await runSignIn({
        argument: 'mode=cron&account_count=1&notify_mode=all',
        now,
        store: { IBL_Creds_1: creds, IBL_RunLock: activeLockTs }
    });
    assert.equal(blockedCron.doneCount, 1);
    assert.equal(blockedCron.requests.length, 0);

    const expiredStore = { IBL_Creds_1: creds, IBL_RunLock: expiredLockTs };
    const passExpired = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=all',
        event: { name: 'engine-started' },
        now,
        store: expiredStore,
        postHandler: (opts, cb) => {
            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({ resCode: '00100000', obj: JSON.stringify({ signStatus: '1' }) }));
            } else {
                cb(null, { status: 200 }, JSON.stringify({ resCode: '00100000', obj: JSON.stringify({ pointTaskList: [] }) }));
            }
        }
    });
    assert.equal(passExpired.doneCount, 1);
    assert.equal(passExpired.requests.length, 2);
    assert.equal(expiredStore.IBL_RunLock, '', '完成后应释放并发锁');
});

test('catchup：遵守 notify_mode=smart 且 Panel 只读刷新显示 [补跑] 标记', async () => {
    const store = { IBL_Creds_1: JSON.stringify({ membertoken: 'tok_catchup_panel_1234' }) };

    const smartZeroCatchup = await runSignIn({
        argument: 'mode=catchup&cron=0 9 * * *&account_count=1&notify_mode=smart',
        event: { name: 'engine-started' },
        now: new Date(2026, 11, 1, 12, 0, 0),
        store,
        postHandler: (opts, cb) => {
            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({ resCode: '00100000', obj: JSON.stringify({ signStatus: '1' }) }));
            } else {
                cb(null, { status: 200 }, JSON.stringify({ resCode: '00100000', obj: JSON.stringify({ pointTaskList: [] }) }));
            }
        }
    });
    assert.equal(smartZeroCatchup.doneCount, 1);
    assert.equal(smartZeroCatchup.notifications.length, 0, 'smart 模式无新积分且无异常不弹窗');
    assert.equal(JSON.parse(store.IBL_LastRun).source, 'catchup');

    const panelRes = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=smart',
        input: { purpose: 'panel', panelName: 'ibailian_panel' },
        now: new Date(2026, 11, 1, 13, 0, 0),
        store
    });
    assert.equal(panelRes.doneCount, 1);
    assert.equal(panelRes.requests.length, 0);
    assert.equal(panelRes.donePayload.title, 'i百联 · 已签到');
    assert.match(panelRes.donePayload.content, /时间：12-01 12:00 · 补跑/);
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

test('panel：i百联各状态排版单行宽度均 <= 33 半角单位，并支持昨日回退待签到与旧版兼容', async () => {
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
        input: { purpose: 'panel', panelName: 'ibailian_panel' },
        store: {}
    });
    assert.equal(missingRes.donePayload.title, 'i百联 · 未配置');
    assert.equal(missingRes.donePayload['icon-color'], '#FF9500');
    assertLinesFit(missingRes.donePayload);

    const invalidRes = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'ibailian_panel' },
        store: { IBL_Creds_1: '{bad json' }
    });
    assert.equal(invalidRes.donePayload.title, 'i百联 · 异常');
    assert.equal(invalidRes.donePayload['icon-color'], '#FF3B30');
    assertLinesFit(invalidRes.donePayload);

    // 2. 今日有新任务完成 + 长报错截断
    const creds = JSON.stringify({ membertoken: 'tok_width_12345678' });
    const fullStore = { IBL_Creds_1: creds };
    const richRun = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'ibailian_panel' },
        trigger: 'button',
        now: new Date(2026, 11, 5, 9, 5, 0),
        store: fullStore,
        postHandler: (opts, cb) => {
            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({ signStatus: '0', signPoint: '5', keepDays: 12 })
                }));
            } else if (opts.url.endsWith('/signIn/getTaskListv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({
                    resCode: '00100000',
                    obj: JSON.stringify({
                        pointTaskList: [
                            { taskCode: 'T1', taskId: 1, taskName: '任务1', buttonText: '去完成', pointValues: '2' },
                            { taskCode: 'T2', taskId: 2, taskName: '任务2', buttonText: '去完成', pointValues: '2' }
                        ]
                    })
                }));
            } else {
                cb(null, { status: 200 }, JSON.stringify({ resCode: '00100000', obj: '{}' }));
            }
        }
    });
    assert.equal(richRun.donePayload.title, 'i百联 · 已签到');
    assertLinesFit(richRun.donePayload);

    // 3. 昨日 LastRun：只读刷新标题回退为 待签到（橙色）
    const nextDayRes = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'ibailian_panel' },
        now: new Date(2026, 11, 6, 8, 30, 0),
        store: fullStore
    });
    assert.equal(nextDayRes.donePayload.title, 'i百联 · 待签到');
    assert.equal(nextDayRes.donePayload['icon-color'], '#FF6B35');
    assertLinesFit(nextDayRes.donePayload);

    // 4. 旧版不含 accounts 字段的 LastRun 平滑兼容
    const legacyRes = await runSignIn({
        argument: 'mode=panel&account_count=1&notify_mode=all',
        input: { purpose: 'panel', panelName: 'ibailian_panel' },
        now: new Date(2026, 11, 6, 10, 0, 0),
        store: {
            IBL_Creds_1: creds,
            IBL_LastRun: JSON.stringify({
                date: '2026-12-06',
                time: '2026-12-06 09:00:01',
                totalPoints: 2,
                hasError: false,
                results: ['账号1(2积分): 签到成功 +2积分（连续1天） | 任务：已完成 5/5（无待做任务）']
            })
        }
    });
    assert.equal(legacyRes.donePayload.title, 'i百联 · 已签到');
    assertLinesFit(legacyRes.donePayload);

    // 5. 多账号面板
    const multiStore = {
        IBL_Creds_1: creds,
        IBL_Creds_2: JSON.stringify({ membertoken: 'tok_width_2_12345678' })
    };
    const multiRes = await runSignIn({
        argument: 'mode=panel&account_count=2&notify_mode=all',
        input: { purpose: 'panel', panelName: 'ibailian_panel' },
        trigger: 'button',
        now: new Date(2026, 11, 6, 10, 5, 0),
        store: multiStore,
        postHandler: (opts, cb) => {
            if (opts.url.endsWith('/signIn/submitSignInv2.htm')) {
                cb(null, { status: 200 }, JSON.stringify({ resCode: '00100000', obj: JSON.stringify({ signStatus: '1' }) }));
            } else {
                cb(null, { status: 200 }, JSON.stringify({ resCode: '00100000', obj: JSON.stringify({ pointTaskList: [] }) }));
            }
        }
    });
    assert.equal(multiRes.donePayload.title, 'i百联 · 已签到');
    assert.match(multiRes.donePayload.content, /账号1：已签到 · 任务 0\/0/);
    assert.match(multiRes.donePayload.content, /账号2：已签到 · 任务 0\/0/);
    assertLinesFit(multiRes.donePayload);
});
