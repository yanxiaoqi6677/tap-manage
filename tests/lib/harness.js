// 共享测试环境：真像素 + 「会看图的」模型替身。
//
// 为什么要这个文件（这是本项目的核心教训）：
//   之前 14 组测试全绿，真机却一个字都读不出。原因是模型替身无条件返回 '101822'——
//   不管拼版是白图、糊图、还是裁到了背景，替身都照样回 101822。
//   于是「产出的那张图里有没有字」这件事，在测试里完全不影响任何断言。
//   换句话说：测试只验证了「代码按我的假设走」，没验证「模型真的能读出字」。
//
// 这里把替身改成「以拼版图为输入」：
//   先量这张图的可读性（墨水占比 / 对比度 / 每槽是否都有字），
//   读不出来就回 '??????'，和真模型的行为一致。
//   这样「拼版白图」「裁到标签外」「压缩过头」都会让测试真的变红。
const path = require('path');
const fs = require('fs');

function loadFixture(name) {
    const dir = path.join(__dirname, '..', 'fixtures');
    const meta = JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'));
    const rgba = new Uint8Array(fs.readFileSync(path.join(dir, name + '.rgba')));
    return { meta: meta, rgba: rgba, w: meta.width, h: meta.height };
}

// ---- 可读性度量：只用像素，不猜任何几何 ----
function measure(buf, w, h) {
    let dark = 0, sum = 0, sum2 = 0, n = w * h;
    for (let i = 0; i < n; i++) {
        const o = i * 4;
        const lum = 0.299 * buf[o] + 0.587 * buf[o + 1] + 0.114 * buf[o + 2];
        sum += lum; sum2 += lum * lum;
        if (lum < 95) dark++;
    }
    const mean = sum / n;
    const sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
    // 6 个等宽列：拼版是 6 槽横排，槽间留白对每一列的稀释是均匀的
    const bins = [];
    const step = w / 6;
    for (let b = 0; b < 6; b++) {
        let d = 0, cnt = 0;
        for (let y = 0; y < h; y++) {
            for (let x = Math.floor(b * step); x < Math.floor((b + 1) * step); x++) {
                const o = (y * w + x) * 4;
                const lum = 0.299 * buf[o] + 0.587 * buf[o + 1] + 0.114 * buf[o + 2];
                if (lum < 95) d++;
                cnt++;
            }
        }
        bins.push(cnt ? d / cnt : 0);
    }
    return { darkFrac: dark / n, mean: mean, sd: sd, bins: bins };
}

// 「这一槽里有没有字形」的判据，阈值由真实拼版图实测标定（见 golden.test.js 打印值）：
//   真拼版：整图墨水 1%~60%，每槽 ≥0.4%，对比度 sd ≥18
//   白图  ：墨水 0，sd 0
//   糊图  ：墨水 ≈0，sd 低
function readable(m) {
    if (!(m.darkFrac >= 0.008 && m.darkFrac <= 0.7)) return false;
    if (!(m.sd >= 18)) return false;
    const weak = m.bins.filter(function (v) { return v < 0.004; }).length;
    return weak === 0;
}

function install(opts) {
    const o = opts || {};
    const fx = o.fixture ? loadFixture(o.fixture) : null;
    const SRC_W = fx ? fx.w : 872;
    const SRC_H = fx ? fx.h : 1920;
    const workW = o.workW || SRC_W;
    const workH = o.workH || SRC_H;

    const env = {
        sheets: [],       // 每次 canvasToTempFilePath 产出的一张拼版图
        calls: 0,         // 模型调用次数
        answer: null,     // 强制回答（模拟模型读错/反读）
        blank: o.blank === true,   // 模拟部分安卓机型 drawImage 静默不画
        noCreateImage: o.noCreateImage === true,
        readableAgree: o.readableAgree !== false,
        fileReads: 0,              // 读原图 base64 的次数（每次都等于一次全量解码）
        decodes: 0,                // createImage 成功解码的次数
        tempFiles: 0,              // canvasToTempFilePath（JPEG 编码）次数
        stringDraws: 0,           // drawImage 收到路径字符串的次数（真机上等于白画）
    };

    function resample(dw, dh) {
        const out = new Uint8ClampedArray(dw * dh * 4);
        for (let y = 0; y < dh; y++) {
            const sy = Math.min(SRC_H - 1, Math.floor(y * SRC_H / dh));
            for (let x = 0; x < dw; x++) {
                const sx = Math.min(SRC_W - 1, Math.floor(x * SRC_W / dw));
                const si = (sy * SRC_W + sx) * 4, di = (y * dw + x) * 4;
                out[di] = fx.rgba[si]; out[di + 1] = fx.rgba[si + 1];
                out[di + 2] = fx.rgba[si + 2]; out[di + 3] = 255;
            }
        }
        return out;
    }

    function makeCtx(canvas) {
        const W = canvas.width, H = canvas.height;
        const buf = new Uint8ClampedArray(W * H * 4);
        for (let i = 0; i < W * H; i++) { buf[i * 4] = 255; buf[i * 4 + 1] = 255; buf[i * 4 + 2] = 255; buf[i * 4 + 3] = 255; }
        canvas._buf = buf;
        return {
            fillStyle: '', fillRect: function () { },
            drawImage: function (img, a, b, c, d, e, f, g, h) {
                if (env.blank) return;                 // 静默不画：真机上的那个坑
                let sx, sy, sw, sh, dx, dy, dw, dh;
                if (arguments.length === 5) {
                    dx = a; dy = b; dw = c; dh = d;
                    sx = 0; sy = 0; sw = SRC_W; sh = SRC_H;
                } else if (arguments.length === 3) {
                    dx = a; dy = b; dw = W; dh = H;
                    sx = 0; sy = 0; sw = SRC_W; sh = SRC_H;
                } else if (arguments.length >= 9) {
                    sx = a; sy = b; sw = c; sh = d; dx = e; dy = f; dw = g; dh = h;
                } else {
                    return;
                }
                if (typeof img === 'string') {
                    // 真机上这就是「拼版全是白」的成因：多数机型对路径字符串不报错、也不画。
                    // 这里如实模拟「静默不画」，并记下次数，供断言「拼版不靠路径字符串」。
                    env.stringDraws++;
                    return;
                }
                const fxr = SRC_W / workW, fyr = SRC_H / workH;
                for (let y = 0; y < dh; y++) {
                    const ty = Math.round(dy) + y;
                    if (ty < 0 || ty >= H) continue;
                    const syF = Math.floor((sy + y * sh / dh) * fyr);
                    if (syF < 0 || syF >= SRC_H) continue;
                    for (let x = 0; x < dw; x++) {
                        const tx = Math.round(dx) + x;
                        if (tx < 0 || tx >= W) continue;
                        const sxF = Math.floor((sx + x * sw / dw) * fxr);
                        if (sxF < 0 || sxF >= SRC_W) continue;
                        const si = (syF * SRC_W + sxF) * 4, ti = (ty * W + tx) * 4;
                        buf[ti] = fx.rgba[si]; buf[ti + 1] = fx.rgba[si + 1]; buf[ti + 2] = fx.rgba[si + 2]; buf[ti + 3] = 255;
                    }
                }
            },
            getImageData: function () { return { data: buf, width: W, height: H }; },
            // 真机 canvas 2d 有 createImageData/putImageData；拼版复用像素那条快路依赖它们。
            // 替身缺这两个方法时，代码会抛错并退回慢路——所以必须补上，否则测的就不是真行为。
            createImageData: function (w, h) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
            putImageData: function (id, dx, dy) {
                if (!id || !id.data) return;
                for (let y = 0; y < id.height; y++) {
                    const ty = dy + y;
                    if (ty < 0 || ty >= H) continue;
                    for (let x = 0; x < id.width; x++) {
                        const tx = dx + x;
                        if (tx < 0 || tx >= W) continue;
                        const si = (y * id.width + x) * 4, ti = (ty * W + tx) * 4;
                        buf[ti] = id.data[si]; buf[ti + 1] = id.data[si + 1]; buf[ti + 2] = id.data[si + 2]; buf[ti + 3] = 255;
                    }
                }
            },
        };
    }

    global.wx = {
        getStorageSync: function () { return ''; },
        setStorageSync: function () { }, removeStorageSync: function () { },
        getImageInfo: function (r) { r.success({ width: workW, height: workH, path: r.src }); },
        compressImage: function (r) { r.success({ tempFilePath: r.src }); },
        getFileSystemManager: function () {
            return { getFileInfo: function (r) { r.success({ size: 40960 }); },
                readFile: function (r) { env.fileReads++; r.success({ data: '' }); } };
        },
        createOffscreenCanvas: function (opt) {
            const canvas = { width: (opt && opt.width) || 300, height: (opt && opt.height) || 150 };
            canvas.getContext = function () {
                if (!canvas._ctx) canvas._ctx = makeCtx(canvas);
                return canvas._ctx;
            };
            if (!env.noCreateImage) {
                canvas.createImage = function () {
                    // 真机上 createImage 出来的对象带 width/height，loadPixels 正是靠它判断尺寸。
                    // 缺这两个字段，代码会退回「路径字符串」那条路 —— 而那条路在真机上画不出东西。
                    const img = { width: workW, height: workH };
                    Object.defineProperty(img, 'src', {
                        set: function (v) { img._src = v; setTimeout(function () { env.decodes++; if (img.onload) img.onload(); }, 0); },
                        get: function () { return img._src || ''; },
                    });
                    return img;
                };
            }
            return canvas;
        },
        canvasToTempFilePath: function (r) {
            const c = r.canvas;
            env.tempFiles++;
            env.sheets.push({ w: c.width, h: c.height, buf: c._buf || new Uint8ClampedArray(c.width * c.height * 4).fill(255) });
            r.success({ tempFilePath: 'sheet-' + (env.sheets.length - 1) + '.jpg' });
        },
        showToast: function () { }, vibrateShort: function () { },
    };

    // 模型替身：一次调用要么看拼版（有新的拼版图），要么看整图（兜底通道），
    // 两者都按真实像素判断「读不读得出」，读不出就回 ??????（与真模型一致）。
    const cloudStub = {
        llm: {
            models: { list: async function () { return []; } },
            chat: {
                completions: {
                    create: function () {
                        env.calls++;
                        let text = env.answer;
                        if (text == null) {
                            let m = null;
                            if (env.sheets.length > env._served) {
                                const s = env.sheets[env.sheets.length - 1];
                                env._served = env.sheets.length;
                                m = measure(s.buf, s.w, s.h);
                                env.lastSource = 'sheet';
                            } else {
                                const w = 360, h = Math.max(1, Math.round(workH * 360 / workW));
                                m = measure(resample(w, h), w, h);
                                env.lastSource = 'whole';
                            }
                            env.lastMeasure = m;
                            text = readable(m) ? (o.goodAnswer || '101822 黄粉黄粉绿绿') : '?????? ??????';
                        }
                        return {
                            [Symbol.asyncIterator]: async function* () {
                                yield { choices: [{ delta: { content: text } }] };
                            },
                        };
                    },
                },
            },
        },
    };

    const root = path.join(__dirname, '..', '..', 'miniprogram', 'utils');
    function stub(file, exports) {
        const p = require.resolve(path.join(root, file));
        require.cache[p] = { id: p, filename: p, loaded: true, exports: exports };
    }
    stub('cloud.js', { cloud: cloudStub });

    env.root = root;
    env.measure = measure;
    env.readable = readable;
    env.reset = function () {
        env.sheets.length = 0;
        env.calls = 0; env.fileReads = 0; env.decodes = 0; env.tempFiles = 0; env.stringDraws = 0;
        env.answer = null; env.lastMeasure = null; env._served = 0;
    };
    env.requireRecognizer = function () { return require(path.join(root, 'recognizer.js')); };
    return env;
}

module.exports = { install: install, measure: measure, readable: readable, loadFixture: loadFixture };
