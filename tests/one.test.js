// 回归：单盘室内手持照（真值 101822）。
// 这张图曾经完全定位不到标签：浅色花纹地砖也满足饱和度阈值，形成 471×1536 的连通域，
// 被 mergeCollinear 和真实标签（63×797）合并成一条，短边算成 471、节距算成 255。
//
// 锁定三件事：
//   ① 定位只出 1 条，且形状是标签（长宽比 8~20）；
//   ② 节距落在 6 块的真实值上（约 133），span 覆盖整条 6 块；
//   ③ 扫码枪闸门判「已对准」（不能被颜色种类少拦成 FLAT——这张图的黄绿块色相只有 68°）。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const det = require('../miniprogram/utils/label-detect');
const scanGate = require('../miniprogram/utils/scan-gate');

const dir = path.join(__dirname, 'fixtures');
const meta = JSON.parse(fs.readFileSync(path.join(dir, 'one101822.json'), 'utf8'));
const rgba = new Uint8Array(fs.readFileSync(path.join(dir, 'one101822.rgba')));
const W = meta.width, H = meta.height;

const found = det.detectLabels(rgba, W, H, {});
console.log('定位 ' + found.labels.length + ' 条（真值 ' + meta.truth + '）');
assert.strictEqual(found.labels.length, 1, '应只定位到 1 条标签，实际 ' + found.labels.length);

const L = found.labels[0];
const long = Math.max(L.x1 - L.x0, L.y1 - L.y0);
const short = Math.min(L.x1 - L.x0, L.y1 - L.y0);
console.log('形状 ' + long + 'x' + short + ' 长宽比 ' + (long / short).toFixed(1));
assert.ok(short < 120, '短边应是标签宽度（几十像素），实际 ' + short);
assert.ok(long / short >= 6, '长宽比至少 6，实际 ' + (long / short).toFixed(1));

const s = det.sampleByPitch(rgba, W, H, L, L.pitch || 0);
console.log('节距 ' + s.pitch.toFixed(1) + ' 跨度 ' + JSON.stringify(s.span) + ' 槽 ' + s.filled);
assert.ok(Math.abs(s.pitch - 133) < 12, '节距应约 133（6 块共 797px），实际 ' + s.pitch.toFixed(1));
assert.ok(s.span && Math.abs((s.span.y1 - s.span.y0) - 6 * s.pitch) < 6 * s.pitch * 0.15,
    'span 应覆盖 6 个槽，实际 ' + JSON.stringify(s.span));

// 扫码枪取景：整图当一帧
const small = scanGate.downsample({ data: rgba, width: W, height: H }, scanGate.FRAME_TARGET_W);
const g = scanGate.gate(small.data, small.width, small.height);
console.log('闸门 ' + g.code + ' | ' + JSON.stringify(g.stats));
assert.strictEqual(g.ok, true, '应按「已对准」通过，实际 ' + g.code + ' ' + g.hint);
assert.ok(g.stats.n === 1, '画面里应只有 1 条');
assert.ok(g.stats.shape >= 1.1, 'shape 应 ≥1.1（完整 6 块），实际 ' + g.stats.shape);

console.log('全部通过');
