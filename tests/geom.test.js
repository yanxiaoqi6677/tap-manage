// 端到端几何回归：从「照片像素」一路走到「拼版裁切」，检查裁切是否真的落在标签上，
// 并且检查工作图压缩是否会毁掉字形。
//
// 为什么必须有这一条：
//   2026-12-10 真机出现「几乎识别不出来」，同时踩了两个坑，而且都是上一轮提速改动引入的：
//   ① 坐标系换算：colorRec.loadPixels 只在图片**比 targetWidth 宽**时才缩放，返回的像素数组
//      宽度可能是 727（竖屏照片压到长边 1600 后），而 buildSlotSheet 仍按 k = 图宽/1200 换算
//      → 裁切整体左移、长度缩水到 73%，整块落在标签外面，拼版里全是背景。
//   ② 压缩过头：同一张图、同一套版式，原图 872 宽（每块 63px）模型两次都读对 101822；
//      压到 727 宽（每块 52px、数字约 14px）两次都返回 ??????。只按长边压 = 把竖屏图的
//      宽度压没，色块宽度是按宽度走的。
//   这两个 bug 在「用原始大图（宽 3000）」时都不出现，只在提速压缩后出现；
//   之前所有测试都直接调 detectLabels / sampleByPitch，绕过了拼版和压缩，所以全绿也没发现。
//
// 做法：伪造 wx，但像素是真的——canvas 的 drawImage/getImageData 真按目标尺寸对 fixtures
// 里的 RGBA 做重采样，所以定位、量尺、裁切坐标都是真实值；只把云端模型换成固定回答。
const fs = require('fs');
const path = require('path');

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
    if (cond) { pass++; console.log('  PASS ' + name + (extra ? '  ' + extra : '')); }
    else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); }
}

// ---------- 真样本 ----------
const dir = path.join(__dirname, 'fixtures');
const rgba = new Uint8Array(fs.readFileSync(path.join(dir, 'one101822.rgba')));
const meta = JSON.parse(fs.readFileSync(path.join(dir, 'one101822.json'), 'utf8'));
const SRC_W = meta.width, SRC_H = meta.height;          // 872 x 1920

// 形如真机的两种来图：
//   A 窄竖图 872x1920 —— 宽度本来就 < 1200，绝不能再压
//   B 12MP 竖拍 3000x4000 —— 应压到宽度 1200（=1200x1600），每块约 86px
const CASES = [
    { name: 'A 窄竖图 872x1920', photo: 'photoA.jpg', photoW: SRC_W, photoH: SRC_H, work: 'workA.jpg', workW: SRC_W, workH: SRC_H, compress: false },
    { name: 'B 12MP 竖拍 3000x4000', photo: 'photoB.jpg', photoW: 3000, photoH: 4000, work: 'workB.jpg', workW: 1200, workH: 1600, compress: true },
    // C 测的是另一种换算方向：工作图比 1200 宽（1600），loadPixels 会缩到 1200，
    //   于是 k = 1600/1200 = 1.33 —— 这一支必须验，否则批量通道会被顺手改坏。
    { name: 'C 横拍 4000x3000', photo: 'photoC.jpg', photoW: 4000, photoH: 3000, work: 'workC.jpg', workW: 1600, workH: 1200, compress: true },
];

let DIMS = {};
let draws = [];
let sheets = [];
let compressCalls = [];

// 最近邻重采样：把真样本画到任意尺寸，喂 getImageData
function resample(dw, dh) {
    const out = new Uint8ClampedArray(dw * dh * 4);
    for (let y = 0; y < dh; y++) {
        const sy = Math.min(SRC_H - 1, Math.floor(y * SRC_H / dh));
        for (let x = 0; x < dw; x++) {
            const sx = Math.min(SRC_W - 1, Math.floor(x * SRC_W / dw));
            const si = (sy * SRC_W + sx) * 4, di = (y * dw + x) * 4;
            out[di] = rgba[si]; out[di + 1] = rgba[si + 1];
            out[di + 2] = rgba[si + 2]; out[di + 3] = 255;
        }
    }
    return out;
}

function makeCtx(canvas) {
    const W = canvas.width, H = canvas.height;
    // 真画布：先涂白，再把 fixture 的对应区域按目标矩形重采样进去。
    // 必须真画，否则新加的「拼版空白自检」会把每个测试都判成 BLANK，测不出几何问题。
    const buf = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) { buf[i * 4] = 255; buf[i * 4 + 1] = 255; buf[i * 4 + 2] = 255; buf[i * 4 + 3] = 255; }
    return {
        fillStyle: '', fillRect: function () { },
        drawImage: function (img, sx, sy, sw, sh, dx, dy, dw, dh) {
            if (arguments.length === 5) {
                // color-recognizer 的 loadPixels 走这一支：整图缩放到 dx,dy,dw,dh
                dw = arguments[3]; dh = arguments[4]; dx = arguments[1]; dy = arguments[2];
                sx = 0; sy = 0; sw = SRC_W; sh = SRC_H;
            } else if (arguments.length < 9) {
                return;
            } else {
                draws.push({ sx: sx, sy: sy, sw: sw, sh: sh, dw: dw, dh: dh });
            }
            // 源坐标是「工作图」像素空间，要换算回 fixture 的真实像素
            const fx = SRC_W / (arguments.length === 5 ? SRC_W : activeCase.workW);
            const fy = SRC_H / (arguments.length === 5 ? SRC_H : activeCase.workH);
            for (let y = 0; y < dh; y++) {
                const ty = Math.round(dy) + y;
                if (ty < 0 || ty >= H) continue;
                const syF = Math.floor((sy + y * sh / dh) * fy);
                if (syF < 0 || syF >= SRC_H) continue;
                for (let x = 0; x < dw; x++) {
                    const tx = Math.round(dx) + x;
                    if (tx < 0 || tx >= W) continue;
                    const sxF = Math.floor((sx + x * sw / dw) * fx);
                    if (sxF < 0 || sxF >= SRC_W) continue;
                    const si = (syF * SRC_W + sxF) * 4, ti = (ty * W + tx) * 4;
                    buf[ti] = rgba[si]; buf[ti + 1] = rgba[si + 1]; buf[ti + 2] = rgba[si + 2]; buf[ti + 3] = 255;
                }
            }
            canvas._drawn = true;
        },
        getImageData: function () { return { data: buf, width: W, height: H }; },
    };
}

let activeCase = CASES[0];

global.wx = {
    getStorageSync: function () { return ''; },
    setStorageSync: function () { }, removeStorageSync: function () { },
    getImageInfo: function (o) {
        const key = path.basename(String(o.src || ''));
        const d = DIMS[key];
        if (d) o.success({ width: d.width, height: d.height, path: o.src });
        else o.fail({ errMsg: 'no such image: ' + o.src });
    },
    compressImage: function (o) {
        compressCalls.push({ src: o.src, width: o.compressedWidth });
        // 真机上 compressedWidth 生效：输出与请求宽度一致的 work 图
        o.success({ tempFilePath: activeCase.work });
    },
    getFileSystemManager: function () {
        return { getFileInfo: function (o) { o.success({ size: 40960 }); }, readFile: function (o) { o.success({ data: '' }); } };
    },
    createOffscreenCanvas: function (opt) {
        const canvas = { width: (opt && opt.width) || 300, height: (opt && opt.height) || 150 };
        canvas.getContext = function () {
            if (!canvas._ctx) canvas._ctx = makeCtx(canvas);
            return canvas._ctx;
        };
        // 真机必须有 createImage：drawImage 只认 image 对象，不认路径字符串。
        // 缺少它时 recognizer 会抛 IMAGE_UNSUPPORTED 并走整图兜底（这本身也是一条回归）。
        canvas.createImage = function () {
            const img = {};
            Object.defineProperty(img, 'src', {
                set: function (v) { img._src = v; setTimeout(function () { if (img.onload) img.onload(); }, 0); },
                get: function () { return img._src; },
            });
            return img;
        };
        return canvas;
    },
    canvasToTempFilePath: function (o) {
        sheets.push({ w: o.canvas.width, h: o.canvas.height });
        o.success({ tempFilePath: 'sheet.jpg' });
    },
    showToast: function () { }, vibrateShort: function () { },
};

// ---------- 只伪造云端模型 ----------
let modelCalls = 0;
const cloudStub = {
    llm: {
        models: { list: async function () { return []; } },
        chat: {
            completions: {
                create: function () {
                    modelCalls++;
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

const fastImage = require(path.join(root, 'fast-image.js'));
const photoRecognizer = require(path.join(root, 'photo-recognizer.js'));
const recognizer = require(path.join(root, 'recognizer.js'));

async function runCase(c) {
    console.log('\n== ' + c.name + ' ==');
    activeCase = c;
    DIMS = {};
    DIMS[c.photo] = { width: c.photoW, height: c.photoH };
    DIMS[c.work] = { width: c.workW, height: c.workH };
    fastImage.clear();
    compressCalls = [];

    // ① 工作图规则：宽度绝不低于 1200（源图更窄时保持原样，不许再压）
    const work = await fastImage.prepare(c.photo, {});
    console.log('工作图 ' + work.width + 'x' + work.height + '（压缩:' + (work.scaled ? '是' : '否') + '）');
    ok(work.width >= Math.min(1200, c.photoW), '工作图宽度不低于 1200（或源图本来就更窄时保持原宽）',
        'w=' + work.width);
    if (c.compress) {
        ok(work.scaled === true && work.width >= 1200, '12MP 图压缩后宽度仍 ≥1200', 'w=' + work.width);
        // 每块色块按宽度 7.2% 估（样本实测），必须 ≥60px 才不会糊
        ok(work.width * 0.072 >= 60, '压缩后每块色块 ≥60px', (work.width * 0.072).toFixed(0) + 'px');
    } else {
        ok(work.scaled === false, '窄竖图不应再压缩（压了必糊）', 'scaled=' + work.scaled);
    }

    // ② 真实定位
    const grid = await photoRecognizer.recognizePhoto(work.path, { coordWidth: 1200 });
    const label = (grid.labels || [])[0];
    ok((grid.labels || []).length === 1, '应定位到 1 条标签', 'n=' + (grid.labels || []).length);
    if (!label) return;
    // loadPixels 只缩不放：像素数组宽度 = min(工作图宽, 1200)
    ok(grid.width === Math.min(work.width, 1200), '像素数组宽度 = min(工作图宽, 1200)',
        grid.width + ' vs ' + Math.min(work.width, 1200));
    const span = label.span;
    // 裁切发生在「源图」坐标系，几何在「像素数组」坐标系，两者差一个 k
    const k = work.width / grid.width;
    console.log('标签 span(pix) x ' + span.x0 + '..' + span.x1 + '  y ' + span.y0 + '..' + span.y1 +
        '  pitch ' + (label.pitch || 0).toFixed(1) + '  k=' + k.toFixed(3));
    const sSpan = {
        x0: span.x0 * k, x1: span.x1 * k, y0: span.y0 * k, y1: span.y1 * k,
    };

    // ③ 走完整链路（拼版 → 读字 → 解析），模型是替身，坐标与像素是真的
    draws = []; sheets = []; modelCalls = 0;
    let detail = null;
    try {
        detail = await recognizer.recognizeImageDetailed(c.photo, { fast: true, timeoutMs: 4000 });
    } catch (e) {
        detail = { error: e };
    }
    ok(modelCalls === 1, '只调一次模型', 'calls=' + modelCalls);

    // ④ 核心判据：每次裁切的源矩形都必须落在标签 span 内（允许 12% padding）
    const padX = Math.round((sSpan.x1 - sSpan.x0) * 0.12);
    const padY = Math.round((sSpan.y1 - sSpan.y0) * 0.12);
    ok(draws.length >= 1, '确实发生了拼版裁切', 'draws=' + draws.length);
    let outside = 0;
    draws.forEach(function (d, i) {
        const inside = d.sx >= sSpan.x0 - padX && (d.sx + d.sw) <= sSpan.x1 + padX &&
            d.sy >= sSpan.y0 - padY && (d.sy + d.sh) <= sSpan.y1 + padY;
        if (!inside) {
            outside++;
            if (outside <= 2) {
                console.log('    第 ' + (i + 1) + ' 块越界：x ' + Math.round(d.sx) + '..' +
                    Math.round(d.sx + d.sw) + ' y ' + Math.round(d.sy) + '..' + Math.round(d.sy + d.sh) +
                    '（标签源坐标 x ' + Math.round(sSpan.x0) + '..' + Math.round(sSpan.x1) +
                    ' y ' + Math.round(sSpan.y0) + '..' + Math.round(sSpan.y1) + '）');
            }
        }
    });
    ok(outside === 0, '所有槽位裁切都落在标签内', '越界 ' + outside + '/' + draws.length);

    // ⑤ 每个槽位都要有足够像素（否则等于把糊图放大）
    let thin = 0;
    draws.forEach(function (d) {
        const shortSide = Math.min(d.sw, d.sh);
        if (!(shortSide >= 40)) thin++;
    });
    ok(thin === 0, '每块色块源像素宽度 ≥40px', '偏小 ' + thin + ' 块');

    ok(sheets.length === 1 && sheets[0].h >= 200, '拼版尺寸合理', sheets[0] ? sheets[0].w + 'x' + sheets[0].h : 'none');

    // ⑥ 解析容错：模型把数字写散（1 0 1 8 2 2）也必须能认
    const parsed = recognizer.parseTagLines('1: 1 0 1 8 2 2');
    ok(parsed[0] === '101822', '被空格拆开的编号能还原', JSON.stringify(parsed));
    ok((detail && detail.numbers || []).indexOf('101822') >= 0, '链路最终出号',
        JSON.stringify(detail && detail.numbers));
}

(async function () {
    for (const c of CASES) await runCase(c);
    console.log('\n' + (fail === 0 ? '全部通过' : '失败 ' + fail + ' 项') + '  (' + pass + ' pass / ' + fail + ' fail)');
    process.exit(fail === 0 ? 0 : 1);
})();
