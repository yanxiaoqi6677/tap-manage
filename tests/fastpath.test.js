// 快通道回归：锁住「一次出手」和「一定有时限」这两条。
//
// 为什么单独测：
//   用户实测「识别极慢、扫三次才成功一次、等很久没有后续」。代码层面的原因不是阈值，
//   而是 ① 空结果会换模型再试、失败再走 accurate 重试、拼版失败再回退整图 —— 最坏 5 轮；
//   ② 全程没有任何时限，请求挂住时页面永久 busy。
//   这两条一旦被后来的改动改回去，表现会立刻退回原样，所以在测试里钉死。
const fs = require('fs');
const path = require('path');

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
    if (cond) { pass++; console.log('  PASS ' + name + (extra ? '  ' + extra : '')); }
    else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); }
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// —— 伪造云端：每次 create 记一次调用，返回可控的流 ——
let calls = [];
let answerFor = function () { return ''; };
let delayMs = 5;
let testPixels = null;
let local = null;

function fakeStream(text, delay) {
    return {
        [Symbol.asyncIterator]: async function* () {
            if (delay === Infinity) { await new Promise(function () { }); }
            await sleep(delay);
            yield { choices: [{ delta: { content: text } }] };
        },
    };
}

const cloudStub = {
    llm: {
        models: { list: async function () { return []; } },
        chat: {
            completions: {
                create: function (params) {
                    calls.push(params.model);
                    return fakeStream(answerFor(calls.length), delayMs);
                },
            },
        },
    },
};

// —— 伪造 wx：只覆盖这条链路真正用到的接口 ——
global.wx = {
    getStorageSync: function () { return ''; },
    setStorageSync: function () { },
    removeStorageSync: function () { },
    getImageInfo: function (o) { o.success({ width: 1200, height: 1600, path: 'work.jpg' }); },
    compressImage: function (o) { o.success({ tempFilePath: 'work.jpg' }); },
    getFileSystemManager: function () {
        return {
            readFile: function (o) { o.success({ data: 'AAAA' }); },
            getFileInfo: function (o) { o.success({ size: 1024 }); },
        };
    },
    createOffscreenCanvas: function () {
        return { getContext: function () { return { fillRect: function () { }, drawImage: function () { } }; } };
    },
    canvasToTempFilePath: function (o) { o.success({ tempFilePath: 'sheet.jpg' }); },
};

const root = path.join(__dirname, '..', 'miniprogram', 'utils');
function stub(file, exports) {
    const p = require.resolve(path.join(root, file));
    require.cache[p] = { id: p, filename: p, loaded: true, exports: exports };
}

stub('cloud.js', { cloud: cloudStub });
// 定位用假的几何：单盘、6 槽、节距 33
stub('photo-recognizer.js', {
    recognizePhoto: async function () {
        return {
            labels: [{
                box: { x0: 300, y0: 380, x1: 400, y1: 1180 },
                span: { x0: 300, y0: 380, x1: 400, y1: 1180 },
                pitch: 133, filled: 6, colors: ['yellow', 'pink'], tail: true, row: 0, score: 0.9,
            }],
            pitch: 133, rows: 1, total: 1, pixels: testPixels,
        };
    },
    recognize: async function () { return []; },
});
stub('glyph-match.js', {
    isMature: function () { return !!local; },
    readTag: function () { return local; },
});

const recognizer = require(path.join(root, 'recognizer.js'));

(async function () {
    console.log('== 快通道 ==');
    // 1) fast 模式：模型返回空，也只调一次，不换模型、不补读、不回退整图
    calls = [];
    answerFor = function () { return ''; };
    let got = null;
    try {
        got = await recognizer.recognizeImageDetailed('photo.jpg', { fast: true });
    } catch (e) {
        got = { error: e };
    }
    ok(calls.length === 1, 'fast 模式只调 1 次模型（空结果不换模型）', 'calls=' + calls.length);
    ok(!!got && Array.isArray(got.numbers), 'fast 模式返回结构完整');

    // 2) 非 fast：空结果会再试，用来确认「批量通道没被误改窄」
    calls = [];
    try {
        await recognizer.recognizeImageDetailed('photo.jpg', {});
    } catch (e) { /* 允许失败 */ }
    ok(calls.length >= 2, '批量通道仍保留换模型重试', 'calls=' + calls.length);

    // 3) fast + 高清图里没定位到标签：仍要发一次整图直送。
    //    【2026-12-10 修正】这条断言原来写的是 calls===0。
    //    但「本地定位不到」经常是定位器的短板（反光、低对比、标签占画面太小），
    //    而整图直送正是最初版本唯一能出号的通道。把这条通道关掉，
    //    定位器一旦失灵就变成「一个字都读不出」—— 用户看到的就是「最初能识别，现在什么都找不到」。
    //    所以正确的契约是：没定位到也要试一次整图，失败再给可操作的原因。
    calls = [];
    let noTag = null;
    try {
        noTag = await recognizer.recognizeImageDetailed('photo.jpg', { fast: true, noGrid: true });
    } catch (e) {
        noTag = { error: e };
    }
    ok(calls.length === 1, '没定位到标签也要发一次整图兜底', 'calls=' + calls.length);
    ok(!!noTag && /定位|靠近|重扫|擦/.test(String(noTag.note || '')), '给出可操作的失败提示',
        noTag ? ('note=' + noTag.note) : '');

    console.log('== 时限 ==');
    // 3) 流永不返回时，必须在时限内 reject TIMEOUT，而不是挂住
    calls = [];
    answerFor = function () { return ''; };
    delayMs = Infinity;
    const t0 = Date.now();
    let err = null;
    try {
        await recognizer.recognizeImageDetailed('photo.jpg', { fast: true, timeoutMs: 700 });
    } catch (e) {
        err = e;
    }
    const cost = Date.now() - t0;
    ok(!!err, '挂住的请求会被中断（不是永久 pending）');
    ok(err && (err.code === 'TIMEOUT' || /TIMEOUT|超时/.test(String(err.message || ''))),
        '中断原因是 TIMEOUT', err ? ('code=' + err.code + ' msg=' + err.message) : '');
    ok(cost < 3000, '中断发生在秒级而不是等到 60s', 'cost=' + cost + 'ms');

    // 4) 正常返回时不能被时限误杀
    console.log('== 正常路径 ==');
    calls = [];
    delayMs = 5;
    answerFor = function () { return '101822'; };
    let okDetail = null;
    try {
        okDetail = await recognizer.recognizeImageDetailed('photo.jpg', { fast: true, timeoutMs: 3000 });
    } catch (e) {
        okDetail = { error: e };
    }
    ok(!!okDetail && (okDetail.numbers || []).indexOf('101822') >= 0,
        '正常返回能出号', okDetail && okDetail.numbers ? okDetail.numbers.join(',') : String(okDetail && okDetail.error));
    ok(calls.length === 1, '正常路径同样只调 1 次模型', 'calls=' + calls.length);

    console.log('== 单盒本地直读 ==');
    calls = [];
    testPixels = { width: 1200, height: 1600 };
    local = { ok: true, no: '001827', cells: [] };
    const localDetail = await recognizer.recognizeImageDetailed('local-only.jpg', { localOnly: true });
    ok(localDetail.numbers[0] === '001827' && !('pixels' in localDetail.grid),
        '本地结果只返回标签几何，原始像素不会写进诊断记录');
    const batch = await recognizer.recognizeBatch(['local-only.jpg']);
    ok(calls.length === 0 && batch[0].no === '001827' && batch[0].localGlyph,
        '单盒连拍复用本地直读，保留前导零且不上云');

    calls = [];
    local.ok = false;
    answerFor = function () { return '{"numbers":["101822"],"confidence":"high"}'; };
    const retry = await recognizer.recognizeSingleBox('low-confidence.jpg');
    ok(calls.length === 1 && retry.numbers[0] === '101822', '字形不足以确认时仍走原来的云端识别');

    console.log('== 单盘读图 ==');
    const color = require(path.join(root, 'color-recognizer.js'));
    const createCanvas = wx.createOffscreenCanvas;
    const fileSystem = wx.getFileSystemManager;
    let base64Reads = 0;
    let localPathSupported = true;
    wx.getFileSystemManager = function () {
        return { readFile: function (o) { base64Reads++; o.success({ data: 'AAAA' }); } };
    };
    wx.createOffscreenCanvas = function () {
        return {
            createImage: function () {
                return {
                    width: 2, height: 2,
                    set src(value) {
                        if (localPathSupported || value.indexOf('data:') === 0) this.onload();
                        else this.onerror();
                    },
                };
            },
            getContext: function () {
                return {
                    drawImage: function () { },
                    getImageData: function () { return { data: new Uint8Array(16).fill(200) }; },
                };
            },
        };
    };
    await color.loadPixels('local.jpg', 1200, { preferLocalPath: true });
    ok(base64Reads === 0, '支持本地文件解码时不读 Base64');
    localPathSupported = false;
    await color.loadPixels('local.jpg', 1200, { preferLocalPath: true });
    ok(base64Reads === 1, '本地文件路径解码不支持时回退 Base64');
    wx.createOffscreenCanvas = createCanvas;
    wx.getFileSystemManager = fileSystem;

    console.log('\n' + (fail === 0 ? '全部通过' : '失败 ' + fail + ' 项') + '  (' + pass + ' pass / ' + fail + ' fail)');
    process.exit(fail === 0 ? 0 : 1);
})();
