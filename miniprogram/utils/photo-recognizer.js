// 整张照片识别：本地定位标签条 → 读 6 个色块 → 全局颜色映射求解 → 输出编号。
//
// 为什么不用「整图送大模型」：
//   实测整排/整柜照片里每盘的数字只有 12~22px 高，视觉模型读不准，
//   会返回 7~9 位（两盘串一起）、前后矛盾（同一张图两次结果不同）或干脆返回空。
//   色块面积比数字大一个数量级，且与拍摄朝向无关，所以主通道是「读色」，模型只做兜底。
//
// 关键设计：单看一个色块，红可能是 0 也可能是 6、蓝可能是 3 也可能是 9；
//   但「同一种颜色在同一次拍摄里只能代表同一个数字」，于是把它当成一个全局映射来解：
//   只在歧义对内部枚举（最多 2^4 种），用「编号应当基本连续」给每种映射打分取最优，
//   再对遮挡/漏块的标签按邻居递推，最后把可疑的逐盘标出来让人核对。
//
// 注意：本文件只允许存在「一份」函数定义。历史上出现过同一函数被追加两次、
//   旧版本覆盖新版本且函数体互相穿插的事故，导致整图识别一路抛错、界面显示"未识别"。

const det = require('./label-detect');
const colorRec = require('./color-recognizer');
const colorVerify = require('./color-verify');

const SLOTS = 6;
const ALL_DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

// 把一条标签的色块样本转成「每一位的候选数字数组」
function slotCandidates(sample) {
    const per = [];
    let unknown = 0;
    for (let i = 0; i < SLOTS; i++) {
        const blk = sample && sample.slots ? sample.slots[i] : null;
        if (!blk) {
            per.push(ALL_DIGITS.slice());
            unknown++;
            continue;
        }
        const c = colorVerify.digitCandidates(blk);
        if (!c.digits.length) {
            per.push(ALL_DIGITS.slice());
            unknown++;
            continue;
        }
        per.push(c.digits.slice());
    }
    return { per: per, unknown: unknown };
}

// 笛卡尔积展开成候选编号列表（供单元测试与外部调用；主流程用全局映射求解）
function enumerateNumbers(per) {
    let count = 1;
    for (let i = 0; i < SLOTS; i++) count *= per[i].length;
    if (count > 2000) return null;
    const out = [];
    const idx = new Array(SLOTS).fill(0);
    for (let n = 0; n < count; n++) {
        let s = '';
        let unsure = 0;
        for (let i = 0; i < SLOTS; i++) {
            s += per[i][idx[i]];
            if (per[i].length > 1) unsure++;
        }
        out.push({ no: s, unsure: unsure });
        for (let i = SLOTS - 1; i >= 0; i--) {
            idx[i]++;
            if (idx[i] < per[i].length) break;
            idx[i] = 0;
        }
    }
    return out;
}

// 相邻两号的代价：+1 最理想，隔空位可接受，同号/倒退几乎一定是读错
function stepCost(cur, prev) {
    // 跨排：整柜分两三排，排与排之间编号是跳变的，不能当跳号罚
    if (Math.abs(cur - prev) > 500) return 0;
    if (cur === prev + 1) return 0;
    if (cur === prev) return 8;
    if (cur > prev) {
        const gap = cur - prev - 1;
        return gap <= 2 ? gap * 0.5 : 3 + (gap - 3) * 0.6;
    }
    return 4;
}

// 给「按阅读顺序排好的解码结果」打分：越小越像真实货架
function scoreOf(rows) {
    let cost = 0;
    let last = null;
    let valid = 0;
    const seen = {};
    rows.forEach(function (r) {
        if (!r.no || r.no.indexOf('?') !== -1) return;
        const cur = parseInt(r.no, 10);
        if (last != null) cost += stepCost(cur, last);
        if (seen[r.no]) cost += 8; // 两盘同号：一定读错
        seen[r.no] = 1;
        if (/(\d)\1{4,}/.test(r.no)) cost += 6; // 111111 这类
        last = cur;
        valid++;
    });
    if (!valid) return Infinity;
    // 未读到位的标签按缺位数计代价，避免「只读两盘」反而比「读全但略有跳号」更优
    const missing = rows.filter(function (r) { return !r.no || r.no.indexOf('?') !== -1; }).length;
    return cost / valid + missing * 0.8;
}

// 序列是否整体递减（照片拍反了）。递减明显多于递增就反转重解。
function looksReversed(chosen) {
    let down = 0, up = 0;
    for (let i = 1; i < chosen.length; i++) {
        if (!chosen[i].no || !chosen[i - 1].no) continue;
        if (chosen[i].no.indexOf('?') !== -1 || chosen[i - 1].no.indexOf('?') !== -1) continue;
        const a = parseInt(chosen[i].no, 10);
        const b = parseInt(chosen[i - 1].no, 10);
        if (a < b) down++;
        else if (a > b) up++;
    }
    return down > up;
}

// 主入口：给图片路径，返回每盘的结果
// 返回 { labels:[{box,no,unsure,filled,colors,suspect,inferred}], rows, total, certain, pitch, width, height }
async function recognizePhoto(filePath, options) {
    const opts = options || {};
    const coordWidth = opts.coordWidth || 1200;
    const pic = await colorRec.loadPixels(filePath, coordWidth, opts);
    return analyzePixels(pic, opts);
}

function analyzePixels(pic, options) {
    const opts = options || {};
    const W = pic.width, H = pic.height;

    const found = det.detectLabels(pic.data, W, H, opts);
    if (!found.labels.length) {
        return {
            labels: [], rows: 0, total: 0, certain: 0, width: W, height: H, pitch: 0,
            // 像素也带回去：下游拼版可以直接裁剪，不必再读一次文件、再解码一次
            pixels: opts.returnPixels ? { data: pic.data, width: W, height: H } : null,
        };
    }

    // 剔掉「结构上不像标签」的候选（地砖花纹、桌面、柜体、贴纸），不送进读字通道。
    // 用相对阈值：同一张图的光照与距离一致，分数可以横向比较；绝对阈值在柜内暗光下
    // 会把真盘一起剔掉（实测整柜真盘最低 0.47，而地砖可达 0.68）。
    // 只剔「明显只有最高分那条的六成以下」的，且至少保留一条 ——
    // 盘点最怕少数一盘，宁可多留一条低分的交给下游标「需核对」。
    let labels = found.labels;
    if (labels.length > 1 && labels.every(function (l) { return l.score && l.score.total; })) {
        const top = Math.max.apply(null, labels.map(function (l) { return l.score.total; }));
        const cut = Math.max(0.30, top * 0.55);
        const only = labels.filter(function (l) { return l.score.total >= cut; });
        if (only.length) labels = only;
    }

    // 每条用「所属那一排」的节距（label-detect 已按排算好并挂在 label.pitch 上）。
    // 整柜照里远端一排比近端小一半，全图共用一个节距会把远端整排切串位。
    const pitch = det.estimatePitch(pic.data, W, H, labels);
    const samples = labels.map(function (l) {
        // 采样返回的 span 是「6 个色块」的精确范围（起点=第一个色块上沿，宽度=6×本条槽宽）。
        // 裁切/拼版必须用它，不能用检测框：检测框常常只框到 4~5 块（深色块掉出掩码），
        // 按框裁会把第 6 位整位裁掉，读出来 5 位数又被 6 位规则丢弃。
        const s = det.sampleByPitch(pic.data, W, H, l, l.pitch || pitch);
        return {
            box: { x0: l.x0, y0: l.y0, x1: l.x1, y1: l.y1 },
            span: s.span || null,
            sample: s,
        };
    });

    // 全局颜色 → 数字映射：默认映射 + 只在歧义对内部翻转（最多 4 个色，16 种组合）
    const baseMap = colorVerify.DEFAULT_DIGITS_BY_CLASS || {};
    const altMap = colorVerify.ALT_DIGITS || {};

    // 若用户已在「颜色标定」页学过调色板，直接用学到的「色族→数字」逐槽判读，
    // 不再走「按类名套默认表」——实拍里黄绿(2)常被判成黄(1)、浅粉(8)被判成粉(6)，
    // 只有把该台设备/该张照片的真实色值学进去才能分开。
    let learnedSlots = 0, totalSlots = 0;
    samples.forEach(function (item) {
        (item.sample.slots || []).forEach(function (sl) {
            if (!sl) return;
            totalSlots++;
            const c = colorVerify.digitCandidates(sl);
            if (c && c.known && c.digits && c.digits.length) learnedSlots++;
        });
    });
    const useLearned = totalSlots > 0 && learnedSlots >= totalSlots * 0.6;
    const usedColors = [];
    samples.forEach(function (item) {
        (item.sample.slots || []).forEach(function (sl) {
            if (sl && sl.key && baseMap[sl.key] && baseMap[sl.key].length &&
                usedColors.indexOf(sl.key) === -1) usedColors.push(sl.key);
        });
    });
    const ambiguous = usedColors.filter(function (c) {
        return altMap[c] && altMap[c] !== (baseMap[c] && baseMap[c][0]);
    }).slice(0, 4);

    function mappingOf(bits) {
        const m = {};
        usedColors.forEach(function (c) {
            let d = baseMap[c] ? baseMap[c][0] : '';
            const i = ambiguous.indexOf(c);
            if (i >= 0 && ((bits >> i) & 1)) d = altMap[c];
            m[c] = d;
        });
        return m;
    }

    // unsure = 真正没读到（'?'）的位数。
    // 色对歧义（0/6、3/9）已经由「全局映射 + 序列连续性」解掉了，不再重复计入，
    // 否则每盘都带 unsure，界面会把全部编号都标成「需核对」，等于没标。
    function decodeWith(mapping) {
        return samples.map(function (item) {
            let no = '';
            let unsure = 0;
            for (let i = 0; i < SLOTS; i++) {
                const sl = item.sample.slots[i];
                if (!sl || !sl.key || !mapping[sl.key]) {
                    no += '?';
                    unsure++;
                    continue;
                }
                no += mapping[sl.key];
            }
            return { no: no, unsure: unsure, filled: item.sample.filled };
        });
    }

    // 枚举所有映射组合，挑整体代价最小的。
    // 关键：每翻转一个色对要付「1.5」的固定代价——默认映射是经过标定的，
    // 只有在能把整排序列明显解释得更顺时才允许翻转。
    // （此前没有这个代价，3 盘特写里「红」被翻成 6，把本来读对的 200023 变成了 266629。）
    let best = null;
    if (useLearned) {
        // 已标定：逐槽按学到的色族取数字，不再枚举默认映射
        const rows = samples.map(function (item) {
            let no = '';
            let unsure = 0;
            for (let i = 0; i < SLOTS; i++) {
                const sl = item.sample.slots[i];
                const c = sl ? colorVerify.digitCandidates(sl) : null;
                if (!c || !c.digits || !c.digits.length) {
                    no += '?';
                    unsure++;
                    continue;
                }
                no += c.digits[0];
                if (c.digits.length > 1) unsure++;
            }
            return { no: no, unsure: unsure, filled: item.sample.filled };
        });
        best = { rows: rows, cost: scoreOf(rows), bits: 0, learned: true };
    }
    const combos = 1 << ambiguous.length;
    if (!best) {
        for (let bits = 0; bits < combos; bits++) {
            const rows = decodeWith(mappingOf(bits));
            let flips = 0;
            for (let i = 0; i < ambiguous.length; i++) if ((bits >> i) & 1) flips++;
            const cost = scoreOf(rows) + flips * 1.5;
            if (!best || cost < best.cost) best = { rows: rows, cost: cost, bits: bits };
        }
    }
    if (!best) best = { rows: decodeWith(mappingOf(0)), cost: 0, bits: 0 };

    let rows = best.rows;
    let reversed = false;
    if (rows.length > 1 && looksReversed(rows)) {
        const flipped = rows.slice().reverse();
        if (scoreOf(flipped) < scoreOf(rows)) {
            rows = flipped;
            reversed = true;
        }
    }

    // 不再按「相邻编号差 1」去补遮挡位：磁带柜里的编号本来就不连续，
    // 靠邻居递推出来的号看着很像真的，实际是编的，比留空更危险。
    const assigned = rows.map(function (r) {
        const ok = r.no.indexOf('?') === -1 && r.filled >= SLOTS;
        return ok ? { no: r.no, unsure: r.unsure, inferred: false } : null;
    });

    // rows 若被反转，assigned 也要跟着反转，保证与 samples 的物理位置一一对应
    if (reversed) assigned.reverse();

    const out = [];
    for (let i = 0; i < samples.length; i++) {
        const item = samples[i];
        const a = assigned[i];
        out.push({
            index: i,
            no: a && a.no ? a.no : '',
            unsure: a ? a.unsure : 6,
            inferred: !!(a && a.inferred),
            filled: item.sample.filled,
            box: { x0: item.box.x0, y0: item.box.y0, x1: item.box.x1, y1: item.box.y1 },
            // span：这条标签 6 个色块的精确范围（裁切/拼版用）；pitch：本条槽宽
            span: item.span,
            pitch: item.sample.pitch || 0,
            // 末端之外是否还有色块：false = 标签确实被挡住，裁切不能按 6 槽取满
            tail: labels[i].tail !== false,
            row: labels[i].row || 0,
            // 结构分：界面上用它标「这条不太像标签」
            score: (labels[i].score && labels[i].score.total) || 0,
            colors: (item.sample.slots || []).map(function (sl) { return sl ? sl.key : ''; }),
            // 每槽块的平均色：本地字形比对用它定位「色块矩形」（标签黑边框、柜体背景都不接近这个色），
            // 比再猜一次饱和度掩码稳得多。仅 6 个三元组，开销可以忽略。
            rgbs: (item.sample.slots || []).map(function (sl) { return sl && sl.rgb ? sl.rgb : null; }),
            confident: !!a && !a.inferred && a.unsure === 0 && item.sample.filled >= SLOTS,
        });
    }

    // 只把「同一编号出现两次」标成可疑（那必然有一条错）；不按连续性判定。
    const seenNo = {};
    out.forEach(function (item) {
        if (!item.no) { item.suspect = true; item.confident = false; return; }
        if (seenNo[item.no]) { item.suspect = true; item.confident = false; }
        seenNo[item.no] = 1;
        if (item.inferred) { item.suspect = true; item.confident = false; }
    });

    const certain = out.filter(function (x) { return x.confident; }).length;
    return {
        // 只在调用方明确要求时返回，避免批量通道把几十 MB 像素一直挂在内存里
        pixels: opts.returnPixels ? { data: pic.data, width: W, height: H } : null,
        labels: out,
        rows: found.rows,
        total: out.length,
        certain: certain,
        width: W,
        height: H,
        pitch: pitch,
    };
}

// 只有 1 盘时的轻量版本：返回该盘的候选与色块，供「单盒识别」做颜色复核
async function analyzeSingle(filePath, options) {
    const res = await recognizePhoto(filePath, options);
    if (!res.labels.length) return res;
    const sorted = res.labels.slice().sort(function (a, b) {
        const ca = (a.box.x0 + a.box.x1) / 2;
        const cb = (b.box.x0 + b.box.x1) / 2;
        return ca - cb;
    });
    return Object.assign({}, res, { best: sorted[Math.floor(sorted.length / 2)] });
}

module.exports = {
    recognizePhoto,
    analyzePixels,
    analyzeSingle,
    slotCandidates,
    enumerateNumbers,
    scoreOf,
};
