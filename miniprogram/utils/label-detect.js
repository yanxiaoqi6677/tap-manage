// 磁带标签定位：从整张照片里找出每一盘磁带的「6 色块标签条」，并解析每个色块的颜色。
//
// 为什么需要它：
//   实测整张照片直接送视觉模型时，每盘磁带的数字只有 10~22px 高，模型读不准，
//   常见表现是返回 7~9 位数字（两盘串在一起）或干脆返回空 -> 界面显示“未识别到编号”。
//   而色块面积比数字大得多，颜色稳定、与拍摄朝向无关，先本地定位 + 读色才可靠。
//
// 本模块是纯函数（只吃 RGBA 像素数组），可在 Node 里用真实照片做回归测试：
//   detectLabels(rgba, W, H)  -> 标签条列表（任意布局：单排、多排、上下两层）
//   sampleLabel(rgba, W, H, box, pitch) -> 每盘 6 个色块的颜色类别
//
// 坐标系：所有 x/y 都是传入像素数组的坐标，调用方用 scale 换回原图坐标。

// 色块像素判定：饱和度够高、不太暗、也不是纯白（排除条码白条）
// 阈值 0.18：再低会把磁带壳边缘/机箱高光一起吃进来，把两条相邻标签粘成一条
// （实测三盘特写照片里 55px 宽的标签会被粘成 99px）。浅绿、灰色块改用「外扩」补齐。
function isBlockPixel(r, g, b) {
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    if (mx < 60) return false;          // 太暗：磁带壳/阴影
    if (mx > 246 && mx - mn < 14) return false; // 纯白：条码白底
    const s = mx === 0 ? 0 : (mx - mn) / mx;
    return s > 0.18;
}

// 颜色粗分类：与 color-verify 的色族口径保持一致，避免两处结论打架
function colorClass(r, g, b) {
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const d = mx - mn;
    let h = 0;
    if (d !== 0) {
        if (mx === r) h = 60 * (((g - b) / d) % 6);
        else if (mx === g) h = 60 * ((b - r) / d + 2);
        else h = 60 * ((r - g) / d + 4);
    }
    if (h < 0) h += 360;
    const s = mx === 0 ? 0 : d / mx;
    const v = mx / 255;
    if (v < 0.24) return '黑';
    if (s < 0.16) return v > 0.84 ? '白' : (v < 0.5 ? '黑' : '灰');
    // 橙 vs 红：柜内灯光偏白时，橙块会被压成「偏亮的红」（实测 RGB≈215,138,134）。
    // 判据：色相仍贴近红端，但绿分量明显抬高（g>110）且蓝≈绿，饱和度被拉低。
    if (h < 25 && g > 110 && s < 0.5 && b < g * 1.15) return '橙';
    // 色相口径：黄≈60°、橙≈30°、红≈0°。以前把橙的边界放在 25°，
    // 结果柜内偏暗的橙色块（实测 h≈31°）全被判成黄块，颜色对账会据此乱改数字。
    if (h < 14 || h >= 344) return '红';
    if (h < 45) return '橙';
    if (h < 78) return '黄';
    if (h < 165) return '绿';
    if (h < 200) return '青';
    if (h < 260) return '蓝';
    if (h < 300) return '紫';
    return '粉';
}

// 4 邻域连通域（用 Int32Array 当栈，避免递归爆栈）
function components(mask, W, H, minArea) {
    const seen = new Uint8Array(W * H);
    const stack = new Int32Array(W * H);
    const out = [];
    for (let idx = 0; idx < W * H; idx++) {
        if (!mask[idx] || seen[idx]) continue;
        let sp = 0;
        stack[sp++] = idx;
        seen[idx] = 1;
        let x0 = W, x1 = -1, y0 = H, y1 = -1, area = 0;
        while (sp > 0) {
            const p = stack[--sp];
            const y = (p / W) | 0;
            const x = p - y * W;
            area++;
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
            if (x > 0) { const q = p - 1; if (mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
            if (x < W - 1) { const q = p + 1; if (mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
            if (y > 0) { const q = p - W; if (mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
            if (y < H - 1) { const q = p + W; if (mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
        }
        if (area >= minArea) out.push({ x0: x0, y0: y0, x1: x1 + 1, y1: y1 + 1, area: area });
    }
    return out;
}

function median(values) {
    if (!values.length) return 0;
    const arr = values.slice().sort(function (a, b) { return a - b; });
    const mid = arr.length >> 1;
    return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

// 把「同一条标签被打断成几截」的连通域合并回一条。
// 为什么必须做：实拍里标签条会倾斜、块与块之间有细暗缝、深色块（蓝/深橙）又会掉出掩码，
// 结果一条 6 块的标签被切成「上 3 块 + 下 2 块」两个连通域。之前没合并，
// 检测框只有半条长，「长度 / 6」直接算出一半的节距，整排网格全错（实测 5 盘全废）。
// 判据：长轴朝向相同、**横截面宽度相近**、横截面中心几乎对齐、横向重叠足够、纵向只隔一点点。
//
// 「宽度相近」是后补的硬约束，起因是一张单盘手持照：浅色花纹地砖也满足饱和度阈值，
// 形成一块 471×1536 的连通域，横跨在标签旁边。按旧判据（中心偏差 ≤ 宽的 0.55、重叠 ≥ 窄的 0.55）
// 它和真实标签（70×800）被合并成一条，于是短边变成 471、节距算成 255，整盘作废。
// 同一条标签被切断的两截宽度必然差不多，差一倍以上一定是两个不同的东西。
function mergeCollinear(bars) {
    const list = bars.map(function (c) {
        return { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, area: c.area };
    });
    let changed = true;
    while (changed && list.length > 1) {
        changed = false;
        for (let i = 0; i < list.length && !changed; i++) {
            for (let j = i + 1; j < list.length; j++) {
                const a = list[i], b = list[j];
                const aVert = (a.y1 - a.y0) >= (a.x1 - a.x0);
                const bVert = (b.y1 - b.y0) >= (b.x1 - b.x0);
                if (aVert !== bVert) continue;
                let merge = false;
                if (aVert) {
                    const aw = a.x1 - a.x0, bw = b.x1 - b.x0;
                    const acx = (a.x0 + a.x1) / 2, bcx = (b.x0 + b.x1) / 2;
                    const overlap = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
                    const gap = Math.max(0, Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1));
                    const wr = Math.min(aw, bw) / Math.max(aw, bw);
                    merge = wr >= 0.55 &&
                        Math.abs(acx - bcx) <= Math.max(aw, bw) * 0.55 &&
                        overlap >= Math.min(aw, bw) * 0.55 &&
                        gap <= Math.max(aw, bw) * 1.4;
                } else {
                    const ah = a.y1 - a.y0, bh = b.y1 - b.y0;
                    const acy = (a.y0 + a.y1) / 2, bcy = (b.y0 + b.y1) / 2;
                    const overlap = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
                    const gap = Math.max(0, Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1));
                    const hr = Math.min(ah, bh) / Math.max(ah, bh);
                    merge = hr >= 0.55 &&
                        Math.abs(acy - bcy) <= Math.max(ah, bh) * 0.55 &&
                        overlap >= Math.min(ah, bh) * 0.55 &&
                        gap <= Math.max(ah, bh) * 1.4;
                }
                if (!merge) continue;
                list[i] = {
                    x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
                    x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1),
                    area: a.area + b.area,
                };
                list.splice(j, 1);
                changed = true;
                break;
            }
        }
    }
    return list;
}

function medianOf(list) {
    if (!list || !list.length) return 0;
    const s = list.slice().sort(function (a, b) { return a - b; });
    return s[s.length >> 1];
}

function quantileOf(list, q) {
    if (!list || !list.length) return 0;
    const s = list.slice().sort(function (a, b) { return a - b; });
    const i = Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * q)));
    return s[i];
}

function dims(c) {
    const w = c.x1 - c.x0, h = c.y1 - c.y0;
    return { w: w, h: h, long: Math.max(w, h), short: Math.min(w, h), vertical: h >= w };
}

// 两盘并排紧贴时，掩码会把它们连成一块：短边约等于 2 倍、长边不变。
// 但透视近端的一盘也是「短边长」，长边同比变大，不能拆。所以先用长边比筛掉近端，
// 再在理论接缝处找一道暗沟（壳边/缝）—— 有沟才拆，避免把一盘宽标签拆成两盘。
function seamHits(rgba, W, H, c, k) {
    const d = dims(c);
    const s0 = d.vertical ? c.x0 : c.y0;
    const s1 = d.vertical ? c.x1 : c.y1;
    const thick = s1 - s0;
    const L = d.long;
    function brightness(s) {
        let sum = 0, cnt = 0;
        for (let i = 0; i < L; i++) {
            const x = d.vertical ? s : c.x0 + i;
            const y = d.vertical ? c.y0 + i : s;
            if (x < 0 || x >= W || y < 0 || y >= H) continue;
            const p = (y * W + x) * 4;
            sum += Math.max(rgba[p], rgba[p + 1], rgba[p + 2]);
            cnt++;
        }
        return cnt ? sum / cnt : 0;
    }
    let hits = 0;
    for (let j = 1; j < k; j++) {
        const s = Math.round(s0 + thick * j / k);
        const at = brightness(s);
        const l = brightness(Math.round(s - thick / k * 0.32));
        const r = brightness(Math.round(s + thick / k * 0.32));
        if (at > 0 && Math.min(l, r) > 0 && at < Math.min(l, r) * 0.74) hits++;
    }
    return hits;
}

function splitAlongShort(c, k) {
    const d = dims(c);
    const out = [];
    for (let i = 0; i < k; i++) {
        if (d.vertical) {
            const w = (c.x1 - c.x0) / k;
            out.push({
                x0: Math.round(c.x0 + w * i), x1: Math.round(c.x0 + w * (i + 1)),
                y0: c.y0, y1: c.y1, area: Math.round(c.area / k), split: true,
            });
        } else {
            const h = (c.y1 - c.y0) / k;
            out.push({
                x0: c.x0, x1: c.x1,
                y0: Math.round(c.y0 + h * i), y1: Math.round(c.y0 + h * (i + 1)),
                area: Math.round(c.area / k), split: true,
            });
        }
    }
    return out;
}

// 把候选条按「同一条横带」聚成排：竖条按 y 中心、横条按 x 中心。
// 容差用「本排已知最短长边」的 0.5 倍：整柜上下两排不会被并成一排，
// 但同一排里「完整的一盘」和「只露半截的一盘」必须留在同一排——
// 半截那盘自己算出的节距是错的，只有共享同排的节距才能把 6 个槽摆对。
function clusterRows(list, vertical) {
    const items = list.slice().sort(function (a, b) {
        const ca = vertical ? (a.y0 + a.y1) : (a.x0 + a.x1);
        const cb = vertical ? (b.y0 + b.y1) : (b.x0 + b.x1);
        return ca - cb;
    });
    const rows = [];
    items.forEach(function (c) {
        const d = dims(c);
        const cross = vertical ? (c.y0 + c.y1) / 2 : (c.x0 + c.x1) / 2;
        const row = rows[rows.length - 1];
        const tol = Math.min(row ? row.minLong : d.long, d.long) * 0.5;
        if (row && Math.abs(cross - row.cross) <= tol) {
            row.items.push(c);
            row.cross = (row.cross * (row.items.length - 1) + cross) / row.items.length;
            row.minLong = Math.min(row.minLong, d.long);
            row.maxLong = Math.max(row.maxLong, d.long);
        } else {
            rows.push({ cross: cross, minLong: d.long, maxLong: d.long, items: [c], vertical: vertical });
        }
    });
    return rows;
}

// 真标签一定由多个不同颜色的色块组成（6 块，至少 2~3 段颜色）。
// 整条只有一片同色的，不是磁带标签——实测 cabinet20 里 x504 那块 92px 纯黄，
// 是柜内的黄色标签纸/包装边，它会被当成一盘，让盘点数量多出一盘。
function colorRuns(rgba, W, H, c) {
    const prof = traceProfile(rgba, W, H, c);
    const segs = [];
    let cur = null;
    prof.forEach(function (p, i) {
        const cls = p ? p.cls : '-';
        if (!cur || cur.cls !== cls) {
            cur = { cls: cls, t0: i, t1: i + 1 };
            segs.push(cur);
        } else {
            cur.t1 = i + 1;
        }
    });
    return segs.filter(function (s) {
        return s.t1 - s.t0 >= 6 && s.cls !== '-' && s.cls !== '黑' && s.cls !== '白';
    }).length;
}

// 自适应筛选（取代原「全图短边众数 ±倍率」的一刀切）。
// 原做法在整柜照里会把「被挡住只露半截」的那盘当异常删掉：
//   实测 cabinet20 有一盘 short=29/long=96（同排其它 17/186），被删后整柜静默少数一盘。
// 盘点最怕少数一盘，所以这里只做两件事：
//   ① 丢掉长边和短边都明显小于全局中位的碎块（机箱反光、印刷杂色）；
//   ② 同排里短边≈k 倍且长边基本一致、接缝处确有暗沟 → 两盘粘连，拆开。
// 其余一律保留，露几块交给后面的跨度采样去判（界面上会提示「只露出 N 块」）。
function refineBars(bars, rgba, W, H) {
    if (!bars.length) return bars;
    const gl = medianOf(bars.map(function (c) { return dims(c).long; }));
    const gs = medianOf(bars.map(function (c) { return dims(c).short; }));

    const kept = bars.filter(function (c) {
        const d = dims(c);
        // ① 双小 → 碎块
        if (d.long < gl * 0.4 && d.short < gs * 0.4) return false;
        // ② 偏短又只有一片同色 → 不是标签（真标签必然多色块）
        if (d.long < gl * 0.7 && colorRuns(rgba, W, H, c) < 2) return false;
        return true;
    });

    const out = [];
    clusterRows(kept.filter(function (c) { return dims(c).vertical; }), true)
        .concat(clusterRows(kept.filter(function (c) { return !dims(c).vertical; }), false))
        .forEach(function (row) {
            const ml = medianOf(row.items.map(function (c) { return dims(c).long; })) || 1;
            const ms = medianOf(row.items.map(function (c) { return dims(c).short; })) || 1;
            // 同排「最窄的那批」作基准：取 25% 分位而不是中位数，
            // 这样一条真标签 + 一块背景时基准仍是真标签的宽度（中位数会被背景拉高一半）。
            const qs = quantileOf(row.items.map(function (c) { return dims(c).short; }), 0.25) || 1;
            row.items.forEach(function (c) {
                const d = dims(c);
                const lr = d.long / ml, sr = d.short / ms;
                if (sr >= 1.5 && lr >= 0.75 && lr <= 1.3) {
                    const k = Math.round(sr);
                    if (k >= 2 && k <= 4 && seamHits(rgba, W, H, c, k) >= 1) {
                        splitAlongShort(c, k).forEach(function (x) { out.push(x); });
                        return;
                    }
                }
                // 比同排最窄的那批宽一倍以上、长度却差不多：是旁边的背景/地板/桌面，
                // 不是标签。标签的短边（色块宽）在同一次拍摄里只会有 ±30% 的差异，
                // 两盘粘连是 2 倍且上面已被接缝判断拆掉了，能走到这里还 ≥2.2 倍的一定是别的东西。
                if (d.short >= qs * 2.2 && d.long >= ml * 0.75) return;
                if (lr < 0.5 && sr < 0.5) return;  // 行内残片
                out.push(c);
            });
        });
    return out;
}

// 检测框末端之外（沿长边再走 0.9 个槽）还有没有色块像素。
// 用来区分两种「框比 6 槽短」：
//   ① 深色块掉出掩码 → 末端紧接着还有色块，框只是没连上，仍要按 6 槽裁；
//   ② 标签真被挡住 → 末端之外就是壳/背景，只能裁到框长，否则会把下一盘的字切进来，
//      读出一个「6 位、但后两位是别人的」假编号。
function tailFilled(rgba, W, H, c, pitch) {
    const d = dims(c);
    if (!(pitch > 2)) return true;
    const band = Math.max(4, Math.round(pitch * 0.9));
    let hit = 0, all = 0;
    for (let t = 1; t <= band; t++) {
        if (d.vertical) {
            const y = c.y1 + t;
            if (y >= H) break;
            for (let x = c.x0; x < c.x1; x++) {
                const p = (y * W + x) * 4;
                all++;
                if (isBlockPixel(rgba[p], rgba[p + 1], rgba[p + 2])) hit++;
            }
        } else {
            const x = c.x1 + t;
            if (x >= W) break;
            for (let y = c.y0; y < c.y1; y++) {
                const p = (y * W + x) * 4;
                all++;
                if (isBlockPixel(rgba[p], rgba[p + 1], rgba[p + 2])) hit++;
            }
        }
    }
    if (!all) return false;
    return hit / all >= 0.12;
}

// ─── 结构签名评分：把「真标签」和「背景」分开 ─────────────────────────
//
// 为什么必须换判据：
//   此前所有判据都是绝对尺寸（长宽比 ≥3、短边 ≥5、面积、填充率…）。背景在这些维度上
//   可以和标签完全重叠——实测单盘照里浅色花纹地砖形成 471×1536 的连通域，长宽比 3.3、
//   填充率 0.8，比真标签（63×797）还「像一条」；结果真标签被「同排最宽者剔除」连带删掉，
//   整图 0 条。尺寸类判据在这种场景下无论怎么调都只能二选一。
//
// 换成的判据（与尺寸、与具体颜色都无关，只看结构）：
//   period  颜色切换点是否正好落在「6 等分格线」上 —— 最强证据，背景的色变随机分布
//   glyph   每槽中央有没有暗像素峰 —— 色块上印着黑字，背景没有这种规律暗峰
//   rect    短轴方向宽度是否稳定 —— 矩形贴纸 vs 不规则花纹/反光
//   flat    槽内是否平涂 —— 印刷纯色 vs 纹理/渐变
// 总分只用于排序和取舍，绝不直接删条：盘点最怕少数一盘，宁可留一条低分的给下游判。

function clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }

// 一维同色段「开运算」：把过短的色变段并回邻居，消除颜色分类在块缝处的抖动
// （不处理的话，每处块缝会抖出 2~4 个 1~2px 的假切换点，切换点数直接翻倍）
function openRuns(cls) {
    const minRun = Math.max(3, Math.round(cls.length / 40));
    const arr = cls.slice();
    for (let pass = 0; pass < 3; pass++) {
        const runs = [];
        for (let i = 0; i < arr.length; i++) {
            const last = runs[runs.length - 1];
            if (last && last.cls === arr[i]) last.t1 = i + 1;
            else runs.push({ cls: arr[i], t0: i, t1: i + 1 });
        }
        let changed = false;
        for (let i = 0; i < runs.length; i++) {
            const r = runs[i];
            if (runs.length === 1 || r.t1 - r.t0 >= minRun) continue;
            const prev = runs[i - 1], next = runs[i + 1];
            let fill = null;
            if (prev && next) fill = (prev.t1 - prev.t0) >= (next.t1 - next.t0) ? prev : next;
            else fill = prev || next;
            if (!fill) continue;
            for (let t = r.t0; t < r.t1; t++) arr[t] = fill.cls;
            changed = true;
        }
        if (!changed) break;
    }
    return arr;
}

// 中值/众数平滑：窗口内取出现最多的类别，去掉边界抖动
function smoothClass(cls, win) {
    const n = cls.length;
    if (n < 8 || win < 3) return cls.slice();
    const half = Math.floor(win / 2);
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
        const cnt = {};
        let best = cls[i], bestN = 0;
        const a = Math.max(0, i - half), b = Math.min(n, i + half + 1);
        for (let j = a; j < b; j++) {
            const c = cls[j];
            cnt[c] = (cnt[c] || 0) + 1;
            if (cnt[c] > bestN) { bestN = cnt[c]; best = c; }
        }
        out[i] = best;
    }
    return out;
}

// 给一条候选打结构分。
// 返回 { total, period, glyph, rect, flat, pitch, blocks, switches }
//   pitch/blocks 是「从色变点反推出来」的槽宽与可见块数，不是「跨度/6」——
//   露了 4 块的盘按跨度/6 会算出偏小 1.5 倍的槽宽，格线必然错位，period 直接归零。
function scoreLabel(rgba, W, H, box) {
    const zero = { total: 0, period: 0, glyph: 0, rect: 0, flat: 0, pitch: 0, blocks: 0, switches: 0 };
    const vertical = (box.y1 - box.y0) >= (box.x1 - box.x0);
    const length = vertical ? (box.y1 - box.y0) : (box.x1 - box.x0);
    const thick = vertical ? (box.x1 - box.x0) : (box.y1 - box.y0);
    if (length < 24 || thick < 4) return zero;

    // 一次扫描拿到四组序列：色块类别、暗像素占比（字形）、色块像素占比（矩形度）、色块亮度（平涂度）
    const cls = new Array(length);
    const dark = new Float32Array(length);
    const cover = new Float32Array(length);
    const lum = new Float32Array(length);
    const lumN = new Int32Array(length);
    for (let t = 0; t < length; t++) {
        let rs = 0, gs = 0, bs = 0, cnt = 0, dk = 0, cov = 0, covLum = 0;
        let best = null, bestSat = -1;
        for (let s = 0; s < thick; s++) {
            const x = vertical ? box.x0 + s : box.x0 + t;
            const y = vertical ? box.y0 + t : box.y0 + s;
            if (x < 0 || x >= W || y < 0 || y >= H) continue;
            const q = (y * W + x) * 4;
            const r = rgba[q], g = rgba[q + 1], b = rgba[q + 2];
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
            if (mx < 70) { dk++; continue; }               // 字形笔画/黑边/壳
            if (mx > 246 && mx - mn < 14) continue;         // 纯白条码
            const sat = mx === 0 ? 0 : (mx - mn) / mx;
            if (sat > bestSat) { bestSat = sat; best = [r, g, b]; }
            // 覆盖度/亮度用宽松口径（sat>0.18，与 isBlockPixel 一致）：
            // 分类必须用严口径（sat≥0.35）才纯，但浅色块（实测粉块 sat≈0.25）
            // 会被严口径全排除，cover 序列只剩噪声 → rect/flat 全判 0。
            if (sat > 0.18) { cov++; covLum += (r + g + b) / 3; }
            if (sat >= 0.35 && mx >= 80) { rs += r; gs += g; bs += b; cnt++; }
        }
        dark[t] = dk / thick;
        cover[t] = cov / thick;
        lum[t] = cov ? covLum / cov : 0;
        lumN[t] = cov;
        // cnt 不足时退回「最饱和像素」：只用 cnt>=3 会让倾斜/被遮的段落变成 '-'，
        // 跨度被切碎成几段，subLen 只剩实际的一小半（实测 799 长的条算出 264）。
        if (cnt >= 3) cls[t] = colorClass(rs / cnt, gs / cnt, bs / cnt);
        else if (best && bestSat >= 0.22) cls[t] = colorClass(best[0], best[1], best[2]);
        else cls[t] = '-';
    }

    // 有色跨度：与 spanOf 同口径（剥掉首尾的灰/白/黑），评分必须在「这些色块」范围内做
    const fakeProf = new Array(length);
    for (let i = 0; i < length; i++) fakeProf[i] = { cls: cls[i] };
    const sp = spanOf(fakeProf);
    const t0 = sp ? sp.t0 : 0;
    const t1 = sp ? sp.t1 : length;
    const subLen = t1 - t0;
    if (subLen < 24) return zero;

    // ── 色变点序列
    const arr = openRuns(smoothClass(cls.slice(t0, t1), Math.max(3, Math.round(subLen / 50))));
    const sw = [];
    for (let i = 1; i < arr.length; i++) if (arr[i] !== arr[i - 1]) sw.push(i);

    // ── pitch 自洽搜索：候选槽宽来自「色变点相邻间距」本身，而不是跨度/6。
    // 相邻两块同色（绿2 绿2）会让某段间距 = 2×pitch，所以 gap 的 1/2、1/3 也要作为候选。
    const cands = [];
    const addCand = function (v) {
        if (!(v >= 8) || v > subLen / 3.2) return;
        for (let i = 0; i < cands.length; i++) if (Math.abs(cands[i] - v) / v < 0.08) return;
        cands.push(v);
    };
    for (let i = 1; i < sw.length; i++) {
        const g = sw[i] - sw[i - 1];
        addCand(g); addCand(g / 2); addCand(g / 3);
    }
    for (let k = 4; k <= 7; k++) addCand(subLen / k);
    if (!cands.length) addCand(subLen / 6);

    let best = { pitch: subLen / 6, blocks: 6, align: 0, purity: 0, score: -1 };
    cands.forEach(function (pc) {
        let hit = 0;
        sw.forEach(function (p) {
            const q = p / pc, k = Math.round(q);
            if (k >= 1 && Math.abs(q - k) <= 0.32) hit++;
        });
        const align = sw.length ? hit / sw.length : 0;
        const blocks = Math.round(subLen / pc);
        if (blocks < 3 || blocks > 9) return;
        // 可见块数：完整 6 块是最强的结构符合，必须和 4~5 块明显拉开——
        // 差 0.1 时，某个「差一点对齐」的 5 块假设会赢过「完全对齐」的 6 块假设
        // （实测单盘照选了 151×5 而不是 133×6，槽宽偏 13%）。
        // 被挡成 4~5 块仍成立，只是分低，不删条。
        let bs;
        if (blocks === 6) bs = 1;
        else if (blocks === 5) bs = 0.66;
        else if (blocks === 4) bs = 0.52;
        else if (blocks === 7) bs = 0.62;
        else if (blocks === 8) bs = 0.42;
        else bs = 0.34;
        // 每槽纯度：真标签每槽是一种颜色，背景在槽内还是花的
        let pur = 0, purN = 0;
        for (let k = 0; k < blocks; k++) {
            const a = Math.round(k * pc), b = Math.round((k + 1) * pc);
            const cnt = {};
            let valid = 0, mx = 0;
            for (let i = a; i < b && i < arr.length; i++) {
                if (arr[i] === '-') continue;
                cnt[arr[i]] = (cnt[arr[i]] || 0) + 1;
                valid++;
                if (cnt[arr[i]] > mx) mx = cnt[arr[i]];
            }
            if (valid < 3) continue;
            pur += mx / valid;
            purN++;
        }
        const purity = purN ? pur / purN : 0;
        const sc = align * bs * (0.5 + 0.5 * purity);
        if (sc > best.score) best = { pitch: pc, blocks: blocks, align: align, purity: purity, score: sc, bs: bs };
    });

    const pitch = best.pitch;
    const blocks = best.blocks;
    // 切换点太少说明「这一条里几乎没有色块边界」，不是标签
    const swScore = Math.min(1, sw.length / 3);
    const period = clamp01(best.score * swScore);

    // ── glyph：每个槽的中心区是否各有暗峰（黑字）。
    // 这是全部分项里唯一真正区分「地砖格子」和「印字色块」的一条：
    // 地砖是规则方格，period 能到 0.9（比真标签还高），但它没有规律暗峰。
    // 关键是「暗峰要显著高于全条暗像素的中位数」——否则柜内弱光下整条都偏暗，
    // 每槽都会判成「有字」（实测暗处拍摄 glyph 恒等于 1，判据失效）。
    const darks = [];
    for (let i = t0; i < t1; i++) darks.push(dark[i]);
    darks.sort(function (a, b) { return a - b; });
    const darkMed = darks.length ? darks[darks.length >> 1] : 0;
    const darkBase = darkMed * 1.7 + 0.028;
    let dmax = 0;
    for (let i = t0; i < t1; i++) if (dark[i] > dmax) dmax = dark[i];
    let withGlyph = 0;
    for (let k = 0; k < blocks; k++) {
        const mid = t0 + (k + 0.5) * pitch;
        const a = Math.max(t0, Math.round(mid - pitch * 0.36));
        const b = Math.min(t1, Math.round(mid + pitch * 0.36));
        let local = 0;
        for (let i = a; i < b; i++) if (dark[i] > local) local = dark[i];
        if (local >= darkBase && local >= dmax * 0.30) withGlyph++;
    }
    const glyph = withGlyph / blocks;

    // ── variety：跨度内出现过几种不同色类。真标签至少 3 种（黄/红/绿…），
    // 地砖、桌面、柜体通常是 1~2 种。比 period 更抗「规则方格」。
    const kinds = {};
    let kindN = 0;
    for (let i = 0; i < arr.length; i++) {
        if (arr[i] === '-') continue;
        if (!kinds[arr[i]]) { kinds[arr[i]] = 1; kindN++; }
    }
    const variety = clamp01((kindN - 1) / 2);

    // ── rect：高覆盖行占比（矩形贴纸沿长轴的「实心度」）。
    // 不用变异系数：标签斜着拍时，框是轴对齐矩形，封面必然从 1 线性掉到 0，
    // CV 会把倾斜的真标签判成 0（实测 0.26，比背景还低）。
    let hiN = 0, cMean = 0, n = 0;
    for (let i = t0; i < t1; i++) {
        if (cover[i] >= 0.45) hiN++;
        cMean += cover[i];
        n++;
    }
    cMean = n ? cMean / n : 0;
    const rect = clamp01(hiN / Math.max(1, n) / 0.78) * clamp01(cMean / 0.40);

    // ── flat：槽内亮度标准差（印刷纯色 vs 纹理/渐变）。
    // 采样窗只取槽中心 ±0.15 槽（避开数字两侧的抗锯齿过渡），否则真标签永远判 0。
    let fs = 0, fn = 0;
    for (let k = 0; k < blocks; k++) {
        const mid = t0 + (k + 0.5) * pitch;
        const a = Math.round(mid - pitch * 0.15), b = Math.round(mid + pitch * 0.15);
        let s1 = 0, s2 = 0, c2 = 0;
        for (let i = a; i < b; i++) {
            if (i < 0 || i >= length) continue;
            if (dark[i] > 0.02 || !lumN[i]) continue;    // 字形本身不算纹理
            s1 += lum[i]; s2 += lum[i] * lum[i]; c2++;
        }
        if (c2 < 2) continue;
        const m = s1 / c2;
        fs += Math.sqrt(Math.max(0, s2 / c2 - m * m));
        fn++;
    }
    const flatSd = fn ? fs / fn : 99;
    const flat = clamp01(1 - (flatSd - 10) / 34);

    // 权重按「实测区分度」分配：地砖背景 period 0.79~0.91 / glyph 0~0.25，
    // 真标签 period 0.66 / glyph 1.00 —— 所以 glyph 必须是主证据，period 只能当辅证。
    const total = 0.26 * period + 0.36 * glyph + 0.20 * variety + 0.12 * rect + 0.06 * flat;
    const r3 = function (v) { return Math.round(v * 1000) / 1000; };
    return {
        total: r3(total),
        period: r3(period),
        glyph: r3(glyph),
        rect: r3(rect),
        flat: r3(flat),
        variety: r3(variety),
        pitch: Math.round(pitch * 10) / 10,
        blocks: blocks,
        kinds: kindN,
        switches: sw.length,
    };
}

// 主入口：返回按阅读顺序（先上后下、行内从左到右）排好的标签条
function detectLabels(rgba, W, H, options) {
    const opts = options || {};
    const n = W * H;
    const mask = new Uint8Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
        if (isBlockPixel(rgba[p], rgba[p + 1], rgba[p + 2])) mask[i] = 1;
    }
    const minArea = opts.minArea || Math.max(24, Math.round(W * H * 0.00004));
    const raw = components(mask, W, H, minArea);

    // 先按宽松条件收集「可能是标签条的一段」，合并同一条被打断的几截，
    // 再按严格条件筛。顺序不能反：标签下半截常常只有 2 块，本身长宽比不够，
    // 太早筛掉就永远合不回来（实测 5 盘特写只认出 3 块、节距算错一半）。
    const pieces = raw.filter(function (c) {
        const w = c.x1 - c.x0;
        const h = c.y1 - c.y0;
        const long = Math.max(w, h);
        const short = Math.min(w, h);
        if (short < 5 || long < 26) return false;
        // 大块背景（桌面/柜体）会把所有标签串成一片，必须先挡掉：
        // 它们横截面很大、且填充率明显低于色块条
        if (short > Math.min(W, H) * 0.55) return false;
        return c.area / (w * h) >= 0.5;
    });
    const joined = mergeCollinear(pieces);

    // 标签条 = 明显细长的连通域（竖条或横条）。数字/杂质/磁带壳都不满足长宽比。
    let bars = joined.filter(function (c) {
        const w = c.x1 - c.x0;
        const h = c.y1 - c.y0;
        const long = Math.max(w, h);
        const short = Math.min(w, h);
        if (short < 5 || long < 40) return false;
        const ratio = long / short;
        const fill = c.area / (w * h);
        // 合并后填充率会因中间的空隙略降，阈值相应放宽
        return ratio >= 3.0 && fill >= 0.33;
    });

    // 自适应：按排分组后做「行内相对」判定，不再用全图众数删条（见 refineBars 注释）
    const refined = refineBars(bars, rgba, W, H);

    // 分排 + 排内排序。竖条（标签竖贴、一排横着摆）按 y 中心聚，横条按 x 中心聚。
    const vRows = clusterRows(refined.filter(function (c) { return dims(c).vertical; }), true);
    const hRows = clusterRows(refined.filter(function (c) { return !dims(c).vertical; }), false);
    const rows = vRows.concat(hRows);

    // 每排单独估节距：整柜照里远端一排比近端小一半（实测同一张图 long 122 vs 199），
    // 拿全图中位数去裁远端那一排，6 个槽会整体串位。节距必须「同排共享、跨排独立」。
    const labels = [];
    rows.forEach(function (row, ri) {
        row.items.sort(function (a, b) {
            const ca = row.vertical ? (a.x0 + a.x1) : (a.y0 + a.y1);
            const cb = row.vertical ? (b.x0 + b.x1) : (b.y0 + b.y1);
            return ca - cb;
        });
        const vals = [];
        row.items.forEach(function (c) {
            if (dims(c).long < 40) return;
            const p = labelPitch(traceProfile(rgba, W, H, c));
            if (p > 5) vals.push(p);
        });
        // 共享节距取「上四分位」而不是中位数：同排里被挡住下半截的那几条，
        // 跨度只有 4 块，跨度/6 会算出偏小的节距（实测 20 vs 真值 31.7），
        // 中位数会被这批短条拉低、把完整那几条整位切串。取偏大的四分位等于
        // 「以同排最完整的那几条为准」，再用中位数 1.6 倍封顶防粘连条把节距拉爆。
        let rowPitch = quantileOf(vals, 0.75);
        const med = medianOf(vals);
        if (med > 0) rowPitch = Math.min(rowPitch, med * 1.6);
        row.items.forEach(function (c) {
            const d = dims(c);
            labels.push({
                x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, area: c.area,
                cx: (c.x0 + c.x1) / 2,
                cy: (c.y0 + c.y1) / 2,
                vertical: d.vertical,
                row: ri,
                pitch: rowPitch,
                // 结构签名分：告诉你「这条到底像不像标签」，供闸门挑唯一目标、
                // 供批量识别剔背景。不在这里删条，避免把只露半截的真盘一起删掉。
                score: scoreLabel(rgba, W, H, c),
                // 末端之外还有色块 = 框没连上（不是被遮挡），裁切时才允许按 6 槽取满
                tail: tailFilled(rgba, W, H, c, rowPitch),
                split: !!c.split,
            });
        });
    });
    return { labels: labels, rows: rows.length, width: W, height: H };
}

// 单个色块的平均色：取内缩区域，只统计色块像素，避免黑边拉低均值
function blockColor(rgba, W, H, x0, y0, x1, y1) {
    let rs = 0, gs = 0, bs = 0, cnt = 0;
    const xa = Math.max(0, x0), xb = Math.min(W, x1);
    const ya = Math.max(0, y0), yb = Math.min(H, y1);
    for (let y = ya; y < yb; y++) {
        for (let x = xa; x < xb; x++) {
            const p = (y * W + x) * 4;
            rs += rgba[p]; gs += rgba[p + 1]; bs += rgba[p + 2]; cnt++;
        }
    }
    if (!cnt) return null;
    return [Math.round(rs / cnt), Math.round(gs / cnt), Math.round(bs / cnt)];
}

// 沿标签长边逐层取平均色，得到 { rgb, cls } 序列。
// 取中间 64% 宽度，避开色块两侧的黑边与高光。
function profileOf(rgba, W, H, label) {
    const vertical = label.vertical !== false && (label.y1 - label.y0) >= (label.x1 - label.x0);
    const x0 = label.x0, x1 = label.x1, y0 = label.y0, y1 = label.y1;
    const length = vertical ? (y1 - y0) : (x1 - x0);
    const thickness = vertical ? (x1 - x0) : (y1 - y0);
    const pad = Math.max(0, Math.round(thickness * 0.18));
    const out = [];
    for (let t = 0; t < length; t++) {
        let rs = 0, gs = 0, bs = 0, cnt = 0;
        for (let s = pad; s < thickness - pad; s++) {
            const x = vertical ? x0 + s : x0 + t;
            const y = vertical ? y0 + t : y0 + s;
            if (x < 0 || x >= W || y < 0 || y >= H) continue;
            const p = (y * W + x) * 4;
            rs += rgba[p]; gs += rgba[p + 1]; bs += rgba[p + 2]; cnt++;
        }
        if (!cnt) { out.push(null); continue; }
        const rgb = [rs / cnt, gs / cnt, bs / cnt];
        out.push({ rgb: rgb, cls: colorClass(rgb[0], rgb[1], rgb[2]) });
    }
    return out;
}

// 平滑：色块内部常有渐变/JPEG 噪点，红与粉在 346° 边界来回跳，
// 直接按像素分类会把一块红拆成「红粉红粉」，所以先对颜色做滑动平均，再对类别做多数投票。
function smoothProfile(prof, win) {
    const w = Math.max(1, win | 0);
    const half = w >> 1;
    const rgbSm = [];
    for (let i = 0; i < prof.length; i++) {
        if (!prof[i]) { rgbSm.push(null); continue; }
        let rs = 0, gs = 0, bs = 0, n = 0;
        for (let k = i - half; k <= i + half; k++) {
            if (k < 0 || k >= prof.length || !prof[k]) continue;
            rs += prof[k].rgb[0]; gs += prof[k].rgb[1]; bs += prof[k].rgb[2]; n++;
        }
        const rgb = [rs / n, gs / n, bs / n];
        rgbSm.push({ rgb: rgb, cls: colorClass(rgb[0], rgb[1], rgb[2]) });
    }
    // 类别多数投票（同色块内部不要抖动）
    const cls = rgbSm.map(function (x) { return x ? x.cls : '-'; });
    const voted = cls.slice();
    for (let i = 0; i < cls.length; i++) {
        const tally = {};
        for (let k = i - half; k <= i + half; k++) {
            if (k < 0 || k >= cls.length) continue;
            const c = cls[k];
            if (c === '-' || c === '黑' || c === '白') continue;
            tally[c] = (tally[c] || 0) + 1;
        }
        let best = cls[i], bestN = 0;
        for (const c in tally) {
            if (tally[c] > bestN) { bestN = tally[c]; best = c; }
        }
        // 只有本地明显多数才覆盖，避免把真实的一格短色块吃掉
        if (bestN >= Math.max(2, Math.ceil((half * 2 + 1) * 0.6))) voted[i] = best;
    }
    return { rgb: rgbSm, cls: voted };
}

// 游程压缩：把连续同类的层合成一段
function runsOf(cls, minRun) {
    const runs = [];
    let cur = cls[0], start = 0;
    for (let i = 1; i < cls.length; i++) {
        if (cls[i] !== cur) {
            runs.push({ c: cur, s: start, e: i });
            cur = cls[i];
            start = i;
        }
    }
    runs.push({ c: cur, s: start, e: cls.length });
    const min = minRun || 1;
    return runs.filter(function (r) { return r.e - r.s >= min || r.c === '黑' || r.c === '白' || r.c === '-'; });
}

// 判断一段颜色是否算「色块」而不是磁带壳/条码/背景
function blockish(cls, v) {
    if (cls === '黑' || cls === '-' || cls === '白') return false;
    if (v < 0.33) return false;
    return true;
}

// 外扩专用判定：灰色块（数字 4）饱和度只有 0.08，靠上面的 blockish 会被判成“不是色块”，
// 导致含 4 的标签条只检出前 4 块。这里改用「亮度不低 + 不是近纯白」。
function blockishLoose(cls, v, s) {
    if (cls === '黑' || cls === '-') return false;
    if (v < 0.42 || s < 0.05) return false;
    if (cls === '白' && v > 0.93 && s < 0.04) return false;
    return true;
}

// 沿长边把检测框扩到真正的第 1 / 第 6 个色块。
// 原因：浅绿/浅黄色块饱和度低，二值掩码会漏掉，连通域只拿到上半截；
// 这里用「色块应该有多长（pitch）」往两端探，遇到磁带壳/条码就停。
function extendLabel(rgba, W, H, label, pitch) {
    const vertical = (label.y1 - label.y0) >= (label.x1 - label.x0);
    const out = { x0: label.x0, y0: label.y0, x1: label.x1, y1: label.y1, vertical: vertical };
    if (!pitch || pitch < 4) return out;
    const step = Math.max(2, Math.round(pitch * 0.5));
    const maxExtend = Math.round(pitch * 2);
    function meanAt(a, b) {
        // 沿长边 [a,b) 段取平均色
        let rs = 0, gs = 0, bs = 0, n = 0;
        const thick = vertical ? (out.x1 - out.x0) : (out.y1 - out.y0);
        const pad = Math.max(0, Math.round(thick * 0.18));
        for (let t = a; t < b; t++) {
            for (let s = pad; s < thick - pad; s++) {
                const x = vertical ? out.x0 + s : out.x0 + t;
                const y = vertical ? out.y0 + t : out.y0 + s;
                if (x < 0 || x >= W || y < 0 || y >= H) continue;
                const p = (y * W + x) * 4;
                rs += rgba[p]; gs += rgba[p + 1]; bs += rgba[p + 2]; n++;
            }
        }
        if (!n) return null;
        const rgb = [rs / n, gs / n, bs / n];
        const mx = Math.max(rgb[0], rgb[1], rgb[2]);
        const mn = Math.min(rgb[0], rgb[1], rgb[2]);
        return {
            cls: colorClass(rgb[0], rgb[1], rgb[2]),
            v: mx / 255,
            s: mx === 0 ? 0 : (mx - mn) / mx,
        };
    }
    const maxLen = Math.round(pitch * 6.35);
    function curLen() {
        return vertical ? (out.y1 - out.y0) : (out.x1 - out.x0);
    }
    // 向起点方向扩
    let extended = 0;
    while (extended < maxExtend && curLen() + step <= maxLen) {
        const a = (vertical ? out.y0 : out.x0) - step;
        const b = (vertical ? out.y0 : out.x0);
        if (a < 0) break;
        const m = meanAt(a, b);
        if (!m || !blockishLoose(m.cls, m.v, m.s)) break;
        if (vertical) out.y0 = a; else out.x0 = a;
        extended += step;
    }
    // 向终点方向扩
    extended = 0;
    while (extended < maxExtend && curLen() + step <= maxLen) {
        const a = (vertical ? out.y1 : out.x1);
        const b = a + step;
        if (b > (vertical ? H : W)) break;
        const m = meanAt(a, b);
        if (!m || !blockishLoose(m.cls, m.v, m.s)) break;
        if (vertical) out.y1 = b; else out.x1 = b;
        extended += step;
    }
    return out;
}

// 解析一条标签的 6 个色块。
// 用「一个色块占多少像素（pitch）」把游程落到第 0~5 槽位：
// 相邻同色块（如 00、33）合成一段时按长度倍数还原；被遮挡少一块则按位置留空。
function sampleLabel(rgba, W, H, label, pitch) {
    const vertical = label.vertical !== false && (label.y1 - label.y0) >= (label.x1 - label.x0);
    const box = { x0: label.x0, y0: label.y0, x1: label.x1, y1: label.y1, vertical: vertical };
    const length = vertical ? (box.y1 - box.y0) : (box.x1 - box.x0);
    const prof = profileOf(rgba, W, H, box);
    const P = pitch || Math.max(6, length / 6);
    const sm = smoothProfile(prof, Math.max(3, Math.round(P * 0.18)));
    const runs = runsOf(sm.cls, Math.max(2, Math.round(P * 0.3)));

    const slots = new Array(6).fill(null);
    for (let i = 0; i < runs.length; i++) {
        const run = runs[i];
        const runLen = run.e - run.s;
        if (!blockish(run.c, 1)) continue;
        // 长度换算成「几个色块」：0.6~1.4 算 1 块，1.5~2.5 算 2 块…
        const count = Math.max(1, Math.round(runLen / P));
        const firstSlot = Math.round(run.s / P);
        for (let k = 0; k < count; k++) {
            const slot = firstSlot + k;
            if (slot < 0 || slot > 5) continue;
            if (slots[slot]) continue;
            // 取该块中心区域的平均色（用原始像素，避免平滑带偏色值）
            const center = run.s + (runLen * (k + 0.5)) / count;
            const half = Math.min(P * 0.3, (runLen / count) * 0.35);
            const t0 = Math.max(0, Math.round(center - half));
            const t1 = Math.min(length, Math.round(center + half));
            let rgb = null;
            if (vertical) rgb = blockColor(rgba, W, H, box.x0, box.y0 + t0, box.x1, box.y0 + t1);
            else rgb = blockColor(rgba, W, H, box.x0 + t0, box.y0, box.x0 + t1, box.y1);
            slots[slot] = rgb ? { key: colorClass(rgb[0], rgb[1], rgb[2]), rgb: rgb } : null;
        }
    }
    const filled = slots.filter(function (s) { return !!s; }).length;
    return { slots: slots, filled: filled, length: length, pitch: P };
}

// 逐槽采样：先看能不能按「有色跨度等分 6 份」对齐，不行再按 pitch 滑动网格。
//
// 为什么优先按跨度等分：这条标签的 6 个块是等宽紧挨着的，
// 「第一个有色像素 → 最后一个有色像素」的跨度就是 6 个块的总长，除 6 即槽宽，
// 不需要任何原点搜索，也就不会整体错一格（错一格的颜色序列全错）。
// 只有跨度明显不等于 6×pitch（标签被遮挡、只露出 4 块）时，才退回按 pitch 滑网格。
//
// 取色：逐行取横截面里最饱和的那个像素，而不是整条横截面取平均——
// 平均会把旁边的白色条码、黑色字形一起算进去，深橙块因此被判成黄块。
function sampleByPitch(rgba, W, H, label, pitch) {
    const vertical = (label.y1 - label.y0) >= (label.x1 - label.x0);
    const a0 = vertical ? label.y0 : label.x0;
    const a1 = vertical ? label.y1 : label.x1;
    const P0 = pitch > 4 ? pitch : Math.max(6, (a1 - a0) / 6);
    const ext = Math.round(P0 * 1.8);
    const box = {
        x0: vertical ? label.x0 : Math.max(0, a0 - ext),
        x1: vertical ? label.x1 : Math.min(W, a1 + ext),
        y0: vertical ? Math.max(0, a0 - ext) : label.y0,
        y1: vertical ? Math.min(H, a1 + ext) : label.y1,
        vertical: vertical,
    };
    const length = vertical ? (box.y1 - box.y0) : (box.x1 - box.x0);
    const pts = traceProfile(rgba, W, H, box).map(function (p) {
        if (!p) return null;
        const mx = Math.max(p.rgb[0], p.rgb[1], p.rgb[2]);
        const mn = Math.min(p.rgb[0], p.rgb[1], p.rgb[2]);
        return { cls: p.cls, rgb: p.rgb, s: mx === 0 ? 0 : (mx - mn) / mx, v: mx / 255 };
    });

    // 本条自己的跨度 → 节距。
    // 跨度可能被标签下方的白色「R」底板撑长（实测第 1 盘多出半块），
    // 所以先用全图节距把它压回「6 块多一点」的范围，再除 6。
    let sp0 = spanOf(pts);
    const G = pitch > 4 ? pitch : Math.max(6, length / 6);
    if (sp0 && pitch > 4 && sp0.len > pitch * 6.5) {
        const len = Math.round(pitch * 6.4);
        sp0 = { t0: sp0.t0, t1: sp0.t0 + len, len: len };
    }
    // 跨度接近 6 块的，用本条自己的节距（每台磁带印刷/透视略有差异，逐条量更准）；
    // 只露出 4~5 块的，跨度会短一截，这时必须用全图节距，否则 6 个槽会被挤成 4 个。
    let P = G;
    if (sp0) {
        if (sp0.len >= G * 5.6 && sp0.len <= G * 6.8) P = sp0.len / 6;
        else if (pitch <= 4) P = sp0.len / 6;
    }

    function valid(q) {
        if (!q) return false;
        if (q.cls === '黑') return false;
        // 高饱和色块，或「亮灰」（数字 4 的灰块饱和度很低，但亮度高）
        return (q.s >= 0.16 && q.v >= 0.3) || (q.s >= 0.05 && q.v >= 0.55);
    }

    // 取 [a,b) 这一槽的颜色：只看中间 72%，避开块缝与字形；
    // 按「最饱和像素」的类别投票，取票数最高的那一类。
    function slotAt(a, b) {
        const w = b - a;
        if (w < 3) return null;
        const a2 = Math.max(0, Math.round(a + w * 0.14));
        const b2 = Math.min(length, Math.round(b - w * 0.14));
        if (b2 - a2 < 2) return null;
        let n = 0, good = 0, rs = 0, gs = 0, bs = 0, cnt = 0;
        const votes = {};
        for (let t = a2; t < b2; t++) {
            const q = pts[t];
            if (!q) continue;
            n++;
            if (!valid(q)) continue;
            good++;
            votes[q.cls] = (votes[q.cls] || 0) + 1;
            rs += q.rgb[0]; gs += q.rgb[1]; bs += q.rgb[2]; cnt++;
        }
        if (n < 2 || !cnt) return null;
        const pure = good / n;
        if (pure < 0.45) return null;
        let cls = '', bestVote = 0;
        Object.keys(votes).forEach(function (c) {
            if (votes[c] > bestVote) { bestVote = votes[c]; cls = c; }
        });
        if (!cls) return null;
        return {
            key: cls,
            rgb: [Math.round(rs / cnt), Math.round(gs / cnt), Math.round(bs / cnt)],
            pure: pure,
        };
    }

    // ① 优先：从「第一个色块」开始，按本条节距切 6 槽。
    // 起点用跨度起点（不受检测框是否少框了尾巴影响），槽宽用块缝间距。
    if (sp0) {
        const slots = [];
        for (let k = 0; k < 6; k++) slots.push(slotAt(sp0.t0 + k * P, sp0.t0 + (k + 1) * P));
        const filled = slots.filter(function (x) { return !!x; }).length;
        const t1 = Math.min(length, sp0.t0 + 6 * P);
        return {
            slots: slots, filled: filled, length: length, pitch: P,
            origin: sp0.t0, span: spanBox(box, sp0.t0, t1), aligned: 'span',
        };
    }

    // ② 兜底：按 pitch 滑动网格（标签被遮挡、跨度不等于 6 块时）
    let best = null;
    const from = -Math.round(P * 1.2);
    const to = Math.round(P * 1.2);
    const stepPx = Math.max(1, Math.round(P / 8));
    for (let o = from; o <= to; o += stepPx) {
        const slots = [];
        let score = 0;
        for (let k = 0; k < 6; k++) {
            const a = o + k * P;
            const b = o + (k + 1) * P;
            if (b < 0 || a > length) { slots.push(null); continue; }
            const q = slotAt(a, b);
            slots.push(q);
            if (q) {
                score += q.pure + (q.pure > 0.85 ? 0.35 : 0);
                const before = pts[Math.max(0, Math.round(a) - 3)];
                const after = pts[Math.min(length - 1, Math.round(a) + 3)];
                if (before && after && before.cls !== after.cls) score += 0.45;
            }
        }
        const filled = slots.filter(function (x) { return !!x; }).length;
        let total = score + filled * 0.8 - Math.abs(o) / (P * 1.8);
        if (slots[0] && (slots[0].key === '白' || slots[0].key === '黑')) total -= 1.2;
        if (!slots[0] && slots[1]) total -= 0.6;
        if (!best || total > best.total) best = { slots: slots, filled: filled, total: total, origin: o };
    }

    if (!best) {
        return { slots: new Array(6).fill(null), filled: 0, length: length, pitch: P, span: null, aligned: 'none' };
    }
    const t0 = Math.max(0, best.origin);
    const t1 = Math.min(length, best.origin + Math.round(6 * P));
    return {
        slots: best.slots, filled: best.filled, length: length,
        pitch: P, origin: best.origin, span: spanBox(box, t0, t1), aligned: 'pitch',
    };
}

// 把长边坐标区间还原成图片坐标的矩形，供裁切/拼版使用
function spanBox(box, t0, t1) {
    return box.vertical
        ? { x0: box.x0, x1: box.x1, y0: box.y0 + Math.round(t0), y1: box.y0 + Math.round(t1), vertical: true }
        : { x0: box.x0 + Math.round(t0), x1: box.x0 + Math.round(t1), y0: box.y0, y1: box.y1, vertical: false };
}

// 沿长边逐层取「饱和度最高的那个像素」的颜色。
// 用平均色会被黑缝、字形和旁边的白色条码拉偏；取最饱和像素能一路跟着倾斜的色块走，
// 得到干净的红/橙/黄/蓝/青…序列，用来切块、算节距。
function traceProfile(rgba, W, H, label) {
    const vertical = (label.y1 - label.y0) >= (label.x1 - label.x0);
    const x0 = label.x0, y0 = label.y0, x1 = label.x1, y1 = label.y1;
    const length = vertical ? (y1 - y0) : (x1 - x0);
    const thick = vertical ? (x1 - x0) : (y1 - y0);
    const out = [];
    for (let t = 0; t < length; t++) {
        // 一行（或一列）里「像色块」的像素：饱和度够高、不太暗、不是纯白条码。
        // 取这些像素的平均色，而不是单个「最饱和像素」——
        // 单个像素会落在块的亮边/暗边上，同一个黄块能一会儿算出 55°(黄)、一会儿 31°(橙)，
        // 分类在黄/橙边界来回跳，块缝检测随之失效。平均色稳定得多。
        let rs = 0, gs = 0, bs = 0, cnt = 0;
        let best = null, bestSat = -1;
        for (let s2 = 0; s2 < thick; s2++) {
            const x = vertical ? x0 + s2 : x0 + t;
            const y = vertical ? y0 + t : y0 + s2;
            if (x < 0 || x >= W || y < 0 || y >= H) continue;
            const p = (y * W + x) * 4;
            const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
            if (mx < 70) continue;                      // 黑边/字形/壳
            if (mx > 246 && mx - mn < 14) continue;      // 纯白条码
            const sat = mx === 0 ? 0 : (mx - mn) / mx;
            if (sat > bestSat) { bestSat = sat; best = [r, g, b]; }
            if (sat >= 0.35 && mx >= 80) { rs += r; gs += g; bs += b; cnt++; }
        }
        let rgb = null;
        if (cnt >= 3) rgb = [rs / cnt, gs / cnt, bs / cnt];
        else if (best) rgb = best;
        out.push(rgb ? {
            rgb: [Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2])],
            cls: colorClass(rgb[0], rgb[1], rgb[2]),
        } : null);
    }
    return out;
}

// 沿长边找「连续有色」的那一段（块与块之间允许几像素暗缝/印刷白线）。
// 返回的是相对 t 坐标的起止，用于把这条标签的 6 个块等分。
function spanOf(prof, gapTolerance) {
    const tol = gapTolerance || 8;
    const ok = (prof || []).map(function (p) {
        return !!(p && p.cls !== '黑' && p.cls !== '白' && p.cls !== '-');
    });
    let best = { t0: -1, t1: -1, len: 0 };
    let s = -1, gap = 0;
    for (let i = 0; i < ok.length; i++) {
        if (ok[i]) {
            if (s < 0) s = i;
            gap = 0;
            if (i - s + 1 > best.len) best = { t0: s, t1: i + 1, len: i - s + 1 };
        } else if (s >= 0) {
            gap++;
            if (gap > tol) { s = -1; gap = 0; }
        }
    }
    if (best.len < 16) return null;
    // 首尾的灰/白/黑要剥掉：标签下方的白色「R」底板、上方的条码底纸都落在跨度两端，
    // 不剥掉会让跨度多出半块到一块，除 6 之后整条槽位又错位（实测第 1 盘就是这么错的）。
    const weak = function (t) {
        const p = (prof || [])[t];
        return !p || p.cls === '灰' || p.cls === '白' || p.cls === '黑' || p.cls === '-';
    };
    let t0 = best.t0, t1 = best.t1;
    while (t0 < t1 && weak(t0)) t0++;
    while (t1 > t0 && weak(t1 - 1)) t1--;
    return t1 - t0 >= 16 ? { t0: t0, t1: t1, len: t1 - t0 } : null;
}

// 单条标签的块间距（节距）= 有色跨度 / 6。
// 不要按颜色分类去切块——深色块（深橙、深蓝）会被判成黄/黑，游程一会儿 1px 一会儿 80px，
// 中位数完全不可用（实测算出 17/24/57 这类荒唐值）。
// 这些标签的 6 个块是等宽紧挨着的，只要跨度准，除 6 就准。
function labelPitch(prof) {
    const sp = spanOf(prof);
    if (!sp) return 0;
    return sp.len / 6;
}

// 估计「一个色块沿长边占多少像素」。
// 逐条算，再取中位数——被切断的条、和下一盘粘在一起的条都会给出离谱值，
// 中位数能扛住；只有一条标签时才用它自己的值。
function estimatePitch(rgba, W, H, labels) {
    const vals = [];
    (labels || []).forEach(function (l) {
        if (Math.max(l.x1 - l.x0, l.y1 - l.y0) < 40) return;
        const p = labelPitch(traceProfile(rgba, W, H, l));
        if (p > 8) vals.push(p);
    });
    if (vals.length) {
        vals.sort(function (a, b) { return a - b; });
        return vals[vals.length >> 1];
    }
    // 兜底：整条标签按 6 块均分（仅在有色跨度判不出时使用）
    const lens = (labels || []).map(function (l) {
        return Math.max(l.x1 - l.x0, l.y1 - l.y0);
    }).filter(function (v) { return v > 30; }).sort(function (a, b) { return a - b; });
    if (!lens.length) return 0;
    return lens[lens.length >> 1] / 6;
}

module.exports = {
    isBlockPixel,
    colorClass,
    components,
    detectLabels,
    sampleLabel,
    sampleByPitch,
    extendLabel,
    estimatePitch,
    labelPitch,
    spanOf,
    traceProfile,
    mergeCollinear,
    blockColor,
    scoreLabel,
};
