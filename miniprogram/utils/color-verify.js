// 颜色校验：把「色块颜色」当成每一位数字的校验位，用来交叉验证视觉模型读出的编号。
//
// 依据（实测 100636~100645 逐盘取样，LAB 实测色差）：
//   数字 → 颜色基本对应：0 红、1 黄、2 浅绿、3 蓝、4 灰白、5 橙、6 粉、7 绿、9 紫；
//   但 0 与 6 的红/粉只差 ΔE≈12、2 与 7 同属绿色系，颜色本身无法两两分清。
//   所以定位不是「用颜色读编号」，而是：
//     ① 颜色能确定「这一位属于哪一色族」→ 色族里只有 1 个数字就纠正，多于 1 个就报警；
//     ② 模型读数不在色族里 → 100% 是读错，标黄让人看一眼（宁可提醒，不悄悄改错）。
//
// 调色板（prototype）存本地，按数字维护 LAB 均值：模型读数与颜色一致时自动学习，越用越准。

const PROTO_KEY = 'tape_color_proto_v2';
// 采样色与某原型色差在此范围内，认为就是这种颜色
const MATCH_RADIUS = 16;
// 两个原型色差小于此值 → 这一对颜色不可分，合并为同一「色族」。
// 实测 0 红 / 6 粉 只差 ΔE≈12、2 浅绿 / 7 绿≈7、3 蓝 / 9 紫≈25，
// 所以阈值取 26：宁可多合几对（少自动改、多提醒），也不冒"改错"的风险。
const FAMILY_GAP = 26;
// 自动改字需要原型学够样本数，避免刚学的颜色就拿来改字
const STABLE_SAMPLES = 3;
// 学习时与现有均值相差超过此值就不并入，防反光/阴影把调色板带偏
const LEARN_MAX_DELTA = 26;

// ---------- 色彩空间 ----------

function srgbToLinear(value) {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

// sRGB → CIELAB（D65）。LAB 色差比 RGB 距离更贴近人眼，红/粉、蓝/紫的距离可比。
function rgbToLab(r, g, b) {
    const R = srgbToLinear(r);
    const G = srgbToLinear(g);
    const B = srgbToLinear(b);
    const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
    const Y = (R * 0.2126 + G * 0.7152 + B * 0.0722) / 1.0;
    const Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    const f = function (t) { return t > 0.008856 ? Math.cbrt(t) : (7.787 * t + 16 / 116); };
    const fx = f(X), fy = f(Y), fz = f(Z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function deltaE(a, b) {
    if (!a || !b) return 999;
    const dL = a[0] - b[0], da = a[1] - b[1], db = a[2] - b[2];
    return Math.sqrt(dL * dL + da * da + db * db);
}

// ---------- 调色板（本地存储） ----------

function loadPrototypes() {
    try {
        const raw = wx.getStorageSync(PROTO_KEY);
        if (!raw) return {};
        const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return obj && typeof obj === 'object' ? obj : {};
    } catch (e) {
        return {};
    }
}

function savePrototypes(proto) {
    try {
        wx.setStorageSync(PROTO_KEY, JSON.stringify(proto || {}));
        return true;
    } catch (e) {
        return false;
    }
}

function learnedDigits() {
    const proto = loadPrototypes();
    return Object.keys(proto).filter(function (d) { return /^\d$/.test(d); }).sort();
}

function resetPrototypes() {
    try {
        wx.removeStorageSync(PROTO_KEY);
        return true;
    } catch (e) {
        return false;
    }
}

function learnOne(proto, digit, lab) {
    const cur = proto[digit];
    if (!cur) {
        proto[digit] = { lab: lab.slice(), n: 1 };
        return 'new';
    }
    if (deltaE(cur.lab, lab) > LEARN_MAX_DELTA) return 'skip';
    const n = Math.min(cur.n || 1, 40);
    const w = 1 / (n + 1);
    proto[digit] = {
        lab: [
            cur.lab[0] + (lab[0] - cur.lab[0]) * w,
            cur.lab[1] + (lab[1] - cur.lab[1]) * w,
            cur.lab[2] + (lab[2] - cur.lab[2]) * w,
        ],
        n: n + 1,
    };
    return 'merged';
}

// ---------- 判色 ----------

// 与调色板比色：返回命中色族、最近数字、是否可据此改字。
// family = 与采样色难分伯仲的数字列表（可能 1–2 个）。
function classifyWith(proto, lab) {
    const list = [];
    Object.keys(proto).forEach(function (digit) {
        if (!/^\d$/.test(digit)) return;
        const p = proto[digit];
        if (!p || !p.lab) return;
        list.push({ digit: digit, dist: deltaE(p.lab, lab), samples: p.n || 1 });
    });
    list.sort(function (a, b) { return a.dist - b.dist; });
    if (!list.length || list[0].dist > MATCH_RADIUS) {
        return { known: false, best: list[0] || null, family: [], stable: false };
    }
    const best = list[0];
    // 色族按「原型之间」的距离判定，而不是本次采样：这样同一对颜色永远一起出现，
    // 不会因为一次反光就一会儿可分、一会儿不可分。
    const family = list
        .filter(function (x) { return deltaE(proto[x.digit].lab, proto[best.digit].lab) <= FAMILY_GAP; })
        .map(function (x) { return x.digit; });
    return {
        known: true,
        best: best,
        family: family,
        stable: (best.samples || 1) >= STABLE_SAMPLES,
    };
}

function classify(block) {
    if (!block || !block.rgb) return { known: false, family: [] };
    const proto = loadPrototypes();
    if (!Object.keys(proto).length) return { known: false, family: [], empty: true };
    return classifyWith(proto, rgbToLab(block.rgb[0], block.rgb[1], block.rgb[2]));
}

// 学习：把一个色块样本并入对应数字的均值。
// onlyAgree=true 时，只有「颜色与该数字相符」或「颜色还没学过」才学习。
function learnFromNumber(number, blocks, options) {
    const opts = options || {};
    if (!/^\d{6}$/.test(String(number || ''))) return { learned: 0 };
    if (!blocks || blocks.length < 6) return { learned: 0 };
    const proto = loadPrototypes();
    let learned = 0;
    for (let i = 0; i < 6; i++) {
        const blk = blocks[i];
        if (!blk || !blk.rgb) continue;
        const lab = rgbToLab(blk.rgb[0], blk.rgb[1], blk.rgb[2]);
        const digit = String(number).charAt(i);
        if (opts.onlyAgree !== false) {
            const est = classifyWith(proto, lab);
            if (est.known && est.family.length && est.family.indexOf(digit) === -1) continue;
        }
        const res = learnOne(proto, digit, lab);
        if (res !== 'skip') learned++;
    }
    if (learned > 0) savePrototypes(proto);
    return { learned: learned, digits: learnedDigits() };
}

// ---------- 校验主入口 ----------

// 拿模型读出的编号，与同一盒的 6 个色块逐位比对：
//   一致       → agrees
//   色族唯一   → 自动改字（corrections），前提是该色已学够样本
//   色族多选   → 只报警不改字（conflicts，附候选），让人看一眼
//   颜色未学   → unverified，首次使用时自动学习
function verifyNumber(number, blocks, options) {
    const opts = options || {};
    const no = String(number || '');
    const result = {
        number: no,
        original: no,
        corrections: [],
        suggests: [],
        agrees: 0,
        conflicts: 0,
        unsures: 0,
        unverified: 0,
        details: [],
        learned: 0,
    };
    if (!/^\d{6}$/.test(no) || !blocks || blocks.length < 6) return result;

    let out = '';
    for (let i = 0; i < 6; i++) {
        const digit = no.charAt(i);
        const est = classify(blocks[i]);
        if (!est.known) {
            out += digit;
            result.unverified++;
            result.details.push({ pos: i, digit: digit, state: 'unverified' });
            continue;
        }
        if (est.family.indexOf(digit) !== -1) {
            out += digit;
            result.agrees++;
            result.details.push({ pos: i, digit: digit, state: 'agree', family: est.family, dist: est.best.dist });
            continue;
        }
        // 模型读数不在这位可能的颜色里 → 一定是读错了
        if (est.family.length === 1 && est.stable) {
            out += est.family[0];
            result.corrections.push({ pos: i, from: digit, to: est.family[0] });
            result.details.push({ pos: i, digit: est.family[0], state: 'corrected', from: digit, family: est.family, dist: est.best.dist });
            continue;
        }
        out += digit;
        result.conflicts++;
        result.suggests.push({ pos: i, from: digit, options: est.family.slice() });
        result.details.push({ pos: i, digit: digit, state: 'conflict', family: est.family, dist: est.best.dist });
    }
    result.number = out;

    if (opts.learn !== false) {
        const learned = learnFromNumber(result.number, blocks, { onlyAgree: true });
        result.learned = learned.learned || 0;
        result.learnedDigits = learned.digits;
    }
    return result;
}

// 只用颜色读（模型没读出时的兜底）：色族只剩 1 个数字才算读得出。
function decodeByColor(blocks) {
    if (!blocks || blocks.length < 6) return { number: '', missing: 6, confident: false };
    let out = '';
    let missing = 0;
    for (let i = 0; i < 6; i++) {
        const est = classify(blocks[i]);
        if (est.known && est.family.length === 1) out += est.family[0];
        else { out += '?'; missing++; }
    }
    return { number: out, missing: missing, confident: missing === 0 };
}

// 人读的提示文字
function describeVerify(result) {
    if (!result || !result.number) return '';
    if (result.unverified === 6) return '颜色库未建立，本次已开始学习';
    const parts = [];
    if (result.corrections.length) {
        const c = result.corrections[0];
        parts.push('按颜色纠正 ' + c.from + '→' + c.to + (result.corrections.length > 1 ? ' 等 ' + result.corrections.length + ' 位' : ''));
    }
    if (result.suggests.length) {
        const s = result.suggests[0];
        parts.push('第 ' + (s.pos + 1) + ' 位颜色只能是 ' + s.options.join('/') + (result.suggests.length > 1 ? ' 等 ' + result.suggests.length + ' 位' : ''));
    } else if (result.unverified > 0 && result.unverified < 6) {
        parts.push(result.unverified + ' 位颜色未学过');
    } else if (result.unverified === 0 && !result.corrections.length && !result.suggests.length) {
        parts.push(result.agrees === 6 ? '颜色全部吻合' : '颜色一致');
    }
    return parts.join('｜');
}


// ---------- 颜色 → 数字候选（不依赖标定的兜底映射） ----------
// 实测 100636~100655 逐盘取样 + 人工核对得到的对应关系：
//   0 红、1 黄、2 浅绿、3 蓝、4 灰、5 橙、6 粉、7 绿、8 白/浅黄、9 紫
// 其中 0/6（红粉）、2/7（两种绿）、3/9（蓝紫）在实拍里会互相串色，
// 所以这里返回「候选集合」，由序列约束（柜内一格一盒、编号连续）来定夺，
// 而不是直接猜一个数字——猜错比不读更糟。
// 逐色只给一个默认数字（实测标定的主对应关系），歧义对放进 ALT_DIGITS 里，
// 只有当按默认关系解出来的序列明显不合理时，才在歧义对内部做小范围替换。
// 颜色只是「装饰分组」，同一个颜色上印过不同数字（实测橙块上既有 4 也有 5，
// 粉块上既有 0、6 也有 8，青块上既有 2、7 也有 3）。所以这张表要给**并集**，
// 它的唯一用途是「否决明显错读」，给窄了会把正确结果全部标成冲突（实测 5/5 全被误标）。
const DEFAULT_DIGITS_BY_CLASS = {
    红: ['0', '6'],
    粉: ['0', '6', '8'],
    橙: ['4', '5'],
    黄: ['1'],
    绿: ['2', '7'],
    青: ['2', '3', '7'],
    蓝: ['3', '9'],
    紫: ['9'],
    灰: ['4'],
    白: ['8'],
    黑: [],
};
// 实拍里确实分不开的色对（0/6 红粉、3/9 蓝紫、2/7 两种绿）
const ALT_DIGITS = {
    红: '6', 粉: '0', 蓝: '9', 紫: '3', 绿: '7', 青: '2',
};

// 给一个色块，返回这一位可能的数字（按可信度排序）
function digitCandidates(block) {
    if (!block || !block.key) return { digits: [], cls: '' };
    const est = classify(block);
    if (est && est.known && est.family && est.family.length) {
        // 调色板已学：色族就是候选集；色族唯一时可信度高
        return { digits: est.family.slice(), cls: block.key, known: true, stable: !!est.stable };
    }
    const fallback = DEFAULT_DIGITS_BY_CLASS[block.key] || [];
    return { digits: fallback.slice(), cls: block.key, known: false, stable: false };
}

module.exports = {
    rgbToLab,
    deltaE,
    loadPrototypes,
    savePrototypes,
    learnedDigits,
    resetPrototypes,
    classify,
    classifyWith,
    learnFromNumber,
    verifyNumber,
    decodeByColor,
    describeVerify,
    digitCandidates,
    DEFAULT_DIGITS_BY_CLASS,
    ALT_DIGITS,
};
