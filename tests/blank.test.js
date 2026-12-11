// 拼版失败必须「照样出号」的回归。
//
// 背景（2026-12-10 真机）：用户连续反馈「一直是字没看清」「最初版本还能识别，现在什么都找不到」。
// 根因不是模型、也不是阈值，而是整条链路里唯一「只产出图片」的那一步——离屏画布拼版：
//   ① canvas 2d 的 drawImage 只认 image 对象。早期代码把「图片路径字符串」直接传进去，
//      开发者工具里能画，部分安卓机型上不报错也不画 → 拼版是纯白图 → 模型只能回 ??????。
//   ② 即便拼版真的失败，快速通道当时也直接 return，不再走「整图直送」——
//      而整图直送正是最初版本唯一、且确实能出号的通道。
// 两个问题叠在一起，表现就是「定位正常、闸门正常、永远读不出」。
//
// 本测试固定住三件事（任何一条破掉，用户就会重新掉回「什么都找不到」）：
//   1. 拼版画成白图（BLANK）时，仍能用整图直送出号；
//   2. 环境没有 canvas.createImage 时，仍能用整图直送出号；
//   3. 上述两种情况下都不会静默返回空结果而不报原因。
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

// 场景开关：sheetBlank = 拼版画不上去（真机上的病态）；noCreateImage = 老环境没有 createImage
let sheetBlank = false;
let noCreateImage = false;
let modelCalls = 0;

function makeCanvas(opt) {
    const cw = (opt && opt.width) || 300, ch = (opt && opt.height) || 150;
    const buf = new Uint8ClampedArray(cw * ch * 4);
    for (let i = 0; i < cw * ch; i++) { buf[i * 4] = 255; buf[i * 4 + 1] = 255; buf[i * 4 + 2] = 255; buf[i * 4 + 3] = 255; }
    const canvas = { width: cw, height: ch };
    canvas.getContext = function () {
        if (canvas._ctx) return canvas._ctx;
        canvas._ctx = {
            fillStyle: '',
            fillRect: function () { },
            drawImage: function (img, a, b, c, d, e, f, g, h) {
                // 5 参数 = loadPixels 整图缩放（定位用），必须真画，否则定位也失效，
                // 这条回归就变成「测试自己坏了」而不是「兜底生效」。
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
                // 9 参数 = 拼版贴图。sheetBlank 打开时什么都不画，模拟真机白图。
                if (sheetBlank) return;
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
    if (!noCreateImage) {
        canvas.createImage = function () {
            const img = {};
            Object.defineProperty(img, 'src', {
                set: function (v) { setTimeout(function () { if (img.onload) img.onload(); }, 0); },
                get: function () { return ''; },
            });
            return img;
        };
    }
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
                create: function (opts) {
                    modelCalls++;
                    // 只要真把图送来了，就回答正确答案：本测试关心的是「有没有走到这一步」，
                    // 模型准不准由 glyph/sheet 那些测试负责。
                    return {
                        [Symbol.asyncIterator]: async function* () {
                            yield { choices: [{ delta: { content: '1: 101822' } }] };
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

async function run(name, setup) {
    console.log('\n== ' + name + ' ==');
    sheetBlank = false;
    noCreateImage = false;
    modelCalls = 0;
    setup();
    let detail = null;
    try {
        detail = await recognizer.recognizeImageDetailed('work.jpg', { fast: true });
    } catch (e) {
        ok(false, '不应抛异常', String(e && (e.message || e.errMsg)));
        return;
    }
    const numbers = (detail && detail.numbers) || [];
    ok(numbers.indexOf('101822') >= 0, '仍能出号 101822', JSON.stringify(numbers));
    ok(modelCalls >= 1, '确实调用过模型（没有静默放弃）', 'calls=' + modelCalls);
    // 失败时必须给得出原因，不能只返回一个空数组
    if (!numbers.length) {
        ok(!!(detail && (detail.note || (detail.items || []).some(function (x) { return x.note; }))),
            '空结果必须带原因', String(detail && detail.note));
    }
}

(async function () {
    await run('拼版画成白图（真机白图态）', function () { sheetBlank = true; });
    await run('环境没有 canvas.createImage', function () { noCreateImage = true; });
    await run('一切正常（对照组）', function () { });
    console.log('\n' + (fail === 0 ? '全部通过' : '失败 ' + fail + ' 项') + '  (' + pass + ' pass / ' + fail + ' fail)');
    process.exit(fail === 0 ? 0 : 1);
})();
