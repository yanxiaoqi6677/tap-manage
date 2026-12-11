// 扫码枪闸门：判断「当前画面里是不是正好一盘、标签完整、够大」。
//
// 闸门只做一件事：告诉用户「现在能不能按」。它不能决定「能不能出号」——
// 早期版本把闸门写成了硬门禁（不过就不拍），结果只要有一条阈值和真机对不上，
// 用户就一直停在「把标签对准框内」，永远扫不到号。现在改成：
//   闸门合格 → 自动连拍；闸门不合格但画面里确实有标签 → 计时兜底自动拍；
//   用户也可以随时手动按一下（相当于扫码枪的扳机）。
//
// 本模块是纯函数（只吃 RGBA 像素），可在 Node 里用真实照片回归：
//   normalizeFrame(frame)  -> { data, width, height } | { error }
//   downsample(frame, 240) -> { data, width, height }
//   gate(data, W, H)       -> { ok, code, hint, box, sample, stats }

const det = require('./label-detect');

const FRAME_TARGET_W = 240;    // 快判用（每帧都跑，必须便宜）
const FINE_TARGET_W = 360;     // 快判说「没看到标签」时再降一档复查，防小目标漏检

function uniq(list) {
    const out = [];
    for (let i = 0; i < list.length; i++) if (out.indexOf(list[i]) < 0) out.push(list[i]);
    return out;
}

// camera 帧理论上给的是 RGBA，但不同机型/版本给过 3 通道、甚至宽高缺失。
// 这里统一成「一定是 RGBA」或返回明确错误码，绝不让下游拿到半截数据后静默全黑。
function normalizeFrame(frame) {
    if (!frame || !frame.data) return { error: 'EMPTY', message: '没有帧数据' };
    const buf = frame.data;
    const bytes = (buf.byteLength !== undefined) ? buf.byteLength : (buf.length || 0);
    let w = Math.round(Number(frame.width) || 0);
    let h = Math.round(Number(frame.height) || 0);

    if (!w || !h) {
        // 宽高缺失：按 byteLength 反推（假设 4 通道、4:3）
        if (bytes % 4 === 0) {
            const px = bytes / 4;
            h = Math.round(Math.sqrt(px * 3 / 4));
            w = Math.round(px / h);
        }
        if (!w || !h) return { error: 'NOSIZE', message: '帧尺寸未知', bytes: bytes };
    }

    const need = w * h * 4;
    if (bytes >= need) {
        return { data: new Uint8Array(buf, 0, need), width: w, height: h, format: 'rgba' };
    }
    if (bytes >= w * h * 3) {
        // 3 通道：补齐 alpha，避免下游读到越界的 undefined 变成全黑
        const src = new Uint8Array(buf, 0, w * h * 3);
        const out = new Uint8Array(need);
        for (let i = 0, s = 0, d = 0; i < w * h; i++, s += 3, d += 4) {
            out[d] = src[s]; out[d + 1] = src[s + 1]; out[d + 2] = src[s + 2]; out[d + 3] = 255;
        }
        return { data: out, width: w, height: h, format: 'rgb' };
    }
    return {
        error: 'FORMAT',
        message: '帧格式不认识（' + bytes + ' 字节 / ' + w + '×' + h + '）',
        bytes: bytes, width: w, height: h,
    };
}

// 闸门只需要几何，降采样足够；step 取整会让实际宽度略有偏差，一律以返回值为准
function downsample(frame, targetW) {
    const w = frame.width, h = frame.height;
    const tw = targetW || FRAME_TARGET_W;
    const step = Math.max(1, Math.round(w / tw));
    const dw = Math.max(1, Math.floor(w / step));
    const dh = Math.max(1, Math.floor(h / step));
    const src = frame.data;
    const out = new Uint8Array(dw * dh * 4);
    for (let y = 0; y < dh; y++) {
        const sy = y * step;
        for (let x = 0; x < dw; x++) {
            const si = (sy * w + x * step) * 4;
            const di = (y * dw + x) * 4;
            out[di] = src[si];
            out[di + 1] = src[si + 1];
            out[di + 2] = src[si + 2];
            out[di + 3] = 255;
        }
    }
    return { data: out, width: dw, height: dh };
}

// 从一个已降采样的帧里挑出最大的一条，并算出全部判据所需数字。
// 返回 stats 是为了把「为什么没过」变成可见数字（页面上有一行诊断，真机排障全靠它）。
function analyze(data, W, H) {
    const found = det.detectLabels(data, W, H, {});
    const labels = found.labels || [];
    if (!labels.length) {
        return { ok: false, code: 'NONE', hint: '没看到标签，把标签放进框内', stats: { w: W, h: H, n: 0 } };
    }

    // 按「结构分」挑目标，不按长度挑。
    // 长度是个坏判据：背景（地砖花纹、桌面、柜体）往往比标签还长——
    // 实测一张单盘照里地砖连通域 471×1536，而真标签只有 63×799。
    // 结构分看的是「6 段等宽色块 + 每段中央有黑字」，背景伪造不了。
    const scoreOf = function (l) { return (l.score && l.score.total) || 0; };
    let best = labels[0], bestScore = -1;
    labels.forEach(function (l) {
        const s = scoreOf(l);
        if (s > bestScore) { bestScore = s; best = l; }
    });
    // 老数据没有 score（或被外部传入的裸 label）时退化为按长度挑
    if (bestScore <= 0) {
        let bestLen = -1;
        labels.forEach(function (l) {
            const len = Math.max(l.x1 - l.x0, l.y1 - l.y0);
            if (len > bestLen) { bestLen = len; best = l; }
        });
        bestScore = 0;
    }
    // 「够像标签」的条数：背景碎片不进这个计数，否则一盘 + 三块地砖会被判成「画面里有 4 盘」
    const STRONG = 0.50;
    const strongN = labels.filter(function (l) { return scoreOf(l) >= STRONG; }).length;

    const long = Math.max(best.x1 - best.x0, best.y1 - best.y0);
    const short = Math.min(best.x1 - best.x0, best.y1 - best.y0);
    const ratio = long / Math.max(W, H);
    const cx = ((best.x0 + best.x1) / 2) / W;
    const cy = ((best.y0 + best.y1) / 2) / H;

    const pitch = best.pitch || det.estimatePitch(data, W, H, labels);
    const sample = det.sampleByPitch(data, W, H, best, pitch);
    const filled = sample.filled || 0;
    const keys = uniq((sample.slots || []).map(function (s) { return s ? s.key : ''; }).filter(Boolean));
    const shape = (short > 4 && pitch > 2) ? (pitch / short) : 0;

    const sc = best.score || {};
    const stats = {
        w: W, h: H, n: labels.length, strong: strongN, long: long, short: short,
        ratio: +ratio.toFixed(2), cx: +cx.toFixed(2), cy: +cy.toFixed(2),
        pitch: +pitch.toFixed(1), filled: filled, keys: keys.length,
        shape: +shape.toFixed(2),
        score: +bestScore.toFixed(2),
        period: +((sc.period || 0).toFixed(2)),
        glyph: +((sc.glyph || 0).toFixed(2)),
        kinds: sc.kinds || 0,
    };
    return { best: best, sample: sample, labels: labels, stats: stats, score: bestScore, strongN: strongN };
}

// 判据顺序按「用户容易犯的错」排：先看有没有盘，再看是不是好几盘，再看距离，最后看标签完整性。
// 阈值刻意放得比早期宽：闸门放宽只是多拍几张高清图（本地判据本来就分不清 30%/40%），
// 卡太死则会让用户完全扫不出东西。
function gate(data, W, H, options) {
    const opts = options || {};
    const a = analyze(data, W, H);
    if (!a.best) return a;

    const st = a.stats;
    const best = a.best;
    const sample = a.sample;

    // 结构分太低：画面里没有像标签的东西（地砖、桌面、磁带壳）。
    // 这一条是「先分背景、再识别」的守门人：分数不够就根本不发模型请求，
    // 避免把背景裁片送去读字、又读出一串假编号。
    // 0.40 的取法：实测整柜最难的（暗光 + 只露 4 块）真标签 0.47，背景最高 0.36。
    if (a.score < 0.40) {
        return {
            ok: false, code: 'NOTAG', box: best, sample: sample, stats: st,
            hint: '没找到标签，把 6 个彩色方块整条对准框',
        };
    }
    // 画面里盘太多：只数「像标签的」，背景碎片不计入
    if (st.strong >= 4 && !opts.allowMany) {
        return {
            ok: false, code: 'MANY', box: best, sample: sample, stats: st,
            hint: '画面里有 ' + st.strong + ' 盘，一次只放一盘',
        };
    }
    if (st.ratio < 0.20) {
        return { ok: false, code: 'FAR', box: best, sample: sample, stats: st, hint: '太远了，靠近一点' };
    }
    if (st.ratio > 1.05) {
        return { ok: false, code: 'NEAR', box: best, sample: sample, stats: st, hint: '太近了，稍微拉远' };
    }
    // 6 槽：只露 4 块时读出来一定错位，必须提示拍全。5 块放行（末位可能只是被手挡了一点，
    // 拍高清图后常常能读出来），由读字通道兜底。
    if (st.filled < 5) {
        return {
            ok: false, code: 'PARTIAL', box: best, sample: sample, stats: st,
            hint: '只看到 ' + st.filled + ' 块，把整条标签放进框',
        };
    }
    // 色块是竖长的：节距明显小于块宽，说明长边被切断（只露半条却仍能凑满 6 槽）。
    // 实测完整标签 shape=1.4~2.1，只露半条时 pitch 减半 → shape≈0.89，取 1.10 能分开。
    // 这条只是提示，不是门禁：判 SHAPE 后仍会走兜底拍照，用户看提示会自己把标签摆正。
    if (st.shape && st.shape < 1.10) {
        return {
            ok: false, code: 'SHAPE', box: best, sample: sample, stats: st,
            hint: '标签没拍全，把整条放进框',
        };
    }
    // 颜色种类太少：对上的是贴纸/底座/单色壳，不是印着彩色方块的标签。
    // 只要求 ≥2 种：颜色不编码数字，也不参与读数，这里唯一的用途是排除「一片素色」。
    // 实测一张室内手持照里黄绿块的色相只有 68°（被判黄）、粉色被 JPEG 噪声撕成红/粉碎片，
    // 6 块真标签算出来只有 2 类色——按 ≥3 拦会把整盘真标签误判成「不是标签正面」。
    if (st.keys < 2) {
        return {
            ok: false, code: 'FLAT', box: best, sample: sample, stats: st,
            hint: '对上标签正面（彩色方块那一面）',
        };
    }
    return { ok: true, code: 'OK', box: best, sample: sample, stats: st, hint: '已对准，保持一下…' };
}

// 常规闸门没框到倾斜标签时，用连续的条纹和色带作第二个拍照信号。
function alignedFrame(frame) {
    const { findAlignmentLines } = require('./single-label-alignment');
    const span = Math.max(frame.width, frame.height);
    const lines = findAlignmentLines(frame).filter(line =>
        line.color && line.score >= 48 && line.color.last - line.color.first >= span * 0.20);
    if (!lines.length) return null;
    const best = lines[0];
    const cross = best.horizontal ? frame.height : frame.width;
    if (lines.some(line => line.horizontal !== best.horizontal ||
        Math.abs(line.anchor - best.anchor) > cross * 0.12)) return null;
    return {
        ok: true, code: 'ALIGN', hint: '已找到标签，保持一下…',
        stats: {
            w: frame.width, h: frame.height, n: 1, strong: 1,
            ratio: (best.color.last - best.color.first) / span,
        },
    };
}

module.exports = {
    normalizeFrame: normalizeFrame,
    downsample: downsample,
    gate: gate,
    alignedFrame: alignedFrame,
    analyze: analyze,
    FRAME_TARGET_W: FRAME_TARGET_W,
    FINE_TARGET_W: FINE_TARGET_W,
};
