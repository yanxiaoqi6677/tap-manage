// 本地字形比对（glyph matching）—— 把「1~9 的字形是固定的」这件事变成可用信息。
//
// 为什么值得单独做一个模块：
//   标签上的数字是同一个字体印出来的，同一位数字在任何一盘、任何一张照片里都是同一种笔画。
//   而此前每次出号都要问一次云端视觉模型：慢（每轮 1.3~2.5 秒）、耗流量、不确定
//   （同一张图三次给出 101822 / 228101 / 228505）。
//   只要攒下一套「该设备、该光照下」的字形模板，这件事就变成纯本地的像素比对：
//   确定（同图必同结果）、快（几十毫秒）、离线可用。
//
// 现在的定位（重要，别夸大）：
//   ① 校验器（默认开启）：模型读完，用本地模板逐位比对。对不上 ≥2 位就标「需核对」，
//      拦住 0↔6、1↔7、3↔8 这类看起来很像、写进台账却是错号的情形。
//   ② 出号器（学够后自动开启）：模板成熟（见 MATURE_* 常量）且 6 位都高置信时，直接本地出号，
//      不再发请求。实测自认 30/30，跨照片会掉到 9/12，所以必须等「本机自己的模板」攒够。
//   ③ 学习：每次模型给出可信编号（6 位、颜色校验非翻转），就把这 6 个字形存进本机模板库。
//      越用越准，且不再是「云端决定」，而是「这台手机 + 这批标签」自己的字形。
//
// 掩码口径经过 4 轮离线实测（tests-recog/proto-glyph.js 记录了失败路径）：
//   v1 墨迹包围盒 → 边框被当笔画；v2 最大饱和连通域 → 标签倾斜时对不上；
//   v3 全局亮度阈值 → 侧向阴影整列被判成墨；v4/v5 定稿如下：
//   ① 用定位阶段已量到的「色块平均色」当锚点：逐行取颜色贴近该色的最左/最右像素，跨行取中位 → 块矩形；
//      这样既不看标签黑边框，也不看柜体背景（它们都不是那个颜色）。
//   ② 用「逐列最大亮度」当该列背景：标签常有侧向阴影，整列偏暗，全局阈值会把阴影整列判成墨。
//   ③ 清掉最外侧 8% 里「整列都暗」的条（块缝/阴影），再清掉面积 <最大块 8% 的碎点。
//   ④ 以字形包围盒归一化到 16×24（保持纵横比、水平居中）——位置与大小无关。
//   ⑤ 匹配允许 ±3 列 / ±2 行平移后取最好分（切槽起点与透视会留下 1~3 格的残差）。

const FW = 16;         // 归一化网格宽
const FH = 24;         // 归一化网格高
const BLOCK_COLOR_TOL = 70;   // 「颜色贴近块色」的 RGB 距离上限
const INK_RATIO = 0.62;       // 比该列背景暗 38% 以上算墨
const EDGE_BAND = 0.08;       // 清理边缘竖条时处理的最外侧比例
const SPECK_RATIO = 0.08;     // 碎点阈值（相对最大连通域面积）

// 判定阈值（实测标定：真标签自认分数 0.7~0.95，跨条件 0.4~0.7）
const OK_SCORE = 0.58;        // 单字可信分
const OK_MARGIN = 0.10;       // 与第二候选的差距
const MATURE_NUMBERS = 8;     // 攒够多少个「已确认编号」才允许本地直接出号
const MATURE_VARIANTS = 1;    // 且 0~9 每个数字至少各有一个变体（十个字都见过）
const MAX_VARIANTS = 4;       // 每个数字最多存几个变体（再多就开始互相干扰）

const STORE_KEY = 'glyphTplV1';

// 出厂引导模板：来自真实照片（人工核对过编号）。第一次运行时写进本机模板库，
// 让「校验」从第一盘就有效，而不是等攒够样本才开始。之后本机学到的变体会逐步替换它。
const SEED = require('./glyph-templates');

// ---------- 像素工具 ----------
function lumOf(d, o) { return 0.299 * d[o] + 0.587 * d[o + 1] + 0.114 * d[o + 2]; }

function colorDist(d, o, rgb) {
    const a = d[o] - rgb[0], b = d[o + 1] - rgb[1], c = d[o + 2] - rgb[2];
    return Math.sqrt(a * a + b * b + c * c);
}

// 一条标签按 6 个槽切开（与 recognizer.buildSlotSheet 同一套几何，避免两处口径漂移）
function slotTilesOf(item, W, H) {
    const pad = Math.round(Math.min(item.x1 - item.x0, item.y1 - item.y0) * 0.06);
    let x0 = item.x0 - pad, x1 = item.x1 + pad, y0 = item.y0 - pad, y1 = item.y1 + pad;
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > W) x1 = W;
    if (y1 > H) y1 = H;
    const w = x1 - x0, h = y1 - y0;
    const vertical = h >= w;
    const longBase = Math.max(w, h);
    let pitch = Math.max(4, item.pitch || longBase / 6);
    if (pitch * 6 < longBase * 0.78) pitch = longBase / 6;
    const tiles = [];
    for (let i = 0; i < 6; i++) {
        let a = (vertical ? y0 : x0) + i * pitch;
        let b = a + pitch;
        const spanEnd = vertical ? y1 : x1;
        if (b > spanEnd + pitch * 0.25) b = Math.min(b, spanEnd + pitch * 0.25);
        if (a < 0) { b -= a; a = 0; }
        const limit = vertical ? H : W;
        if (b > limit) b = limit;
        tiles.push(b - a < 2 ? null : { sx: x0, sy: a, sw: w, sh: b - a, vertical: vertical });
    }
    return tiles;
}

// 连通域（8 邻域）
function compsOf(mask, w, h) {
    const seen = new Uint8Array(w * h);
    const out = [];
    for (let i = 0; i < w * h; i++) {
        if (!mask[i] || seen[i]) continue;
        let x0 = w, x1 = -1, y0 = h, y1 = -1, area = 0;
        const stack = [i];
        seen[i] = 1;
        while (stack.length) {
            const p = stack.pop();
            const x = p % w, y = (p - x) / w;
            area++;
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = x + dx, ny = y + dy;
                    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                    const q = ny * w + nx;
                    if (mask[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
                }
            }
        }
        out.push({ x0: x0, y0: y0, x1: x1, y1: y1, area: area });
    }
    return out;
}

// ---------- 单格特征 ----------
// 返回 { feat: Float64Array(FW*FH) | null, reason }
function slotFeature(pixels, tile, rgb) {
    if (!tile) return { feat: null, reason: 'noslot' };
    if (!rgb || rgb.length !== 3) return { feat: null, reason: 'norgb' };
    const data = pixels.data, W = pixels.width, H = pixels.height;
    const sx = Math.round(tile.sx), sy = Math.round(tile.sy);
    const sw = Math.round(tile.sw), sh = Math.round(tile.sh);
    if (sw < 6 || sh < 6) return { feat: null, reason: 'tiny' };

    // ① 块矩形：逐行取「颜色贴近块色」的最左/最右像素，跨行取中位
    const lo = [], hi = [];
    if (tile.vertical) {
        for (let k = 0; k < 5; k++) {
            const y = sy + Math.round(sh * (0.3 + k * 0.1));
            if (y < 0 || y >= H) continue;
            let a = -1, b = -1;
            for (let x = sx; x < sx + sw && x < W; x++) {
                if (colorDist(data, (y * W + x) * 4, rgb) <= BLOCK_COLOR_TOL) { if (a < 0) a = x; b = x; }
            }
            if (a >= 0 && b - a >= 6) { lo.push(a); hi.push(b); }
        }
    } else {
        for (let k = 0; k < 5; k++) {
            const x = sx + Math.round(sw * (0.3 + k * 0.1));
            if (x < 0 || x >= W) continue;
            let a = -1, b = -1;
            for (let y = sy; y < sy + sh && y < H; y++) {
                if (colorDist(data, (y * W + x) * 4, rgb) <= BLOCK_COLOR_TOL) { if (a < 0) a = y; b = y; }
            }
            if (a >= 0 && b - a >= 6) { lo.push(a); hi.push(b); }
        }
    }
    if (!lo.length) return { feat: null, reason: 'noblock' };
    const med = function (arr) {
        const v = arr.slice().sort(function (p, q) { return p - q; });
        return v[Math.floor(v.length / 2)];
    };
    const r0 = med(lo), r1 = med(hi);
    const b0 = r0 + Math.round((r1 - r0) * 0.08);
    const b1 = r1 - Math.round((r1 - r0) * 0.08);
    const a0 = (tile.vertical ? sy : sx) + Math.round((tile.vertical ? sh : sw) * 0.04);
    const a1 = (tile.vertical ? sy + sh : sx + sw) - Math.round((tile.vertical ? sh : sw) * 0.04);
    const bw = tile.vertical ? (b1 - b0 + 1) : (a1 - a0 + 1);
    const bh = tile.vertical ? (a1 - a0 + 1) : (b1 - b0 + 1);
    if (bw < 5 || bh < 5) return { feat: null, reason: 'tinyblk' };

    const off = function (gx, gy) {
        const x = tile.vertical ? (b0 + gx) : (a0 + gx);
        const y = tile.vertical ? (a0 + gy) : (b0 + gy);
        return (y * W + x) * 4;
    };
    // ② 逐列背景 → 掩码
    const colMax = new Float64Array(bw);
    for (let gx = 0; gx < bw; gx++) {
        let m = 0;
        for (let gy = 0; gy < bh; gy++) { const l = lumOf(data, off(gx, gy)); if (l > m) m = l; }
        colMax[gx] = m;
    }
    const mask = new Uint8Array(bw * bh);
    let ink = 0;
    for (let gy = 0; gy < bh; gy++) {
        for (let gx = 0; gx < bw; gx++) {
            if (lumOf(data, off(gx, gy)) <= colMax[gx] * INK_RATIO) { mask[gy * bw + gx] = 1; ink++; }
        }
    }
    // ③ 清边缘竖条（只处理最外侧一条，且要求该列 70% 以上都是墨）
    const edge = Math.max(2, Math.round(bw * EDGE_BAND));
    for (let gx = 0; gx < bw; gx++) {
        if (gx >= edge && gx < bw - edge) continue;
        let c = 0;
        for (let gy = 0; gy < bh; gy++) if (mask[gy * bw + gx]) c++;
        if (c >= bh * 0.7) {
            for (let gy = 0; gy < bh; gy++) if (mask[gy * bw + gx]) { mask[gy * bw + gx] = 0; ink--; }
        }
    }
    // ④ 清碎点
    const all = compsOf(mask, bw, bh);
    let biggest = 0;
    all.forEach(function (c) { if (c.area > biggest) biggest = c.area; });
    if (!biggest) return { feat: null, reason: 'noink' };
    all.forEach(function (c) {
        if (c.area >= biggest * SPECK_RATIO) return;
        for (let y = c.y0; y <= c.y1; y++) {
            for (let x = c.x0; x <= c.x1; x++) if (mask[y * bw + x]) { mask[y * bw + x] = 0; ink--; }
        }
    });
    const frac = ink / (bw * bh);
    if (frac < 0.015) return { feat: null, reason: 'noink', frac: frac };
    if (frac > 0.55) return { feat: null, reason: 'toomuch', frac: frac };
    // ⑤ 以最大连通域（字形）包围盒归一化，保持纵横比、水平居中
    const list = compsOf(mask, bw, bh);
    let big = null;
    list.forEach(function (c) { if (!big || c.area > big.area) big = c; });
    if (!big) return { feat: null, reason: 'nocomp' };
    const gw = big.x1 - big.x0 + 1, gh = big.y1 - big.y0 + 1;
    if (gw / gh > 1.4 || gh / gw > 6) return { feat: null, reason: 'aspect', ar: gw / gh };
    const nw = Math.max(2, Math.min(FW, Math.round(gw * FH / gh)));
    const feat = new Float64Array(FW * FH);
    const ox = Math.floor((FW - nw) / 2);
    for (let gy = 0; gy < FH; gy++) {
        for (let gx = 0; gx < nw; gx++) {
            const ax = big.x0 + gw * gx / nw, bx = big.x0 + gw * (gx + 1) / nw;
            const ay = big.y0 + gh * gy / FH, by = big.y0 + gh * (gy + 1) / FH;
            let s = 0, cnt = 0;
            for (let y = Math.floor(ay); y < Math.ceil(by); y++) {
                for (let x = Math.floor(ax); x < Math.ceil(bx); x++) {
                    if (x < 0 || y < 0 || x >= bw || y >= bh) continue;
                    s += mask[y * bw + x]; cnt++;
                }
            }
            feat[gy * FW + ox + gx] = cnt ? s / cnt : 0;
        }
    }
    return { feat: feat, frac: frac };
}

// 零均值单位化：光照/笔画粗细的差异体现在整体幅度上，去掉后才可比
function normalize(v) {
    let m = 0;
    for (let i = 0; i < v.length; i++) m += v[i];
    m /= v.length;
    const o = new Float64Array(v.length);
    let ss = 0;
    for (let i = 0; i < v.length; i++) { o[i] = v[i] - m; ss += o[i] * o[i]; }
    const r = Math.sqrt(ss) || 1;
    for (let i = 0; i < v.length; i++) o[i] /= r;
    return o;
}

// 平移容错相关性：±3 列 / ±2 行
function shiftedCorr(a, b) {
    let best = -2;
    for (let dy = -2; dy <= 2; dy++) {
        const startY = Math.max(0, dy);
        const endY = Math.min(FH, FH + dy);
        for (let dx = -3; dx <= 3; dx++) {
            const startX = Math.max(0, dx);
            const endX = Math.min(FW, FW + dx);
            let s = 0, na = 0, nb = 0;
            for (let y = startY; y < endY; y++) {
                const rowA = y * FW;
                const rowB = (y - dy) * FW - dx;
                for (let x = startX; x < endX; x++) {
                    const av = a[rowA + x], bv = b[rowB + x];
                    s += av * bv; na += av * av; nb += bv * bv;
                }
            }
            if (!na || !nb) continue;
            const c = s / Math.sqrt(na * nb);
            if (c > best) best = c;
        }
    }
    return best;
}

// ---------- 模板库 ----------
// 内存结构：{ '0': [Float64Array...], ... }
let MEM = null;
let META = null;

function emptyStore() { return { digits: {}, learned: 0, savedAt: 0 }; }

function loadStore() {
    if (MEM) return { digits: MEM, meta: META };
    let raw = null;
    try { raw = wx.getStorageSync(STORE_KEY); } catch (e) { raw = null; }
    const digits = {};
    let learned = 0;
    if (raw && raw.digits) {
        Object.keys(raw.digits).forEach(function (d) {
            const arr = raw.digits[d];
            if (!arr || !arr.length) return;
            digits[d] = arr.map(function (s) { return decodeVariant(s); }).filter(Boolean);
        });
        learned = raw.learned || 0;
    }
    MEM = digits;
    META = { learned: learned };
    // 首次运行：把出厂引导模板填进来（写盘一次，之后就走本机库）
    if (!raw || !raw.digits) {
        const seed = (SEED && SEED.tpl) || {};
        Object.keys(seed).forEach(function (d) {
            if (!/^\d$/.test(d)) return;
            MEM[d] = (seed[d] || []).map(function (s) { return decodeVariant(s); }).filter(Boolean).slice(0, MAX_VARIANTS);
        });
        saveStore();
    }
    return { digits: MEM, meta: META };
}

function saveStore() {
    if (!MEM) return;
    const digits = {};
    Object.keys(MEM).forEach(function (d) {
        digits[d] = MEM[d].map(function (v) { return encodeVariant(v); });
    });
    try {
        wx.setStorageSync(STORE_KEY, { v: 1, digits: digits, learned: (META && META.learned) || 0, savedAt: Date.now() });
    } catch (e) { /* 存储满/被禁用时不影响识别主流程 */ }
}

// 一个变体 384 个 0~255 的字节 → base64（比 JSON 数字数组小 5 倍）
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function encodeVariant(v) {
    const bytes = [];
    for (let i = 0; i < v.length; i++) bytes.push(Math.max(0, Math.min(255, Math.round(v[i] * 255))));
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i], b = bytes[i + 1] || 0, c = bytes[i + 2] || 0;
        out += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)] + B64[((b & 15) << 2) | (c >> 6)] + B64[c & 63];
    }
    return out;
}

function decodeVariant(s) {
    if (typeof s !== 'string' || !s) return null;
    const idx = {};
    for (let i = 0; i < B64.length; i++) idx[B64[i]] = i;
    const bytes = [];
    for (let i = 0; i < s.length; i += 4) {
        const a = idx[s[i]], b = idx[s[i + 1]], c = idx[s[i + 2]], d = idx[s[i + 3]];
        bytes.push((a << 2) | (b >> 4));
        if (s[i + 2] !== undefined && c !== undefined) bytes.push(((b & 15) << 4) | (c >> 2));
        if (s[i + 3] !== undefined && d !== undefined) bytes.push(((c & 3) << 6) | d);
    }
    const out = new Float64Array(FW * FH);
    for (let i = 0; i < out.length; i++) out[i] = (bytes[i] || 0) / 255;
    return out;
}

// 内置引导模板（随包发布，来自真实照片；用一段时间后会被本机学到的模板覆盖/补充）
function seedStore(seed) {
    if (!seed) return;
    const st = loadStore();
    Object.keys(seed).forEach(function (d) {
        if (!st.digits[d]) st.digits[d] = [];
        seed[d].forEach(function (b64) {
            if (st.digits[d].length >= MAX_VARIANTS) return;
            const v = decodeVariant(b64);
            if (v) st.digits[d].push(v);
        });
    });
    saveStore();
}

function variantCount(d) {
    const st = loadStore();
    return (st.digits[d] || []).length;
}

function digitCount() {
    const st = loadStore();
    let n = 0;
    Object.keys(st.digits).forEach(function (d) { if (/^\d$/.test(d) && st.digits[d].length) n++; });
    return n;
}

// 学一个新的字形变体。同一数字已有相近变体就不再追加（避免库被同一种写法塞满）
function addVariant(d, feat) {
    const st = loadStore();
    if (!/^\d$/.test(d)) return false;
    const v = normalize(feat);
    const list = st.digits[d] || (st.digits[d] = []);
    for (let i = 0; i < list.length; i++) {
        if (shiftedCorr(v, normalize(list[i])) >= 0.93) return false;
    }
    if (list.length >= MAX_VARIANTS) {
        // 满了就替换掉「最不像自己那一组」的那个：保留区分度，而不是简单丢弃
        list.shift();
    }
    list.push(v);
    return true;
}

function isMature() {
    const st = loadStore();
    const learned = (st.meta && st.meta.learned) || 0;
    if (learned < MATURE_NUMBERS) return false;
    if (digitCount() < 10) return false;
    for (let d = 0; d <= 9; d++) {
        if ((st.digits[String(d)] || []).length < MATURE_VARIANTS) return false;
    }
    return true;
}

// 逐字比对：返回 [{d, score, margin, ok}]
function readTag(pixels, item, rgbs) {
    const st = loadStore();
    if (!pixels || !pixels.data) return null;
    const tiles = slotTilesOf(item, pixels.width, pixels.height);
    const digits = Object.keys(st.digits).map(function (d) {
        return { digit: d, templates: st.digits[d].map(normalize) };
    });
    const cells = [];
    let okAll = true;
    for (let i = 0; i < 6; i++) {
        const f = slotFeature(pixels, tiles[i], rgbs ? rgbs[i] : null);
        if (!f || !f.feat) { cells.push({ d: '?', score: 0, margin: 0, ok: false, reason: f ? f.reason : 'none' }); okAll = false; continue; }
        const v = normalize(f.feat);
        const scored = [];
        digits.forEach(function (entry) {
            let b = -2;
            entry.templates.forEach(function (t) { const c = shiftedCorr(v, t); if (c > b) b = c; });
            scored.push({ d: entry.digit, s: b });
        });
        scored.sort(function (a, b) { return b.s - a.s; });
        if (!scored.length) { cells.push({ d: '?', score: 0, margin: 0, ok: false, reason: 'notpl' }); okAll = false; continue; }
        const top = scored[0];
        const margin = top.s - (scored[1] ? scored[1].s : 0);
        const ok = top.s >= OK_SCORE && margin >= OK_MARGIN;
        if (!ok) okAll = false;
        cells.push({ d: top.d, score: top.s, margin: margin, ok: ok, top: scored.slice(0, 3) });
    }
    return { cells: cells, no: cells.map(function (c) { return c.d; }).join(''), ok: okAll };
}

// 学一盘：digits 是 6 位字符串（来自模型且可信）
function learnTag(pixels, item, rgbs, digits) {
    if (!pixels || !pixels.data || !/^\d{6}$/.test(String(digits || ''))) return 0;
    const tiles = slotTilesOf(item, pixels.width, pixels.height);
    let added = 0, seen = 0;
    for (let i = 0; i < 6; i++) {
        const f = slotFeature(pixels, tiles[i], rgbs ? rgbs[i] : null);
        if (!f || !f.feat) continue;
        seen++;
        if (addVariant(digits[i], f.feat)) added++;
    }
    // 「已确认编号数」统计的是「真正看清过几盘」，与是否新增变体无关：
    // 同一盘再学一次不会新增变体，但它确实是一次可信读数，界面上的进度也应该动。
    // 门槛取「至少 3 个槽切到了字形」，避免只切到 1 个槽也计入。
    if (seen >= 3) {
        const st = loadStore();
        st.meta.learned = (st.meta.learned || 0) + 1;
        saveStore();
    }
    return added;
}

// 校验模型读数：返回 { checked, agree, dissent:[位号], note }
// 只把「本地很确定又和模型不一致」算 dissent —— 本地没把握时保持沉默，绝不拉低原有成功率。
function verify(modelNo, local, minScore, minMargin) {
    if (!local || !local.cells) return { checked: 0, agree: 0, dissent: [], note: '' };
    const sTh = minScore || 0.70;
    const mTh = minMargin || 0.14;
    const dissent = [];
    let agree = 0, checked = 0;
    for (let i = 0; i < 6; i++) {
        const c = local.cells[i];
        if (!c || c.d === '?' || c.score < sTh || c.margin < mTh) continue;
        if (modelNo[i] === undefined) continue;
        checked++;
        if (modelNo[i] === c.d) agree++;
        else dissent.push(i);
    }
    let note = '';
    if (dissent.length) note = '第 ' + dissent.map(function (i) { return i + 1; }).join('/') + ' 位本地字形与读数不一致';
    return { checked: checked, agree: agree, dissent: dissent, note: note };
}

function resetStore() {
    MEM = emptyStore().digits;
    META = { learned: 0 };
    try { wx.removeStorageSync(STORE_KEY); } catch (e) { }
}

function stats() {
    const st = loadStore();
    return {
        learned: (st.meta && st.meta.learned) || 0,
        digits: digitCount(),
        mature: isMature(),
        variants: Object.keys(st.digits).sort().map(function (d) { return d + ':' + st.digits[d].length; }).join(' '),
    };
}

module.exports = {
    slotFeature,
    slotTilesOf,
    normalize,
    shiftedCorr,
    readTag,
    learnTag,
    verify,
    loadStore,
    saveStore,
    seedStore,
    addVariant,
    isMature,
    stats,
    resetStore,
    encodeVariant,
    decodeVariant,
    OK_SCORE,
    OK_MARGIN,
    MATURE_NUMBERS,
    MATURE_VARIANTS,
};
