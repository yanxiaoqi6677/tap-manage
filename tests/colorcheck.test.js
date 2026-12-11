// 「整条被反着读」的回归。
//
// 用户实测：同一盘连扫 3 次 → 101822 / 228101 / 228505。
// 其中 228101 恰好是 101822 的严格倒序 —— 数字全读对、顺序全反，于是成了一个
// 同样合法、却完全错误的编号。原因不是模型抽风，而是拼版是「6 个差不多的格子横排一行」，
// 图上没有标明哪边是第 1 位，模型有时就从右往左读。
//
// 解法：让模型连同「6 个方块的颜色」一起报，用定位阶段（像素级、与数字无关）量到的
// 颜色序列做校验；若模型报的颜色是反的，就把数字也倒回来。
// 本测试固定三种情形：
//   ① 正常顺序       → 不改；
//   ② 数字与颜色都反 → 必须倒回成正确编号；
//   ③ 颜色报不准     → 标为 weak，交给上层再补一帧，而不是当成确定结果。
const fs = require('fs');
const path = require('path');

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
    if (cond) { pass++; console.log('  PASS ' + name + (extra ? '  ' + extra : '')); }
    else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); }
}

const dir = path.join(__dirname, 'fixtures');
const rgba = new Uint8Array(fs.readFileSync(path.join(dir, 'one101822.rgba')));
const meta = JSON.parse(fs.readFileSync(path.join(dir, 'one101822.json'), 'utf8'));
const W = meta.width, H = meta.height;

let answer = '';
let calls = 0;

function makeCanvas(opt) {
    const cw = (opt && opt.width) || 300, ch = (opt && opt.height) || 150;
    const buf = new Uint8ClampedArray(cw * ch * 4).fill(255);
    const canvas = { width: cw, height: ch };
    canvas.getContext = function () {
        if (canvas._ctx) return canvas._ctx;
        canvas._ctx = {
            fillStyle: '',
            fillRect: function () { },
            drawImage: function (img, a, b, c, d, e, f, g, h) {
                if (arguments.length === 5) {
                    const dw = c, dh = d;
                    for (let y = 0; y < dh; y++) {
                        const sy = Math.min(H - 1, Math.floor(y * H / dh));
                        for (let x = 0; x < dw; x++) {
                            const sx = Math.min(W - 1, Math.floor(x * W / dw));
                            const si = (sy * W + sx) * 4, ti = (y * cw + x) * 4;
                            if (ti + 2 >= buf.length) continue;
                            buf[ti] = rgba[si]; buf[ti + 1] = rgba[si + 1]; buf[ti + 2] = rgba[si + 2];
                        }
                    }
                    return;
                }
                const dx = e, dy = f, dw = g, dh = h;
                const sx0 = a, sy0 = b, sw = c, sh = d;
                for (let y = 0; y < dh; y++) {
                    const ty = Math.round(dy) + y, sy = Math.floor(sy0 + y * sh / dh);
                    if (ty < 0 || ty >= ch || sy < 0 || sy >= H) continue;
                    for (let x = 0; x < dw; x++) {
                        const tx = Math.round(dx) + x, sx = Math.floor(sx0 + x * sw / dw);
                        if (tx < 0 || tx >= cw || sx < 0 || sx >= W) continue;
                        const si = (sy * W + sx) * 4, ti = (ty * cw + tx) * 4;
                        buf[ti] = rgba[si]; buf[ti + 1] = rgba[si + 1]; buf[ti + 2] = rgba[si + 2];
                    }
                }
            },
            getImageData: function () { return { data: buf, width: cw, height: ch }; },
        };
        return canvas._ctx;
    };
    canvas.createImage = function () {
        const img = {};
        Object.defineProperty(img, 'src', {
            set: function () { setTimeout(function () { if (img.onload) img.onload(); }, 0); },
            get: function () { return ''; },
        });
        return img;
    };
    return canvas;
}

global.wx = {
    getStorageSync: function () { return ''; },
    setStorageSync: function () { }, removeStorageSync: function () { },
    getImageInfo: function (o) { o.success({ width: W, height: H, path: o.src }); },
    compressImage: function (o) { o.success({ tempFilePath: o.src }); },
    getFileSystemManager: function () { return { getFileInfo: function (o) { o.success({ size: 40960 }); }, readFile: function (o) { o.success({ data: '' }); } }; },
    createOffscreenCanvas: makeCanvas,
    canvasToTempFilePath: function (o) { o.success({ tempFilePath: 'sheet.jpg' }); },
    showToast: function () { }, vibrateShort: function () { },
};

const cloudStub = {
    llm: {
        models: { list: async function () { return []; } },
        chat: {
            completions: {
                create: function () {
                    calls++;
                    return {
                        [Symbol.asyncIterator]: async function* () {
                            yield { choices: [{ delta: { content: answer } }] };
                        },
                    };
                },
            },
        },
    },
};
const root = path.join(__dirname, '..', 'miniprogram', 'utils');
function stub(file, exports) {
    const p = require.resolve(path.join(root, file));
    require.cache[p] = { id: p, filename: p, loaded: true, exports: exports };
}
stub('cloud.js', { cloud: cloudStub });

const recognizer = require(path.join(root, 'recognizer.js'));

async function run(name, reply, check) {
    console.log('\n== ' + name + ' ==');
    answer = reply;
    calls = 0;
    let detail = null;
    try {
        detail = await recognizer.recognizeImageDetailed('work.jpg', { fast: true });
    } catch (e) {
        ok(false, '不应抛异常', String(e && (e.message || e.errMsg)));
        return;
    }
    const it = (detail.items || [])[0] || {};
    const numbers = detail.numbers || [];
    console.log('  模型回答 : ' + JSON.stringify(reply));
    console.log('  颜色核对 : ' + (it.colorStats || '-') + '  check=' + (it.colorCheck || '-')
        + '  flipped=' + !!it.flipped);
    console.log('  最终出号 : ' + JSON.stringify(numbers));
    console.log('  明细     : ' + JSON.stringify(it).slice(0, 260));
    check(numbers, it);
}

(async function () {
    // ① 正常顺序：颜色也是正的 → 不改，且标 ok
    await run('正向读（对照）', '101822 黄红黄?黄黄', function (numbers, it) {
        ok(numbers.length === 1 && numbers[0] === '101822', '保持 101822', JSON.stringify(numbers));
        ok(it.colorCheck === 'ok', '颜色校验通过', String(it.colorCheck));
        ok(!it.flipped, '未被误判为反向');
    });

    // ② 数字与颜色都反：必须倒回来。这就是用户遇到的 228101
    await run('反向读（就是 228101 那次）', '228101 黄黄?黄红黄', function (numbers, it) {
        ok(numbers.length === 1 && numbers[0] === '101822', '把 228101 倒回 101822', JSON.stringify(numbers));
        ok(it.flipped === true, '标记为已倒回', String(it.flipped));
        ok(/倒回/.test(String(it.note || '')), '给出「已按颜色倒回」的说明', String(it.note || ''));
    });

    // ③ 颜色报不准（全 ?）：不能当成确定结果，必须标 weak 让上层补一帧
    await run('颜色报不准', '101822 ??????', function (numbers, it) {
        ok(numbers.length === 1 && numbers[0] === '101822', '仍返回读到的编号', JSON.stringify(numbers));
        ok(it.colorCheck === 'weak' || it.colorCheck === 'none', '标为不确定，交给上层核对',
            String(it.colorCheck));
    });

    console.log('\n' + (fail === 0 ? '全部通过' : '失败 ' + fail + ' 项') + '  (' + pass + ' pass / ' + fail + ' fail)');
    process.exit(fail === 0 ? 0 : 1);
})();
