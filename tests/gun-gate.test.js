// 扫码枪闸门回归：用真实照片像素模拟「扫码枪取景帧」，验证典型取景的判断，
// 以及两种真机上真出现过的帧异常（3 通道、宽高缺失）。
//   A 一盘居中够大        → 通过
//   B 同一盘但离得远      → FAR
//   C 整排五盘            → MANY
//   D 只露出标签一截      → 拦下（PARTIAL/SHAPE/FAR/NEAR）
//   E 3 通道帧            → normalizeFrame 补齐为 RGBA，仍能判定（不再全黑）
//   F 宽高缺失            → 能从字节数反推尺寸
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const scanGate = require('../miniprogram/utils/scan-gate');
const det = require('../miniprogram/utils/label-detect');

const dir = path.join(__dirname, 'fixtures');
const meta = JSON.parse(fs.readFileSync(path.join(dir, 'handheld5.json'), 'utf8'));
const RGBA = new Uint8Array(fs.readFileSync(path.join(dir, 'handheld5.rgba')));
const W = meta.width, H = meta.height;

function crop(x0, y0, x1, y1) {
    const w = x1 - x0, h = y1 - y0;
    const out = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const si = ((y0 + y) * W + (x0 + x)) * 4;
            const di = (y * w + x) * 4;
            out[di] = RGBA[si];
            out[di + 1] = RGBA[si + 1];
            out[di + 2] = RGBA[si + 2];
            out[di + 3] = 255;
        }
    }
    return { data: out, width: w, height: h };
}

function placedInto(frame, scale, cw, ch) {
    const nw = Math.max(1, Math.round(frame.width * scale));
    const nh = Math.max(1, Math.round(frame.height * scale));
    const out = new Uint8Array(cw * ch * 4);
    for (let i = 0; i < cw * ch; i++) {
        out[i * 4] = 24; out[i * 4 + 1] = 27; out[i * 4 + 2] = 32; out[i * 4 + 3] = 255;
    }
    const ox = Math.round((cw - nw) / 2), oy = Math.round((ch - nh) / 2);
    for (let y = 0; y < nh; y++) {
        for (let x = 0; x < nw; x++) {
            const sx = Math.min(frame.width - 1, Math.floor(x / scale));
            const sy = Math.min(frame.height - 1, Math.floor(y / scale));
            const si = (sy * frame.width + sx) * 4;
            const dx = ox + x, dy = oy + y;
            if (dx < 0 || dy < 0 || dx >= cw || dy >= ch) continue;
            const di = (dy * cw + dx) * 4;
            out[di] = frame.data[si];
            out[di + 1] = frame.data[si + 1];
            out[di + 2] = frame.data[si + 2];
        }
    }
    return { data: out, width: cw, height: ch };
}

// 与页面完全一致的两档判定：240 宽说「没看到标签」时再用 360 复查一次
function run(frame) {
    const norm = scanGate.normalizeFrame(frame);
    assert(!norm.error, 'normalizeFrame 不应报错：' + (norm.message || norm.error));
    const small = scanGate.downsample(norm, scanGate.FRAME_TARGET_W);
    let g = scanGate.gate(small.data, small.width, small.height);
    if (g.code === 'NONE') {
        const fine = scanGate.downsample(norm, scanGate.FINE_TARGET_W);
        const g2 = scanGate.gate(fine.data, fine.width, fine.height);
        if (g2.code !== 'NONE') g = g2;
    }
    return g;
}

let pass = 0, fail = 0;
function check(name, cond, info) {
    if (cond) { pass++; console.log('  ✓ ' + name + (info ? '  ' + info : '')); }
    else { fail++; console.log('  ✗ ' + name + '  ' + info); }
}

const found = det.detectLabels(RGBA, W, H, {});
console.log('原图定位到 ' + found.labels.length + ' 条');
assert(found.labels.length === 5, 'handheld5 应定位到 5 条');

const target = found.labels[2];
const padX = Math.round((target.x1 - target.x0) * 0.9);
const padY = Math.round((target.y1 - target.y0) * 0.12);
const one = crop(
    Math.max(0, target.x0 - padX), Math.max(0, target.y0 - padY),
    Math.min(W, target.x1 + padX), Math.min(H, target.y1 + padY)
);

console.log('\nA 一盘居中够大 (' + one.width + 'x' + one.height + ')');
let g = run(one);
check('通过闸门', g.ok === true, 'code=' + g.code + ' hint=' + g.hint);
check('6 槽齐全', g.ok && g.sample && g.sample.filled === 6, 'filled=' + (g.sample && g.sample.filled));
check('带诊断数字', g.ok && g.stats && g.stats.ratio > 0 && g.stats.keys >= 3,
    'ratio=' + (g.stats && g.stats.ratio) + ' keys=' + (g.stats && g.stats.keys) + ' shape=' + (g.stats && g.stats.shape));

console.log('\nB 同一盘但离得远（缩到 45% 塞进大画面）');
g = run(placedInto(one, 0.45, 900, 1200));
check('提示靠近', g.ok === false && (g.code === 'FAR' || g.code === 'MANY' || g.code === 'NONE'),
    'code=' + g.code + ' hint=' + g.hint);

console.log('\nC 整排五盘');
g = run(crop(0, 560, W, Math.min(H, 1120)));
check('提示一次只放一盘', g.ok === false && g.code === 'MANY', 'code=' + g.code + ' hint=' + g.hint);

console.log('\nD 只露出标签一截');
const half = found.labels[1];
g = run(crop(
    Math.max(0, half.x0 - 30), Math.max(0, half.y0 - 20),
    Math.min(W, half.x1 + 30), Math.round((half.y0 + half.y1) / 2)
));
check('拦下并提示补齐', g.ok === false && ['PARTIAL', 'SHAPE', 'FAR', 'NEAR', 'MANY', 'FLAT'].indexOf(g.code) >= 0,
    'code=' + g.code + ' hint=' + g.hint);

console.log('\nE 3 通道帧（真机某些版本如此，旧代码会读成全黑）');
const rgb = new Uint8Array(one.width * one.height * 3);
for (let i = 0, s = 0; i < one.width * one.height; i++, s += 3) {
    rgb[s] = one.data[i * 4]; rgb[s + 1] = one.data[i * 4 + 1]; rgb[s + 2] = one.data[i * 4 + 2];
}
const norm3 = scanGate.normalizeFrame({ data: rgb.buffer, width: one.width, height: one.height });
check('3 通道补齐为 RGBA', !norm3.error && norm3.format === 'rgb' && norm3.data.length === one.width * one.height * 4,
    'format=' + norm3.format + ' len=' + (norm3.data && norm3.data.length));
const s3 = scanGate.downsample(norm3, scanGate.FRAME_TARGET_W);
const g3 = scanGate.gate(s3.data, s3.width, s3.height);
check('3 通道帧仍能通过闸门', g3.ok === true, 'code=' + g3.code);

console.log('\nF 宽高缺失的帧');
const norm0 = scanGate.normalizeFrame({ data: one.data.buffer });
check('能从字节数反推尺寸', !norm0.error && norm0.width > 10 && norm0.height > 10,
    norm0.width + 'x' + norm0.height + ' err=' + norm0.error);

console.log('\n闸门回归：' + pass + ' 通过 / ' + fail + ' 失败');
if (fail) process.exit(1);
