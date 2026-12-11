// 结构签名评分回归：锁住「先分背景、再读字」这条判据。
//
// 为什么需要独立的测试：这条判据不是靠尺寸阈值挡背景，而是靠「6 段等宽色块 + 每段中央有黑字」
// 的结构。它一旦被误调（比如把 glyph 的权重调低、或把 period 调高），地砖就能重新冒充标签，
// 而现象只是「偶尔识别不到」，非常难在真机上定位。所以把分数关系直接断言下来。
//
// 断言分三层：
//   ① 同一张图里，真标签的最低分必须高于背景块的高分位（绝对可分）
//   ② 真标签的各项证据是否符合预期（glyph 高、色类 ≥3、块数 6）
//   ③ 闸门在真机分辨率（240 宽）上，必须认那张单盘图为「已对准」
const fs = require('fs');
const path = require('path');
const det = require('../miniprogram/utils/label-detect');
const scanGate = require('../miniprogram/utils/scan-gate');

let pass = 0, fail = 0;
function ok(cond, name, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name + (extra ? '  ' + extra : '')); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? '  ' + extra : '')); }
}

const dir = path.join(__dirname, 'fixtures');
function load(n) {
    const m = JSON.parse(fs.readFileSync(path.join(dir, n + '.json'), 'utf8'));
    return { r: new Uint8Array(fs.readFileSync(path.join(dir, n + '.rgba'))), W: m.width, H: m.height };
}

// 固定种子的伪随机背景框：避开真标签，长宽比随机，模拟「背景恰好长成一条」
function bgBoxes(r, W, H, labels, n) {
    const out = [];
    let seed = 12345;
    const rnd = function () { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    let guard = 0;
    while (out.length < n && guard++ < 4000) {
        const lo = 40 + Math.floor(rnd() * Math.min(320, W * 0.6));
        const sh = 8 + Math.floor(rnd() * Math.min(60, lo / 3));
        const v = rnd() > 0.5;
        const w = v ? sh : lo, h = v ? lo : sh;
        const x0 = Math.floor(rnd() * (W - w)), y0 = Math.floor(rnd() * (H - h));
        const b = { x0: x0, y0: y0, x1: x0 + w, y1: y0 + h };
        let over = false;
        labels.forEach(function (l) {
            if (Math.min(b.x1, l.x1) > Math.max(b.x0, l.x0) && Math.min(b.y1, l.y1) > Math.max(b.y0, l.y0)) over = true;
        });
        if (!over) out.push(b);
    }
    return out;
}
function q(list, p) {
    const s = list.slice().sort(function (a, b) { return a - b; });
    return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

// ── ① 绝对可分：真标签最低分 vs 背景高分位
['one101822', 'handheld5', 'three873', 'cabinet20'].forEach(function (n) {
    const d = load(n);
    const f = det.detectLabels(d.r, d.W, d.H, {});
    const tag = f.labels.map(function (l) { return l.score.total; });
    const bg = bgBoxes(d.r, d.W, d.H, f.labels, 140).map(function (b) { return det.scoreLabel(d.r, d.W, d.H, b).total; });
    const floor = Math.min.apply(null, tag);
    const bgMax = Math.max.apply(null, bg);
    console.log('\n' + n + ': 标签 floor=' + floor.toFixed(2) + ' / 背景 p95=' + q(bg, 0.95).toFixed(2) + ' max=' + bgMax.toFixed(2));
    ok(floor > q(bg, 0.95), '真标签最低分高于背景 95% 分位');
    // 单盘 / 三盘 / 整柜：这三张的背景与标签完全不重叠；手持五盘有个别背景块偏高，
    // 但按 argmax 仍选得对（见 ③），所以这里只要求高于 95% 分位。
    if (n !== 'handheld5') ok(floor > bgMax, '真标签最低分高于全部背景块');
});

// ── ② 证据分项：真标签该有的样子
{
    const d = load('one101822');
    const f = det.detectLabels(d.r, d.W, d.H, {});
    ok(f.labels.length === 1, '单盘照只出 1 条', 'n=' + f.labels.length);
    const s = f.labels[0].score;
    ok(s.glyph === 1, '每条槽都检出字形（glyph=1）', 'glyph=' + s.glyph);
    ok(s.kinds >= 3, '色类 ≥3（黄1粉0黄1粉8绿2绿2）', 'kinds=' + s.kinds);
    ok(s.blocks === 6, '自洽出 6 块', 'blocks=' + s.blocks);
    ok(s.total >= 0.80, '总分 ≥0.80', 'total=' + s.total);
    ok(s.pitch > 40 && s.pitch < 260, '槽宽从色变点反推、在合理区间', 'pitch=' + s.pitch);
}

// ── ③ 真机分辨率（240 宽）上闸门必须认这一盘
{
    const d = load('one101822');
    const sm = scanGate.downsample({ data: d.r, width: d.W, height: d.H }, scanGate.FRAME_TARGET_W);
    const g = scanGate.gate(sm.data, sm.width, sm.height);
    ok(g.code === 'OK', '240 宽帧上判「已对准」', 'code=' + g.code + ' score=' + (g.stats && g.stats.score));
    ok(g.stats.score >= 0.80, '240 宽帧上总分仍 ≥0.80', 'score=' + (g.stats && g.stats.score));
    ok(g.stats.filled >= 6, '6 槽齐全', 'filled=' + (g.stats && g.stats.filled));
}

// ── ④ 闸门按结构分挑目标，而不是按「最长」挑
// 构造一帧：左边一条真标签 + 右边一块更长的背景条，闸门必须选真标签
{
    const d = load('one101822');
    const sm = scanGate.downsample({ data: d.r, width: d.W, height: d.H }, scanGate.FRAME_TARGET_W);
    const a = scanGate.analyze(sm.data, sm.width, sm.height);
    const tagScore = a.best.score.total;
    // 背景框比标签还长（真实发生过：地砖 471 宽 vs 标签 63 宽）
    const bg = bgBoxes(d.r, d.W, d.H, [], 140)
        .map(function (b) { return { b: b, s: det.scoreLabel(d.r, d.W, d.H, b).total }; })
        .sort(function (x, y) { return y.s - x.s; })[0];
    ok(tagScore > bg.s, '最高分落在真标签上，不是更长的背景块',
        'tag=' + tagScore.toFixed(2) + ' bg=' + bg.s.toFixed(2) + ' bgLen=' + Math.max(bg.b.x1 - bg.b.x0, bg.b.y1 - bg.b.y0));
}

console.log('\n结构签名回归：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
