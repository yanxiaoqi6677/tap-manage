// 本地字形比对（utils/glyph-match.js）的回归测试。
//
// 为什么必须有这一组：
//   这个模块会直接影响「出号」与「是否标需核对」。如果它悄悄退化（掩码口径变了、
//   阈值被调松了），现象会非常隐蔽——界面照样出号，只是错号开始进台账。
//   所以这里的断言全部基于真实照片的像素，且明确区分：
//     ① 上界（同一张图学、同一张图认，证明口径没漂）
//     ② 跨照片（模板只来自另一张图，证明泛化与门禁是否可靠）
//     ③ fail-safe（小字宽景图必须「全部低置信」，而不是猜一个）
const path = require('path');
const fs = require('fs');

const APP = path.join(__dirname, '..', 'miniprogram');
const store = {};
global.wx = {
    getStorageSync: function (k) { return store[k] === undefined ? '' : store[k]; },
    setStorageSync: function (k, v) { store[k] = v; },
    removeStorageSync: function (k) { delete store[k]; },
};

const gm = require(path.join(APP, 'utils', 'glyph-match'));
const det = require(path.join(APP, 'utils', 'label-detect'));
const seed = require(path.join(APP, 'utils', 'glyph-templates'));

let pass = 0, fail = 0;
function t(name, fn) {
    try { fn(); pass++; console.log('  ok   ' + name); }
    catch (e) { fail++; console.log('  FAIL ' + name + ' -> ' + (e && e.message)); }
}

function loadFixture(name) {
    const dir = path.join(__dirname, 'fixtures');
    const meta = JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'));
    const rgba = new Uint8Array(fs.readFileSync(path.join(dir, name + '.rgba')));
    return { meta: meta, data: rgba, w: meta.width, h: meta.height };
}

function locate(fx) {
    const found = det.detectLabels(fx.data, fx.w, fx.h, {});
    const pitch = det.estimatePitch(fx.data, fx.w, fx.h, found.labels);
    return found.labels.map(function (l) {
        const s = det.sampleByPitch(fx.data, fx.w, fx.h, l, l.pitch || pitch);
        const g = s.span || { x0: l.x0, y0: l.y0, x1: l.x1, y1: l.y1 };
        return {
            x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1, pitch: (s.pitch || pitch), filled: s.filled,
            rgbs: (s.slots || []).map(function (z) { return z && z.rgb ? z.rgb : null; }),
        };
    });
}

function readFixture(file) {
    const fx = loadFixture(file);
    const pixels = { data: fx.data, width: fx.w, height: fx.h };
    return locate(fx).map(function (it) { return gm.readTag(pixels, it, it.rgbs); });
}

function seedOnly(digits) {
    gm.resetStore();
    const picks = {};
    digits.forEach(function (d) { if (seed.tpl[d]) picks[d] = seed.tpl[d]; });
    gm.seedStore(picks);
}

const HH = ['104376', '104377', '104378', '104405', '104409'];

// ---------- ① 模板与编码 ----------
t('出厂模板覆盖 0~9 全部数字', function () {
    seedOnly('0123456789'.split(''));
    const st = gm.stats();
    for (let d = 0; d <= 9; d++) {
        if (!seed.tpl[String(d)] || !seed.tpl[String(d)].length) throw new Error('缺数字 ' + d);
    }
    if (!/0:\d/.test(st.variants)) throw new Error('统计异常: ' + st.variants);
});

t('模板编码往返后仍可匹配（量化误差可忽略）', function () {
    const v = new Float64Array(16 * 24);
    for (let i = 0; i < v.length; i++) v[i] = Math.abs(Math.sin(i * 0.7)) * 0.8;
    const back = gm.decodeVariant(gm.encodeVariant(v));
    if (!back || back.length !== v.length) throw new Error('长度不一致');
    const c = gm.shiftedCorr(gm.normalize(v), gm.normalize(back));
    if (c < 0.995) throw new Error('往返相关性过低: ' + c.toFixed(4));
});

// ---------- ② 上界：同图学、同图认 ----------
t('同条件下 5 盘全对且全位高置信', function () {
    seedOnly(['0', '1', '3', '4', '5', '6', '7', '8', '9']);
    const rows = readFixture('handheld5');
    if (rows.length !== 5) throw new Error('定位到 ' + rows.length + ' 条，期望 5 条');
    rows.forEach(function (r, i) {
        if (r.no !== HH[i]) throw new Error('第 ' + (i + 1) + ' 条读成 ' + r.no + '，真值 ' + HH[i]);
        if (!r.ok) throw new Error('第 ' + (i + 1) + ' 条有低置信位: ' + JSON.stringify(r.cells.map(function (c) { return c.d + c.score.toFixed(2); })));
    });
});

t('同一盘两次比对结果完全一致（确定性）', function () {
    seedOnly(['0', '1', '3', '4', '5', '6', '7', '8', '9']);
    const a = readFixture('handheld5').map(function (r) { return r.no; }).join(',');
    const b = readFixture('handheld5').map(function (r) { return r.no; }).join(',');
    if (a !== b) throw new Error('两次结果不同: ' + a + ' vs ' + b);
});

// ---------- ③ 跨照片：模板只来自另一张图 ----------
t('跨照片：模板里有的数字 13/13 全对', function () {
    seedOnly(['0', '1', '2', '8']);
    const rows = readFixture('handheld5');
    let hit = 0, tot = 0;
    const bad = [];
    rows.forEach(function (r, i) {
        for (let k = 0; k < 6; k++) {
            const d = HH[i][k];
            if (d !== '0' && d !== '1' && d !== '2' && d !== '8') continue;
            tot++;
            if (r.no[k] === d) hit++;
            else bad.push('#' + (i + 1) + '位' + (k + 1) + ' 应' + d + '得' + r.no[k]);
        }
    });
    if (tot !== 13) throw new Error('可测位数应为 13，实际 ' + tot);
    if (hit !== tot) throw new Error('跨照片命中 ' + hit + '/' + tot + '：' + bad.join('; '));
});

t('跨照片：模板里没有的数字必须低置信（不猜）', function () {
    seedOnly(['0', '1', '2', '8']);
    const rows = readFixture('handheld5');
    const rowsOk = rows.filter(function (r) { return r.ok; });
    // handheld 的编号里有 3/4/5/6/7/9，模板里没有这些 → 6 位不可能全高置信
    if (rowsOk.length) throw new Error('模板缺 6 个数字，却有 ' + rowsOk.length + ' 条被标全位高置信');
});

// ---------- ④ fail-safe：小字宽景图不许硬猜 ----------
t('小字宽景图（cabinet20）全部低置信', function () {
    seedOnly('0123456789'.split(''));
    const rows = readFixture('cabinet20');
    if (!rows.length) throw new Error('一条都没定位到');
    const okRows = rows.filter(function (r) { return r.ok; });
    if (okRows.length) throw new Error('有 ' + okRows.length + ' 条被标全位高置信，实际切不到字');
});

// ---------- ⑤ 校验器 ----------
t('校验器：本地确定的位被改动 → 报 dissent', function () {
    seedOnly(['0', '1', '3', '4', '5', '6', '7', '8', '9']);
    const r = readFixture('handheld5')[0];
    const tampered = r.no.slice(0, 3) + (r.no[3] === '3' ? '8' : '3') + r.no.slice(4);
    const vf = gm.verify(tampered, r);
    if (!vf.dissent.length) throw new Error('没有报出不一致');
    if (vf.dissent[0] !== 3) throw new Error('报错位置不对: ' + JSON.stringify(vf.dissent));
});

t('校验器：本地没把握的位保持沉默', function () {
    seedOnly(['0', '1']);   // 只有 0/1 两个数字，其余位的最高分必然低于阈值
    const r = readFixture('handheld5')[0];
    // 只改动「库里没有模板」的位置（第 3~6 位），本地不该对此发表意见
    const tampered = r.no.slice(0, 2) + '9999';
    const vf = gm.verify(tampered, r);
    if (vf.dissent.length) throw new Error('本地低置信时不该报 dissent: ' + JSON.stringify(vf.dissent));
    if (vf.checked !== 2) throw new Error('只应校验 2 位，实际 ' + vf.checked);
});

// ---------- ⑥ 学习与成熟门禁 ----------
t('学习会新增变体并累计已确认编号数', function () {
    gm.resetStore();
    const fx = loadFixture('handheld5');
    const pixels = { data: fx.data, width: fx.w, height: fx.h };
    const it = locate(fx)[0];
    const before = gm.stats().learned;
    const added = gm.learnTag(pixels, it, it.rgbs, HH[0]);
    const after = gm.stats().learned;
    if (!added) throw new Error('一个变体都没学到');
    if (after !== before + 1) throw new Error('learned 计数没加: ' + before + '→' + after);
});

t('同一个字形重复学习不会把库撑满', function () {
    gm.resetStore();
    const fx = loadFixture('handheld5');
    const pixels = { data: fx.data, width: fx.w, height: fx.h };
    const it = locate(fx)[0];
    gm.learnTag(pixels, it, it.rgbs, HH[0]);
    const n1 = gm.stats().variants;
    gm.learnTag(pixels, it, it.rgbs, HH[0]);
    const n2 = gm.stats().variants;
    if (n1 !== n2) throw new Error('重复学习改变了库: ' + n1 + ' → ' + n2);
});

t('每个数字的变体数有上限（不会无限增长）', function () {
    for (let k = 0; k < 12; k++) {
        const v = new Float64Array(16 * 24);
        for (let i = 0; i < v.length; i++) v[i] = Math.abs(Math.sin(i * (0.5 + k * 0.13))) * 0.9;
        gm.addVariant('7', v);
    }
    const st = gm.stats();
    const n = parseInt((st.variants.match(/7:(\d+)/) || [])[1] || '0', 10);
    if (n > 4) throw new Error('变体数超上限: ' + n);
});

t('成熟门禁：没攒够已确认编号时不许本地出号', function () {
    gm.resetStore();
    if (gm.isMature()) throw new Error('空库被判成熟');
    seedOnly('0123456789'.split(''));
    if (gm.isMature()) throw new Error('只有出厂模板（learned=0）就被判成熟，会拿别人的照片出号');
});

t('成熟门禁：学够 8 盘且十个字都见过才开启', function () {
    gm.resetStore();
    const hh = loadFixture('handheld5');
    const px = { data: hh.data, width: hh.w, height: hh.h };
    const items = locate(hh);
    // handheld5 的 5 盘覆盖 0/1/3/4/5/6/7/8/9，缺 2
    for (let round = 0; round < 3; round++) {
        items.forEach(function (it, i) { gm.learnTag(px, it, it.rgbs, HH[i]); });
    }
    // 15 次可信读数，但缺数字 2 → 不该成熟（否则「2」只能靠猜）
    if (gm.isMature()) throw new Error('缺数字 2 仍被判成熟');
    const one = loadFixture('one101822');
    const opx = { data: one.data, width: one.w, height: one.h };
    gm.learnTag(opx, locate(one)[0], locate(one)[0].rgbs, '101822');
    if (!gm.isMature()) throw new Error('十个字齐了仍不成熟: ' + gm.stats().variants + ' learned=' + gm.stats().learned);
});

// ---------- ⑦ 识别入口的接线 ----------
t('readTag 在无像素/无块色时返回 null 或低置信，不抛错', function () {
    if (gm.readTag(null, { x0: 0, y0: 0, x1: 10, y1: 10 }, null) !== null) throw new Error('无像素应返回 null');
    const fx = loadFixture('handheld5');
    const r = gm.readTag({ data: fx.data, width: fx.w, height: fx.h }, locate(fx)[0], null);
    if (!r || r.ok) throw new Error('没有块色时不该判高置信');
});

console.log('\n' + (fail ? 'FAILED ' + fail + ' / ' : '') + pass + ' passed' + (fail ? ', ' + fail + ' failed' : ''));
process.exit(fail ? 1 : 0);
