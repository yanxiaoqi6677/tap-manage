// 编号识别工具：拍照后由视觉模型识别磁带标签上的 6 位数字，并做本地校验去重。
// 优化点：① 拍照后压缩图片再上传，明显提速 ② 强化提示词提升密集标签识别率
// ③ 返回原始识别列表，供上层精确提示「识别 N 个新增 M 个」的差异原因。
const { cloud } = require('./cloud');
const photoRecognizer = require('./photo-recognizer');
const fastImage = require('./fast-image');
const recLog = require('./recognize-log');
const glyphMatch = require('./glyph-match');
const { readAlignedLabel } = require('./single-label-alignment');

// 单次模型调用的默认时限。视觉模型读 6 位数字实测 2~6 秒；
// 超过 9 秒基本是网络挂住或服务端排队，继续等只会让用户以为死机。
const CALL_TIMEOUT = 9000;
// 扫码枪单次识别允许的总预算（含本地解码 + 全部模型轮次）。
const FAST_BUDGET = 12000;
const SINGLE_BOX_LOCAL_TIMEOUT = 650;
const colorVerify = require('./color-verify');

// 颜色 → 可能的数字集合。
// 颜色不是「唯一编码」，而是「数字的粗略分组」：黄块上只有 1，红块上印过 0 也印过 6，
// 绿块上印过 2 也印过 7。所以它替代不了读字，但足以否决明显错读——
// 实测最高频的错误就是模型把黄块上的 1 读成 7（这字体里 1 是竖线加底横，和 7 极像），
// 而黄色只可能配 1，一次对账就能改回来。
let colorDigitSet = null;
function colorCandidates(cls) {
    if (!colorDigitSet) {
        const base = colorVerify.DEFAULT_DIGITS_BY_CLASS || {};
        const alt = colorVerify.ALT_DIGITS || {};
        colorDigitSet = {};
        Object.keys(base).forEach(function (k) {
            const list = (base[k] || []).map(String);
            if (alt[k] !== undefined) list.push(String(alt[k]));
            colorDigitSet[k] = list;
        });
    }
    return colorDigitSet[cls] || null;
}

// 用颜色给读出的字做一次「保守对账」。
//
// 实测结论：色块颜色和数字之间**没有稳定映射**——同一个橙块上印过 4、5、6，
// 粉块上印过 0、6、8，绿块上印过 2、5、7。颜色只是装饰分组。
// 唯一稳定的是「首个色块是黄色 ⇒ 首位是 1」（实测 20+ 盘无一例外）。
// 所以这里只做一件事：首位是黄块而模型读成别的（最常见是把 1 读成 7 或 2），改回 1。
// 其余颜色一律不参与判定——否则会把正确结果大量标成「颜色不符」（实测 5 盘全被误标）。
function reconcileWithColor(raw, colors) {
    const chars = String(raw || '').split('');
    const fixes = [];
    if (!colors || !colors.length || !chars.length) return { no: chars.join(''), fixes: fixes, conflicts: [] };
    if (colors[0] === '黄' && chars[0] !== '1' && chars[0] !== '?') {
        fixes.push({ pos: 0, from: chars[0], to: '1', color: '黄' });
        chars[0] = '1';
    }
    return { no: chars.join(''), fixes: fixes, conflicts: [] };
}

function agreesWithColor(number, colors) {
    return !reconcileWithColor(number, colors).fixes.length;
}

// 模型选择原则：只从「当前应用真正开放」的模型里选。
// 平台模型目录里 enabled=true 并不等于本应用可用——例如 glm-5.4 / glm-5.3 在目录里是启用的，
// 但调用会返回 403「该模型未对当前应用开放，请换一个模型」。
// 因此：① 先用 cloud.llm.models.list() 拿到本应用可用清单并缓存；② 按偏好顺序挑第一个可用模型；
// ③ 调用途中遇到 403 立即把该模型加入黑名单并换下一个候选，绝不把 403 原样丢给用户。
// 默认视觉模型：glm-5.3-flash（原生多模态，实测约 1.7 秒返回）。
// 原 hy4flash-free 虽免费，但频繁拍照时会持续触发 429 限流，导致“识别失败”。
const PRIMARY_MODELS = ['glm-5.3-flash', 'space-bunny', 'deepseek-v4-flash', 'mimo-v2.6-pro'];
// 精细识别候选：失败重试与用户手动「精细识别」时按顺序尝试
const ACCURATE_MODELS = ['deepseek-v4-pro', 'mimo-v2.6-pro', 'glm-5.3-flash', 'space-bunny'];
const MODEL_ID = PRIMARY_MODELS[0];
const ACCURATE_MODEL_ID = ACCURATE_MODELS[0]; // 兼容旧引用，实际调用走候选链

const MODEL_CACHE_KEY = 'wb_llm_models_v1';
const MODEL_CACHE_TTL = 6 * 3600 * 1000;
let availableModels = null;   // 本应用可用模型 id 数组；null 表示尚未取到
let deniedModels = {};        // 本次会话内被 403 拒绝过的模型，避免重复踩坑

const SYSTEM_PROMPT = [
    '你是磁带标签识别助手，识别磁带盒侧面彩色小方块里的 6 位数字编号。',
    '重要：图片中的数字已经过旋转处理、正立显示，请按正常阅读方向从左到右逐位读取，不要歪着头猜。',
    '规则：',
    '1. 每个磁带盒的标签由 6 个彩色小方块组成，每个方块里是一位数字；方块背景色只是装饰，不影响数字。',
    '2. 仔细逐位辨认，注意易混淆字形：1 是一条竖线加小钩、2 是折线、3 是两段弧、5 是上横加折、8 是两个圈、0 是椭圆。',
    '3. 从左到右依次读取每一盒的 6 位数字；按磁带盒在图中从左到右的顺序输出多个编号。同一盘的 6 位数字是紧挨着排列的一组（转正后为一行），必须连续读满 6 位，不要跨盘拼凑、不要漏位。',
    '4. 忽略条形码、字母 R、色块、阴影等干扰；只输出 6 位纯数字编号。',
    '5. 只返回一个 JSON 对象：{"numbers":["101822","200023"],"seen":2}。numbers 为各盒磁带的 6 位编号（按图中从左到右顺序），seen 为磁带盒数。不要输出任何解释。',
    '6. 一个都识别不到时返回 {"numbers":[],"seen":0}。',
].join('\n');

// 单盒模式提示词：一张照片只拍 1 盘磁带，标签在画面中占比大、笔画清晰，识别准确率明显高于多盒同框。
// 因此“一盒一张、连续拍摄”是多盒录入的推荐方式。
const SINGLE_BOX_PROMPT = [
    '你是磁带标签识别助手。这张照片里只有 1 盘磁带，请只读出这一盘磁带侧面的编号。',
    '标签由 6 个彩色小方块组成，每个方块里 1 位数字；方块背景色只是装饰，和数字本身无关。',
    '数字可能是旋转或横躺的：请先在心中把标签转正，再按正确方向从左到右逐位读出，不要跳位、不要漏位。',
    '易混淆字形务必逐位核对：1 与 7、2 与 3、5 与 6、8 与 0、9 与 6。',
    '只返回一个 JSON 对象：{"numbers":["100636"],"confidence":"high"}。',
    'confidence 用 high / medium / low 表示你对自己读数的把握；看不清或无法确定时返回 {"numbers":[],"confidence":"low"}；不要输出任何解释。',
].join('\n');

// 从任意文本里抽取 6 位数字，保留出现次数（不去重）
function extractNumbersRaw(text) {
    if (typeof text !== 'string') return [];
    return text.match(/\b\d{6}\b/g) || [];
}

// ---------- 模型可用性（防止 403） ----------
// 读一次本应用的可用模型清单（cloud.llm.models.list()），带本地缓存，取不到就返回 null 按偏好顺序猜。
async function loadAvailableModels(force) {
    if (availableModels && !force) return availableModels;
    if (!force) {
        try {
            const cached = wx.getStorageSync(MODEL_CACHE_KEY);
            const obj = typeof cached === 'string' ? JSON.parse(cached) : cached;
            if (obj && Array.isArray(obj.ids) && obj.ids.length && Date.now() - (obj.ts || 0) < MODEL_CACHE_TTL) {
                availableModels = obj.ids;
                return availableModels;
            }
        } catch (e) {
            // 缓存坏了就当没有
        }
    }
    try {
        const res = await cloud.llm.models.list();
        const list = Array.isArray(res) ? res : ((res && res.data) || []);
        const ids = [];
        list.forEach(function (m) {
            const id = m && (m.id || m.model || m.name);
            if (!id) return;
            if (m.enabled === false || m.disabled === true) return;
            if (ids.indexOf(id) === -1) ids.push(id);
        });
        if (ids.length) {
            availableModels = ids;
            try { wx.setStorageSync(MODEL_CACHE_KEY, JSON.stringify({ ids: ids, ts: Date.now() })); } catch (e) {}
        }
    } catch (e) {
        // 清单接口不可用时不阻塞识别：直接按偏好顺序试，403 会自动换下一个
        availableModels = availableModels || null;
    }
    return availableModels;
}

// 判断某个错误是不是「模型未对本应用开放」
function isModelDenied(error) {
    const text = String((error && (error.message || error.errMsg || error.code || error.status)) || error || '');
    if (error && Number(error.status) === 403) return true;
    return /403|forbidden|not_granted|not granted|未对当前应用开放|capability_disabled|模型未对/i.test(text);
}

// 按偏好顺序给出候选模型：可用清单已知时只保留清单内的；清单未知时原样返回偏好顺序。
// 偏好模型都不在清单里（或已被 403 拉黑）时，退而用清单里其余可用模型兜底，避免整条链路卡死。
function pickModels(kind) {
    const pref = (kind === 'accurate' ? ACCURATE_MODELS : PRIMARY_MODELS).slice();
    const usable = pref.filter(function (id) { return !deniedModels[id]; });
    const base = usable.length ? usable : pref.slice();
    if (availableModels && availableModels.length) {
        const allowed = base.filter(function (id) { return availableModels.indexOf(id) !== -1; });
        if (allowed.length) return allowed;
        const rest = availableModels.filter(function (id) { return !deniedModels[id]; });
        if (rest.length) return rest.slice(0, 3);
    }
    return base;
}

// 给任意 Promise 加硬时限。超时后立即 reject，并把「已放弃」告诉调用方，
// 让正在读流的 for-await 尽快 break —— 否则请求会在后台把 60 秒跑完，
// 用户看到的就是「扫描中…然后什么都没有」。
function withTimeout(promise, ms, onLate) {
    return new Promise(function (resolve, reject) {
        let done = false;
        const timer = ms > 0 ? setTimeout(function () {
            if (done) return;
            done = true;
            if (onLate) { try { onLate(); } catch (e) { /* ignore */ } }
            const err = new Error('TIMEOUT');
            err.code = 'TIMEOUT';
            err.errMsg = 'timeout';
            reject(err);
        }, ms) : null;
        promise.then(function (v) {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            resolve(v);
        }, function (e) {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            reject(e);
        });
    });
}

// 调模型：依次尝试候选模型。
// ① 遇到 403「未对当前应用开放」立即换下一个，绝不把 403 丢给用户；
// ② 模型正常返回但一个编号都没读到，也换下一个模型再试（最多试两个），取读到条数最多的结果，
//    避免“换了个模型就能读出来、但界面只显示未识别”的情况。
async function callModelWithCandidates(filePath, kind, options) {
    const opts = options || {};
    // budgetMs > 0 表示「这一轮识别总共只有这么多毫秒」，扫码枪传 FAST_BUDGET。
    // 0 = 不限（批量扫描沿用旧行为，不受影响）。
    const budget = Number(opts.budgetMs) || 0;
    const startedAt = Date.now();
    const remain = function () { return budget ? budget - (Date.now() - startedAt) : Infinity; };
    const single = opts.single === true;   // 只调一次模型，不换模型

    // 模型清单只为避开 403；它不该吃掉预算。冷启动最多给它 1.5 秒，超时就按偏好顺序盲试。
    try {
        await withTimeout(loadAvailableModels(), 1500);
    } catch (e) { /* 清单没来就按偏好顺序试，403 会自动换 */ }

    const candidates = pickModels(kind);
    let lastError = null;
    let best = null;
    for (let i = 0; i < candidates.length; i++) {
        const model = candidates[i];
        const left = remain();
        if (budget && left <= 1500) break;   // 没时间再试下一个了
        const perCall = budget
            ? Math.max(1500, Math.min(Number(opts.timeoutMs) || CALL_TIMEOUT, left))
            : (Number(opts.timeoutMs) || CALL_TIMEOUT);
        try {
            const detail = await callModel(filePath, model, Object.assign({}, opts, { timeoutMs: perCall }));
            detail.model = model;
            if (detail.numbers && detail.numbers.length) return detail;
            if (!best || (detail.numbers || []).length > (best.numbers || []).length) best = detail;
            if (single) break;                                  // 快速模式：一次不中就交给用户重扫
            if (i >= 1) break;                                  // 空结果最多再试一个模型，避免空跑拖慢
            if (budget && remain() < 3500) break;               // 剩下的时间不够完整一轮，别硬上
        } catch (error) {
            const normalized = normalizeError(error, 'recognize');
            if (normalized.code === 'CANCEL' || normalized.code === 'PERMISSION') throw normalized;
            // 超时不是「模型不可用」：上层要据此告诉用户「这次太慢，重扫」。
            // 旧写法把它吞成 MODEL_DENIED，界面显示「模型暂不可用」，方向完全错了。
            if (normalized.code === 'TIMEOUT') throw normalized;
            // 个别模型/网关不认 temperature 参数：去掉它再试同一个模型一次
            if (/temperature|unsupported|invalid.{0,12}param/i.test(String(error && (error.message || error.errMsg) || error))) {
                if (budget && remain() < 2500) break;
                try {
                    const detail = await callModel(filePath, model, Object.assign({}, opts, {
                        noTemperature: true,
                        timeoutMs: budget ? Math.max(1500, Math.min(perCall, remain())) : perCall,
                    }));
                    detail.model = model;
                    return detail;
                } catch (e2) {
                    lastError = e2;
                    if (!isModelDenied(e2)) throw e2;
                    deniedModels[model] = true;
                    continue;
                }
            }
            lastError = error;
            if (!isModelDenied(error)) throw error;
            // 该模型未对本应用开放：记下来，换下一个候选
            deniedModels[model] = true;
        }
    }
    if (best) return best;
    const deniedError = new Error('识别模型暂不可用，请稍后再试或手动输入');
    deniedError.code = 'MODEL_DENIED';
    deniedError.raw = lastError && (lastError.message || String(lastError));
    throw deniedError;
}

// 数字抢救：模型经常把「两盘粘一起」读成 7~12 位，或把条码前缀带上。
// 以前这些一律被 ^\d{6}$ 丢掉，结果就是「明明读到东西却显示 0 个」。
// 现在按 6 位切分 / 取尾 6 位收回来，并标记 repaired 让界面提示核对。
function normalizeDigitRuns(list) {
    const out = [];
    const repaired = [];
    (list || []).forEach(function (v) {
        const s = String(v == null ? '' : v).replace(/\D/g, '');
        if (!s) return;
        if (s.length === 6) { out.push(s); return; }
        if (s.length > 6 && s.length % 6 === 0) {
            for (let i = 0; i < s.length; i += 6) {
                const part = s.slice(i, i + 6);
                out.push(part);
                repaired.push({ from: s, to: part });
            }
            return;
        }
        if (s.length > 6 && s.length <= 9) {
            const part = s.slice(s.length - 6);
            out.push(part);
            repaired.push({ from: s, to: part });
        }
    });
    return { numbers: out, repaired: repaired };
}

// 说明：这里原先有 plausibleGrid / gridStrength（按「编号是否连续」判定本地读色结果可不可信）。
// 已整体删除，原因有两条：
//   ① 色块颜色不编码数字，「颜色→数字」的结果本身就是错的，给它做门控毫无意义；
//   ② 这套门控的判据是「编号应当基本连续」，而实测柜内编号并不连续
//      （104376/104377/104378 之后直接是 104405/104409），会把整排正确结果判死。
// 现在改由「读字形」通道直接给出编号，可靠度靠「读全没读全 / 有没有重号」判断。

function extractNumbers(text) {
    return unique(extractNumbersRaw(text));
}

function unique(list) {
    const seen = {};
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const value = String(list[i]).trim();
        if (/^\d{6}$/.test(value) && !seen[value]) {
            seen[value] = true;
            out.push(value);
        }
    }
    return out;
}

// 展开 6 位编码区间：100100-100110 => 100100..100110（含首尾）
// 非法区间（非 6 位、倒序、超过 maxCount）返回 null
function expandRange(start, end, maxCount) {
    const s = String(start == null ? '' : start).trim();
    const e = String(end == null ? '' : end).trim();
    if (!/^\d{6}$/.test(s) || !/^\d{6}$/.test(e)) return null;
    const from = parseInt(s, 10);
    const to = parseInt(e, 10);
    if (from > to) return null;
    const limit = maxCount || 1000;
    if (to - from + 1 > limit) return null;
    const out = [];
    for (let n = from; n <= to; n++) out.push(('000000' + n).slice(-6));
    return out;
}

// 手动输入支持区间写法：100100-100110、100100~100110、100100 至 100110
// 区间与单个编号可混排，多个之间用空格/逗号/换行分隔
function expandRangesInText(text, maxCount) {
    if (typeof text !== 'string') return [];
    const out = [];
    const rest = text.replace(/(\d{6})\s*(?:-|~|～|—|至|到)\s*(\d{6})/g, function (all, start, end) {
        const seq = expandRange(start, end, maxCount);
        if (!seq) return all; // 非法区间保留原文，按两个普通编号处理
        out.push.apply(out, seq);
        return ' ';
    });
    return unique(out.concat(extractNumbersRaw(rest)));
}

// 压缩图片：限制长边、保留清晰度；压缩后体积过大时再压一次，避免 base64 上传超时。
function compressOnce(src, width, quality) {
    return new Promise(function (resolve) {
        if (!wx.compressImage) {
            resolve(src);
            return;
        }
        wx.compressImage({
            src: src,
            quality: quality,
            compressedWidth: width,
            success: function (res) { resolve(res.tempFilePath || src); },
            fail: function () { resolve(src); }, // 压缩失败则用原图，不影响识别
        });
    });
}

function getFileSize(filePath) {
    return new Promise(function (resolve) {
        try {
            wx.getFileSystemManager().getFileInfo({
                filePath: filePath,
                success: function (res) { resolve(Number(res.size || 0)); },
                fail: function () { resolve(0); },
            });
        } catch (e) {
            resolve(0);
        }
    });
}

async function compressImage(filePath, maxWidth) {
    // 关键：只做“重编码瘦身”，不再缩分辨率。原图长边 1920 时每位数只有约 20px，
    // 缩到 1200 会掉到 12px、再叠加服务端低清晰度处理就只剩几个像素，数字必错。
    const first = await compressOnce(filePath, maxWidth || 1920, 90);
    const size = await getFileSize(first);
    // 仅当超过 3MB（多为 4000px 原相机图）才二次压到长边 1400，避免上传超时
    if (size > 3 * 1024 * 1024) {
        const second = await compressOnce(first, 1400, 80);
        return second;
    }
    return first;
}

// 用离屏画布把图片旋转指定角度并缩放，输出新的临时图片路径。
// 磁带标签的数字在竖拍照片里是横躺的，先旋转 90° 让数字正立，识别准确率大幅提升。
function rotateImage(filePath, degrees, maxSide) {
    return new Promise(function (resolve, reject) {
        if (typeof wx.createOffscreenCanvas !== 'function') {
            reject({ errMsg: '当前微信版本不支持图片旋转' });
            return;
        }
        wx.getImageInfo({
            src: filePath,
            success: function (info) {
                try {
                    const rotate90 = Math.abs(degrees) === 90;
                    const srcW = info.width;
                    const srcH = info.height;
                    const outW = rotate90 ? srcH : srcW;
                    const outH = rotate90 ? srcW : srcH;
                    const scale = Math.min(1, (maxSide || 1200) / Math.max(outW, outH));
                    const targetW = Math.max(1, Math.round(outW * scale));
                    const targetH = Math.max(1, Math.round(outH * scale));
                    const canvas = wx.createOffscreenCanvas({ type: '2d', width: targetW, height: targetH });
                    const ctx = canvas.getContext('2d');
                    ctx.save();
                    ctx.translate(targetW / 2, targetH / 2);
                    ctx.rotate(degrees * Math.PI / 180);
                    const drawW = rotate90 ? targetH : targetW;
                    const drawH = rotate90 ? targetW : targetH;
                    ctx.drawImage(info.path, -drawW / 2, -drawH / 2, drawW, drawH);
                    ctx.restore();
                    wx.canvasToTempFilePath({
                        canvas: canvas,
                        fileType: 'jpg',
                        quality: 0.85,
                        success: function (res) { resolve(res.tempFilePath); },
                        fail: reject,
                    });
                } catch (e) {
                    reject(e);
                }
            },
            fail: reject,
        });
    });
}

// ===== 整排切条识别 =====
// 为什么这么做：整张整排图直接送模型时，19 盘的数字在 1920px 里每位只剩约 20px，模型读不出来。
// 本地把每盘切成竖条、逆时针转正成横条、再放大拼成一张条带图后，每位等效约 160px，模型能逐条读准。
// 好处：整排只拍一次，不用一盒一张地拍 20 次。
const STRIP_PROMPT = [
    '这张图由若干条磁带标签拼成：每条一行、自上而下排列，每条从左到右有 6 个数字。',
    '请自上而下逐条识别，每条只输出一个 6 位编号。',
    '严格要求：只返回 JSON 数组，例如 ["100636","100637"]，不要任何解释。',
    '即使某位偏模糊，也要给出最可能的数字，不要跳过任何一条。',
].join('');

const STRIP_PER_SHEET = 8;
const STRIP_H = 112;

// 几何坐标系（换算基准）的宽度。这是 2026-12-10 那次「几乎识别不出来」的根因所在：
//   colorRec.loadPixels 只在图片**比 targetWidth 宽**时才缩放，返回的像素数组可能是 727 宽；
//   而拼版代码原先一律按「1200」换算 → k = 727/1200 = 0.61，裁切整体左移并缩水到 61%，
//   整块落在标签外面，模型看到的是背景。
//   所以基准宽度绝不能写死：优先用调用方给的，其次用「检测时那张图的真实像素宽度」。
//   只要基准 = 那张图的真实宽度，k 就恒等于 1，坐标天然对齐。
function coordSpaceOf(opts) {
    const o = opts || {};
    if (o.coordWidth) return o.coordWidth;
    if (o.imgSize && o.imgSize.width) return o.imgSize.width;
    return 1200;
}

// 把若干盘切成"横条 + 放大"拼成一张图；items 用采样时的坐标系（coordWidth）
function buildStripSheet(filePath, items, options) {
    const opts = options || {};
    return new Promise(function (resolve, reject) {
        if (typeof wx.createOffscreenCanvas !== 'function') {
            reject({ errMsg: '当前微信版本不支持图片拼接' });
            return;
        }
        wx.getImageInfo({
            src: filePath,
            success: function (info) {
                try {
                    const coordW = coordSpaceOf(opts);
                    const k = info.width / coordW;
                    const stripH = opts.stripH || STRIP_H;
                    const gap = opts.gap || 8;
                    let maxW = 0;
                    items.forEach(function (it) {
                        const w = (it.x1 - it.x0) * k;
                        const h = (it.y1 - it.y0) * k;
                        if (w > 0 && h > 0) maxW = Math.max(maxW, h * (stripH / w));
                    });
                    maxW = Math.max(40, Math.round(maxW));
                    const cw = maxW;
                    const ch = items.length * (stripH + gap) + gap;
                    const canvas = wx.createOffscreenCanvas({ type: '2d', width: cw, height: ch });
                    const ctx = canvas.getContext('2d');
                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(0, 0, cw, ch);
                    items.forEach(function (it, i) {
                        const x0 = it.x0 * k;
                        const y0 = it.y0 * k;
                        const w = (it.x1 - it.x0) * k;
                        const h = (it.y1 - it.y0) * k;
                        if (w <= 0 || h <= 0) return;
                        // 上下各内缩 4%：色块外侧常带一条纹理/黑边，留着会干扰读字
                        const padY = Math.round(h * 0.04);
                        const ch2 = Math.max(2, h - padY * 2);
                        const s = stripH / w;
                        const targetW = ch2 * s;
                        const y = gap + i * (stripH + gap);
                        ctx.save();
                        // 逆时针 90°：竖条转横条，原来的第 1 位落在左侧
                        ctx.translate((cw - targetW) / 2, y + stripH);
                        ctx.rotate(-Math.PI / 2);
                        ctx.drawImage(info.path, x0, y0 + padY, w, ch2, 0, 0, stripH, targetW);
                        ctx.restore();
                    });
                    wx.canvasToTempFilePath({
                        canvas: canvas,
                        fileType: 'jpg',
                        quality: 0.92,
                        success: function (res) { resolve(res.tempFilePath); },
                        fail: reject,
                    });
                } catch (e) {
                    reject(e);
                }
            },
            fail: reject,
        });
    });
}

// 读一张条带图，返回按行序的编号数组。
// 统一先用默认模型，读到的条数少于应有条数时才用精细模型补读一次（避免整排每张都跑贵模型）。
async function readStrips(sheetPath, expected, options) {
    const opts = options || {};
    function parseList(detail) {
        let list = ((detail && detail.raw) || []).slice();
        if (list.length < expected) {
            const more = extractNumbersRaw((detail && detail.answer) || '');
            if (more.length > list.length) list = more;
        }
        // 方向保护：若整体明显递减，说明拼接方向反了，反转回来
        if (list.length >= 2) {
            const first = parseInt(list[0], 10);
            const last = parseInt(list[list.length - 1], 10);
            if (first - last > list.length) list.reverse();
        }
        return list;
    }
    const detail = await callModelWithCandidates(sheetPath, 'primary', {
        systemPrompt: STRIP_PROMPT,
        userText: '自上而下逐条读出每条标签的 6 位编号，返回 JSON 数组。',
        detail: 'high',
        maxTokens: 80 + expected * 14,
        rotate: 0,
        accurate: false,
    });
    let list = parseList(detail);
    if (list.length < expected && !opts.accurate) {
        try {
            const better = await callModelWithCandidates(sheetPath, 'accurate', {
                systemPrompt: STRIP_PROMPT,
                userText: '自上而下逐条读出每条标签的 6 位编号，返回 JSON 数组。',
                detail: 'high',
                maxTokens: 80 + expected * 14,
                rotate: 0,
                accurate: true,
            });
            const list2 = parseList(better);
            if (list2.length > list.length) list = list2;
        } catch (e) {
            // 补读失败就用第一次的结果，不额外报错
        }
    }
    return list;
}

// ===== 读字形通道：裁标签 → 等比放大 → 拼版 → 模型逐条读数字 =====
//
// 为什么重做：标签上的数字是「印在彩色块上的黑色字形」，颜色只是背景。
// 同一颜色在不同盘上对应不同数字（实测绿块上既印过 2 也印过 7），
// 所以「颜色→数字」的映射表根本不存在，按颜色推数字必然大面积读错。
// 正确做法只有一个：把字读出来；颜色只用来定位色块边界（定位这一步很可靠）。
//
// 两个实测结论决定了拼版参数：
//   ① 单条标签是 1:8 的细长条，直送模型会被按长边缩放、另一边压得极小，反而读不准；
//      把多条拼成接近方形的版式后，同一条能读对（19 盘整柜实测 18/19 对）。
//   ② 每张拼 10 条、每槽 120px，模型能稳定逐条输出，19 条只需 2 次调用（约 8 秒）。
const TAG_PROMPT = [
    '这张图由若干条磁带标签拼成：每条是一列竖排彩色方块，每个方块内印着一个黑色数字，共 6 位。',
    '请按从左到右、从上到下的顺序，逐条读出编号，每条输出一行，格式为「序号: 编号」，例如「1: 300504」。',
    '只输出这些行，不要解释，不要合并两条，不要猜测。',
    '如果某一位被遮挡或确实看不清，就在该位写 ?，其余位照常输出。',
].join('\n');

// 单盘专用读法（扫码枪）：除了 6 位数字，还要求模型报出 6 个方块的颜色。
//
// 为什么必须这么做（2026-12-10 实测）：
//   同一盘连扫 3 次，得到 101822 / 228101 / 228505，其中 228101 恰好是 101822 的**严格倒序**。
//   拼版是「6 个长得差不多的格子横排一行」，图上没有任何东西标明哪边是第 1 位，
//   于是模型有时会从右往左读——数字都读对了，顺序反了，结果就是一个完全不同的合法编号。
//   这类错误靠调阈值、调温度都不可能消除，只能靠一个「与阅读顺序无关」的外部证据来校验。
//   颜色正是这样的证据：每块色块的颜色由定位阶段（像素级）量出来，与数字无关；
//   模型若反着读，它报的颜色序列也会跟着反。两者一比对，就能判定该不该把数字倒回来。
// 单盘读法的专用系统提示词。
// 不能沿用 SYSTEM_PROMPT：它第 5 条硬性要求「只返回一个 JSON 对象」，
// 与「输出一行『数字 颜色』」直接冲突，模型有时会听系统提示、只回 JSON 不回颜色，
// 那样颜色校验就拿不到证据（结果就是每次都要多补一帧）。
const SLOT_SYSTEM = [
    '你是磁带标签识别助手。用户给的图是「一条」磁带标签按 6 个彩色方块切开、放大后排成的一行。',
    '每个方块中央印着一个黑色数字，方块背景色只是装饰，和数字本身无关。',
    '注意易混字形：1 是竖线带小钩、2 是折线、3 是两段弧、5 是上横加折、8 是两个圈、0 是椭圆。',
    '只输出一行，不要 JSON、不要解释、不要编号前缀。',
].join('\n');

const SLOT_PROMPT = [
    '这张图是「一条」磁带标签：按 6 个彩色方块切开、放大后排成一行，从左到右依次是标签的第 1 到第 6 块。',
    '每个方块中央印着一个黑色数字。',
    '请输出一行：先写这 6 个数字（共 6 位，看不清的位写 ?），空一格，再按从左到右的顺序写出这 6 个方块的颜色。',
    '颜色各写一个字：红、橙、黄、绿、青、蓝、紫、粉、灰、黑、白；拿不准的写 ?。',
    '例如：101822 黄红黄灰黄黄',
    '只输出这一行，不要解释，不要加分隔符。',
].join('\n');

// 解析单盘回答：{no, colors, raw}
// 容忍模型把颜色写在编号前面、写成「颜色: 黄红黄…」或用空格/顿号分隔。
function parseSlotAnswer(text) {
    const raw = String(text || '').trim();
    if (!raw) return { no: '', colors: [], raw: '' };
    const lines = raw.split(/\r?\n/).filter(function (l) { return String(l).trim(); });
    const line = lines[0] || raw;
    const sq = squeezeDigitGaps(line);

    // 编号：取「含数字的」连续 6 位，优先带边界的完整一段。
    // 不能直接用 /([0-9?]{6})(?![0-9?])/ —— 当模型回「101822 ??????」时（空格被挤掉后
    // 变成 101822??????），该正则会跳过前 6 位、在后面匹配到 "??????"，把占位符当成编号。
    let no = '';
    const runs = sq.match(/[0-9?]{6,}/g) || [];
    for (let i = 0; i < runs.length; i++) {
        const seg = runs[i].slice(0, 6);
        if ((seg.match(/[0-9]/g) || []).length >= 3) { no = seg; break; }
    }
    if (!no) {
        const m = sq.match(/([0-9?]{6})(?![0-9?])/);
        if (m && (m[1].match(/[0-9]/g) || []).length >= 3) no = m[1];
    }

    // 颜色：取「最长的颜色/占位符连续段」。用最长段而不是「排除编号后剩下的字符」，
    // 因为模型常把编号和颜色用空格或文字连在一起，按字符位置排除很容易切错一位，
    // 而颜色位一旦错位，反向校验就会给出完全相反的结论。
    const COLOR = '红橙黄绿青蓝紫粉灰黑白';
    let best = '', cur = '';
    for (let i = 0; i < line.length; i++) {
        const c0 = line.charAt(i);
        const ch = (c0 === '？') ? '?' : c0;
        if (COLOR.indexOf(ch) >= 0 || ch === '?') {
            cur += ch;
            if (cur.length > best.length) best = cur;
        } else {
            cur = '';
        }
    }
    // '?' 必须占位（表示这块颜色看不清），不能跳过：跳过会让后面几位整体前移，
    // 颜色与数字位错配，反向校验直接失效。
    const colors = best.length >= 4 ? best.slice(0, 6).split('') : [];
    return { no: no, colors: colors, raw: line };
}

function normColor(c) {
    const s = String(c == null ? '' : c).trim();
    if (!s) return '?';
    if (s === '玫' || s === '洋红' || s === '桃红') return '红';
    return s.charAt(0);
}

// 按「色系」比对，不按字面。实测同一张拼版（101822）：
//   定位端按像素色相算出 黄 红 黄 — 黄 黄
//   视觉模型报的是       黄 粉 黄 粉 绿 绿
// 两边都合理，只是命名口径不同（那两块偏粉的被判成红/粉、偏黄绿的被判成黄/绿）。
// 若按字面比，正向只能对上 2 位，校验永远「不确定」，等于白做。
// 所以把容易互相串的相邻色归成一个系：红/粉/紫/橙 → R，黄/绿/青 → Y，蓝 → B，无彩 → N。
// 归并后 101822 正向 5:2、反向 2:5，区分度依然足够（靠「只有第 2 位是红系」这个特征）。
function colorFamily(c) {
    const s = normColor(c);
    if (s === '红' || s === '粉' || s === '紫' || s === '橙') return 'R';
    if (s === '黄' || s === '绿' || s === '青') return 'Y';
    if (s === '蓝') return 'B';
    if (s === '灰' || s === '白' || s === '黑') return 'N';
    return '?';
}

// 用「定位阶段量到的颜色序列」校验「模型报的颜色序列」是否被反转了。
// 只在证据足够时才下结论：至少 4 个可比位，且反向吻合数要比正向多 2 个以上。
// 这样个别颜色叫法不一致不会触发误翻转。
function colorAgreement(detected, reported) {
    const d = (detected || []).map(colorFamily);
    const r = (reported || []).map(colorFamily);
    if (d.length < 5 || r.length < 4) return null;
    let fwd = 0, rev = 0, n = 0;
    for (let i = 0; i < 6; i++) {
        const a = d[i];
        if (!a || a === '?') continue;
        n++;
        const bf = r[i];
        const br = r[5 - i];
        if (bf && bf !== '?' && bf === a) fwd++;
        if (br && br !== '?' && br === a) rev++;
    }
    return { fwd: fwd, rev: rev, n: n };
}

const TAG_SLOT_PX = 180;    // 拼版后每个色块沿长边的像素（实测 120 偏小、字糊，180 与离线验证的 6 倍一致）
const TAG_PER_SHEET = 5;    // 每张拼版最多几条：实测 10 条一张时会偶发错位，5 条一张稳定得多
const TAG_MAX_SIDE = 2400;  // 拼版长边上限，防止离屏画布过大

// ---------- 离屏画布的两个保命工具 ----------
// 【2026-12-10 真机实测】为什么之前「开发者工具里读得对、真机上永远读不出」：
//   canvas 2d 的 ctx.drawImage 第一个参数必须是**图片对象**，不是路径字符串。
//   传字符串在开发者工具（模拟层）能画出内容，但在部分安卓机型上不报错、也不画任何东西：
//   拼版变成一张纯白图 → 模型只能返回 ?????? → 页面提示「字没看清」。
//   整条链路里唯一「只产出图片、不产出数字」的一步就是拼版，所以一旦它是白的，
//   定位、闸门、模型全都正常，结果永远是「字没看清」——这正是用户看到的现象。
function loadCanvasImage(canvas, src, ms) {
    return new Promise(function (resolve, reject) {
        let done = false;
        const timer = setTimeout(function () {
            if (done) return;
            done = true;
            reject({ errMsg: '拼版底图加载超时', code: 'IMAGE_TIMEOUT' });
        }, ms || 4000);
        try {
            const img = canvas.createImage();
            img.onload = function () {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(img);
            };
            img.onerror = function (e) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                reject({ errMsg: '拼版底图加载失败', code: 'IMAGE_LOAD', detail: e });
            };
            img.src = src;
        } catch (e) {
            done = true;
            clearTimeout(timer);
            reject({ errMsg: '当前微信不支持 createImage', code: 'IMAGE_UNSUPPORTED' });
        }
    });
}

// 画完自检：拼版里到底有没有内容。纯白 / 纯色 = 白跑一次模型，
// 必须显式报出来，让上层走整图兜底，而不是把「白图」当成「字看不清」丢给用户。
function sheetHasContent(ctx, w, h) {
    try {
        if (!ctx || typeof ctx.getImageData !== 'function') return { ok: true, mean: -1, sd: -1 };
        const data = ctx.getImageData(0, 0, w, h).data;
        const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 4000)) || 1);
        let n = 0, sum = 0, sum2 = 0;
        for (let y = 0; y < h; y += step) {
            for (let x = 0; x < w; x += step) {
                const i = (y * w + x) * 4;
                const v = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
                sum += v; sum2 += v * v; n++;
            }
        }
        if (!n) return { ok: true, mean: -1, sd: -1 };
        const mean = sum / n;
        const sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
        return { ok: sd >= 4, mean: Math.round(mean), sd: Math.round(sd * 10) / 10 };
    } catch (e) {
        // 某些环境禁 getImageData：不判死，交给模型试
        return { ok: true, mean: -1, sd: -1 };
    }
}

// 把若干条标签裁出来、等比放大、拼成一张接近方形的图。
// items: [{x0,y0,x1,y1,len,tail,pitch}]，与 pitch 同为 coordWidth 坐标系。
// 裁切长度按 6×pitch 取满 6 槽，而不是按检测框——
// 检测框只覆盖「有颜色的连通域」，深色块掉出掩码时框只有 4~5 槽长，
// 照框裁会把 6 位裁成 4 位，模型读出来 4 位数，再被 6 位规则整条丢掉。
// 但有一种情况必须按框截断：标签下沿真的被挡住（tail=false）。这时若还按 6 槽取满，
// 多出来的两槽是**下一盘**的色块，模型会拼出一个「6 位但后两位是别人」的假编号。
function buildTagSheet(filePath, items, options) {
    const opts = options || {};
    return new Promise(function (resolve, reject) {
        if (typeof wx.createOffscreenCanvas !== 'function') {
            reject({ errMsg: '当前微信版本不支持图片拼接，请升级微信' });
            return;
        }
        wx.getImageInfo({
            src: filePath,
            success: function (info) {
                try {
                    const coordW = coordSpaceOf(opts);
                    const k = info.width / coordW;
                    const list = [];
                    items.forEach(function (it) {
                        // 每条可以带自己的槽宽 it.pitch（逐条量的更准），没有就用全局 pitch
                        const pitch = Math.max(0, (it.pitch || opts.pitch || 0) * k);
                        const x0 = it.x0 * k;
                        const x1 = it.x1 * k;
                        const y0 = it.y0 * k;
                        const y1 = it.y1 * k;
                        const w = x1 - x0;
                        const h = y1 - y0;
                        const vertical = h >= w;
                        let sx, sy, sw, sh;
                        if (pitch > 1 && 6 * pitch <= Math.max(info.width, info.height) * 1.2) {
                            const span = 6 * pitch;
                            const edge = pitch * 0.35;   // 两端各留 0.35 槽，保证首尾块不被切边
                            // 标签下沿确实被挡住（tail=false）时，以「本条可见长度」为上限：
                            // 宁可按 4~5 槽裁，也不能把下一盘的字切进来拼成假编号。
                            const visible = Math.max(it.len || 0, Math.max(w, h));
                            const cap = (it.tail === false) ? visible + edge : span + edge * 2;
                            const use = Math.min(span + edge * 2, cap);
                            if (vertical) {
                                sx = x0; sw = w;
                                sy = y0 - edge; sh = use;
                            } else {
                                sy = y0; sh = h;
                                sx = x0 - edge; sw = use;
                            }
                        } else {
                            sx = x0; sy = y0; sw = w; sh = h;
                        }
                        // 夹到图像范围内，避免 drawImage 越界取到空白
                        if (sx < 0) { sw += sx; sx = 0; }
                        if (sy < 0) { sh += sy; sy = 0; }
                        if (sx + sw > info.width) sw = info.width - sx;
                        if (sy + sh > info.height) sh = info.height - sy;
                        // 关键：即使这一条算不出有效矩形，也要占一个位置。
                        // 否则条数会比检测到的少，模型返回的行就整体错位一条，
                        // 后面的编号会全部分给错的磁带（比读不出更糟）。
                        const drawable = sw >= 2 && sh >= 2;
                        if (!drawable) {
                            list.push({ sx: 0, sy: 0, sw: 2, sh: 2, draw: false, tw: 8, th: 8 });
                            return;
                        }
                        const longSide = Math.max(sw, sh);
                        const scale = (6 * TAG_SLOT_PX) / longSide;
                        list.push({
                            sx: sx, sy: sy, sw: sw, sh: sh,
                            draw: true,
                            tw: Math.max(8, Math.round(sw * scale)),
                            th: Math.max(8, Math.round(sh * scale)),
                        });
                    });
                    // 版式尺寸只按「能画出来的那批」算，占位条不参与，否则会被撑歪
                    const drawableList = list.filter(function (t) { return t.draw; });
                    if (!drawableList.length) {
                        reject({ errMsg: '没有可裁切的标签区域' });
                        return;
                    }

                    // 版式：每行 10 条（竖条横排），整体接近方形；尺寸过大时整体等比缩一档
                    const per = Math.min(list.length, TAG_PER_SHEET);
                    const gap = 28;
                    const colW = Math.max.apply(null, drawableList.map(function (t) { return t.tw; }));
                    const rowH = Math.max.apply(null, drawableList.map(function (t) { return t.th; }));
                    const rows = Math.ceil(list.length / per);
                    let cw = per * (colW + gap) + gap;
                    let ch = rows * (rowH + gap) + gap;
                    let shrink = 1;
                    if (Math.max(cw, ch) > TAG_MAX_SIDE) {
                        shrink = TAG_MAX_SIDE / Math.max(cw, ch);
                        cw = Math.round(cw * shrink);
                        ch = Math.round(ch * shrink);
                    }

                    const canvas = wx.createOffscreenCanvas({ type: '2d', width: cw, height: ch });
                    const ctx = canvas.getContext('2d');
                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(0, 0, cw, ch);
                    // 必须等 image 对象 onload 再画：给 canvas 2d 传路径字符串在安卓上会画成白图
                    loadCanvasImage(canvas, info.path).then(function (img) {
                        list.forEach(function (t, i) {
                            if (!t.draw) return;   // 该条算不出有效区域：只占位不绘制，保持条数对齐
                            const col = i % per;
                            const row = Math.floor(i / per);
                            const dx = Math.round((gap + col * (colW + gap)) * shrink);
                            const dy = Math.round((gap + row * (rowH + gap)) * shrink);
                            const dw = Math.round(t.tw * shrink);
                            const dh = Math.round(t.th * shrink);
                            ctx.drawImage(img, t.sx, t.sy, t.sw, t.sh, dx, dy, dw, dh);
                        });
                        const chk = sheetHasContent(ctx, cw, ch);
                        if (!chk.ok) {
                            reject({ errMsg: '拼版没有画上内容 mean=' + chk.mean + ' sd=' + chk.sd, code: 'BLANK' });
                            return;
                        }
                        wx.canvasToTempFilePath({
                            canvas: canvas,
                            fileType: 'jpg',
                            quality: 0.9,
                            success: function (res) {
                                resolve({
                                    path: res.tempFilePath, count: list.length, width: cw, height: ch,
                                    scale: shrink, mean: chk.mean,
                                });
                            },
                            fail: reject,
                        });
                    }, reject);
                } catch (e) {
                    reject(e);
                }
            },
            fail: reject,
        });
    });
}

// 单盘专用版式：把一条标签按 6 个槽切开，各自等比放大，横排成一行。
//
// 为什么不沿用「整条放大」的拼版：一条竖排标签本身是 1:8~1:12 的细长条，
// 整条等比放大还是一根细长条，模型对极端长宽比会压扁、把相邻两位粘在一起
// （实测同一张 63×797 的裁片两次调用给出 104378 与 873401 两种结果）。
// 按槽切开横排后版式变成 3:1，每块约 114×240，字形成倍变清楚。
// 空槽照样占位，保证「第几块」和模型看到的列序始终对齐。
const TAG_SLOT_PX_HI = 240;

// 用「定位阶段已经解码好的像素」拼版，替代「重新读文件 + 重新解码」。
//
// 为什么值得单写一条：定位用的是 loadPixels（读 base64 → createImage → drawImage → getImageData），
// 那张 12MP 的照片在内存里已经是一份 RGBA 了；旧做法让 buildSlotSheet 再 createImage 一次，
// 等于同一张照片解码两遍、base64 读两遍。真机上这两步各 0.3~1s，是「单盘要 10 秒」的主要本地开销。
// 这里直接按同一套几何把像素采样进拼版，画出来的图与 drawImage 完全一致（同一坐标、同一插值口径）。
function putSheetPixels(ctx, W2, H2, src, tiles, L) {
    const buf = new Uint8ClampedArray(W2 * H2 * 4);
    for (let i = 0; i < W2 * H2; i++) { buf[i * 4] = 255; buf[i * 4 + 1] = 255; buf[i * 4 + 2] = 255; buf[i * 4 + 3] = 255; }
    const SW = src.width, SH = src.height, sd = src.data;
    if (!sd || !SW || !SH) return false;
    let drew = 0;
    tiles.forEach(function (t, i) {
        if (!t) return;
        const dx0 = Math.round((L.GAP + i * (L.colW + L.GAP)) * L.shrink);
        const dy0 = Math.round(L.GAP * L.shrink);
        const dw = Math.max(8, Math.round(t.sw * L.scale * L.shrink));
        const dh = Math.max(8, Math.round(t.sh * L.scale * L.shrink));
        drew++;
        for (let y = 0; y < dh; y++) {
            const ty = dy0 + y;
            if (ty < 0 || ty >= H2) continue;
            const fy = t.sy + (y + 0.5) * t.sh / dh - 0.5;
            const y0 = Math.max(0, Math.min(SH - 1, Math.floor(fy)));
            const y1 = Math.min(SH - 1, y0 + 1);
            const wy = Math.max(0, Math.min(1, fy - y0));
            for (let x = 0; x < dw; x++) {
                const tx = dx0 + x;
                if (tx < 0 || tx >= W2) continue;
                // 双线性插值：与真机 drawImage 默认的平滑放大一致。
                // 用最近邻会把笔画放大成锯齿块，模型读 6/8/0 更容易糊——等于把提速换成降准。
                const fx = t.sx + (x + 0.5) * t.sw / dw - 0.5;
                const x0 = Math.max(0, Math.min(SW - 1, Math.floor(fx)));
                const x1 = Math.min(SW - 1, x0 + 1);
                const wx = Math.max(0, Math.min(1, fx - x0));
                const i00 = (y0 * SW + x0) * 4, i10 = (y0 * SW + x1) * 4;
                const i01 = (y1 * SW + x0) * 4, i11 = (y1 * SW + x1) * 4;
                const w00 = (1 - wx) * (1 - wy), w10 = wx * (1 - wy), w01 = (1 - wx) * wy, w11 = wx * wy;
                const ti = (ty * W2 + tx) * 4;
                buf[ti] = sd[i00] * w00 + sd[i10] * w10 + sd[i01] * w01 + sd[i11] * w11;
                buf[ti + 1] = sd[i00 + 1] * w00 + sd[i10 + 1] * w10 + sd[i01 + 1] * w01 + sd[i11 + 1] * w11;
                buf[ti + 2] = sd[i00 + 2] * w00 + sd[i10 + 2] * w10 + sd[i01 + 2] * w01 + sd[i11 + 2] * w11;
                buf[ti + 3] = 255;
            }
        }
    });
    let img;
    if (typeof ctx.createImageData === 'function') {
        img = ctx.createImageData(W2, H2);
        if (img && img.data && img.data.set) img.data.set(buf);
    } else {
        img = { data: buf, width: W2, height: H2 };
    }
    ctx.putImageData(img, 0, 0);
    return drew > 0;
}

function buildSlotSheet(filePath, item, options) {
    const opts = options || {};
    const SLOT = opts.slotPx || TAG_SLOT_PX_HI;
    const GAP = 28;
    return new Promise(function (resolve, reject) {
        if (typeof wx.createOffscreenCanvas !== 'function') {
            reject({ errMsg: '当前微信版本不支持图片拼接，请升级微信' });
            return;
        }
        // 工作图尺寸已知时不再问一次 getImageInfo：真机上这个调用虽只几十毫秒，
        // 但它串在「拍照 → 出号」的热路径上，能省则省。
        const run = function (info) {
                try {
                    const coordW = coordSpaceOf(opts);
                    const k = info.width / coordW;
                    const pad = Math.round(Math.min(item.x1 - item.x0, item.y1 - item.y0) * 0.06);
                    let x0 = item.x0 * k - pad, x1 = item.x1 * k + pad;
                    let y0 = item.y0 * k - pad, y1 = item.y1 * k + pad;
                    if (x0 < 0) x0 = 0;
                    if (y0 < 0) y0 = 0;
                    if (x1 > info.width) x1 = info.width;
                    if (y1 > info.height) y1 = info.height;
                    const w = x1 - x0, h = y1 - y0;
                    if (!(w > 1 && h > 1)) { reject({ errMsg: '标签区域为空' }); return; }

                    const vertical = h >= w;
                    const longBase = Math.max(w, h);
                    // 槽宽：优先用检测到的 pitch，但它必须与标签实际长度自洽。
                    // pitch 偏小时（漏检一块、边缘被手指挡住、透视压缩），按 6×pitch 切只能覆盖标签的一部分，
                    // 后面几槽会切到重复位置或空白 —— 模型看到 6 格里有几格是同一块背景，
                    // 于是整条返回 ??????，界面就显示「字没看清」。此时改用 span/6 把 6 槽铺满整条。
                    let pitch = Math.max(4, (item.pitch || 0) * k || longBase / 6);
                    if (pitch * 6 < longBase * 0.78) pitch = longBase / 6;
                    const limit = vertical ? info.height : info.width;
                    const spanEnd = (vertical ? y1 : x1);
                    const tiles = [];
                    for (let i = 0; i < 6; i++) {
                        let a = (vertical ? y0 : x0) + i * pitch;
                        let b = a + pitch;
                        // 末槽最多多切 1/4 槽：再多就会把下一盘的字带进来拼成假编号
                        if (b > spanEnd + pitch * 0.25) b = Math.min(b, spanEnd + pitch * 0.25);
                        if (a < 0) { b -= a; a = 0; }
                        if (b > limit) b = limit;
                        if (b - a < 2) { tiles.push(null); continue; }
                        tiles.push(vertical
                            ? { sx: x0, sy: a, sw: w, sh: b - a }
                            : { sx: a, sy: y0, sw: b - a, sh: h });
                    }
                    const ok = tiles.filter(Boolean);
                    if (!ok.length) { reject({ errMsg: '没有可裁切的槽位' }); return; }

                    const maxLong = Math.max.apply(null, ok.map(function (t) { return Math.max(t.sw, t.sh); }));
                    const scale = SLOT / maxLong;
                    const colW = Math.max.apply(null, ok.map(function (t) { return Math.round(t.sw * scale); }));
                    const rowH = Math.max.apply(null, ok.map(function (t) { return Math.round(t.sh * scale); }));
                    const cw = 6 * (colW + GAP) + GAP;
                    const ch = rowH + GAP * 2;
                    let shrink = 1;
                    if (Math.max(cw, ch) > TAG_MAX_SIDE) shrink = TAG_MAX_SIDE / Math.max(cw, ch);
                    const W2 = Math.max(8, Math.round(cw * shrink));
                    const H2 = Math.max(8, Math.round(ch * shrink));

                    const canvas = wx.createOffscreenCanvas({ type: '2d', width: W2, height: H2 });
                    const ctx = canvas.getContext('2d');
                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(0, 0, W2, H2);
                    const finish = function () {
                        const chk = sheetHasContent(ctx, W2, H2);
                        if (!chk.ok) {
                            reject({ errMsg: '单盘拼版没有画上内容 mean=' + chk.mean + ' sd=' + chk.sd, code: 'BLANK' });
                            return;
                        }
                        wx.canvasToTempFilePath({
                            canvas: canvas,
                            fileType: 'jpg',
                            quality: 0.92,
                            success: function (res) {
                                resolve({ path: res.tempFilePath, width: W2, height: H2, slots: tiles.length, mean: chk.mean });
                            },
                            fail: reject,
                        });
                    };
                    // 快路：定位阶段已把整图解码成像素，直接用它拼版——不再读文件、不再解码一次。
                    // 要求 putImageData 可用：极老的基础库没有它，那就老老实实走 drawImage，
                    // 只是慢一点，功能不受影响。
                    const canPut = typeof ctx.putImageData === 'function' && typeof ctx.createImageData === 'function';
                    if (canPut && opts.pixels && opts.pixels.data && opts.pixels.width) {
                        putSheetPixels(ctx, W2, H2, opts.pixels, tiles, {
                            colW: colW, rowH: rowH, GAP: GAP, shrink: shrink, scale: scale,
                        });
                        finish();
                        return;
                    }
                    // 慢路（无像素可用时）：与 buildTagSheet 同理，必须用 image 对象，
                    // 不能把路径字符串交给 drawImage（部分安卓机型会静默不画）。
                    loadCanvasImage(canvas, info.path).then(function (img) {
                        tiles.forEach(function (t, i) {
                            if (!t) return;
                            const dx = Math.round((GAP + i * (colW + GAP)) * shrink);
                            const dy = Math.round(GAP * shrink);
                            ctx.drawImage(img, t.sx, t.sy, t.sw, t.sh, dx, dy,
                                Math.max(8, Math.round(t.sw * scale * shrink)),
                                Math.max(8, Math.round(t.sh * scale * shrink)));
                        });
                        finish();
                    }, reject);
                } catch (e) {
                    reject(e);
                }
        };
        if (opts.imgSize && opts.imgSize.width && opts.imgSize.height) {
            run({ width: opts.imgSize.width, height: opts.imgSize.height, path: filePath });
        } else {
            wx.getImageInfo({ src: filePath, success: run, fail: reject });
        }
    });
}

// 解析「序号: 编号」逐行输出。返回与输入行序一致的编号数组，未识别位保留 ?。
//
// 容错点：模型经常把 6 个数字写成「1 0 1 8 2 2」「1-0-1-8-2-2」「1018 22」，
// 旧实现只认连续的 6 位数字，这类写法会被整行丢掉 —— 表现就是「明明看到了编号却提示没读到」。
// 所以先把「两个数字之间的分隔符」挤掉，再匹配；只动数字之间的空白/短横，不影响序号和冒号。
function squeezeDigitGaps(line) {
    return String(line || '').replace(/([0-9?])[\s\-_.·|,，、]+(?=[0-9?])/g, '$1');
}

function parseTagLines(text) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    // 若整体是 JSON 数组（有些模型仍会这么回），先按数组取
    if (/^[[{]/.test(raw)) {
        try {
            const parsed = JSON.parse(raw);
            const arr = Array.isArray(parsed) ? parsed : (parsed && parsed.numbers);
            if (Array.isArray(arr) && arr.length) return arr.map(function (v) { return String(v); });
        } catch (e) {
            // 落到逐行解析
        }
    }
    const out = [];
    raw.split(/\r?\n/).forEach(function (line) {
        // 每行取第一段 6 位串（允许 ? 占位）
        const m = squeezeDigitGaps(line).match(/([0-9?]{6})(?![0-9?])/);
        if (m) out.push(m[1]);
    });
    if (out.length) return out;
    return squeezeDigitGaps(raw).match(/[0-9?]{6}/g) || [];
}

// 读一张拼版图，返回按行序的编号数组。
// 条数不足时把这张拆成小批重读（模型偶尔会把两条并成一条，拆开后更稳）。
async function readTagSheet(sheetPath, expected, options) {
    const opts = options || {};
    const ask = async function (kind, maxTokens) {
        const detail = await callModelWithCandidates(sheetPath, kind, {
            systemPrompt: SYSTEM_PROMPT,
            userText: TAG_PROMPT,
            detail: 'high',
            maxTokens: maxTokens,
            rotate: 0,       // 拼版已转正，绝不能再旋转
            accurate: kind === 'accurate',
            single: opts.single === true,
            budgetMs: opts.budgetMs || 0,
            timeoutMs: opts.timeoutMs || 0,
        });
        const list = parseTagLines(detail && (detail.answer || detail.thinking || ''));
        return { list: list, detail: detail };
    };
    let res = await ask('primary', 60 + expected * 18);
    // 快速模式（扫码枪）不做补读：补读要再等一整轮 5~9 秒，
    // 而扫码枪的正确交互是「读不出就让用户挪一下重扫」，不是替他多等十几秒。
    if (res.list.length < expected && !opts.accurate && !opts.single) {
        try {
            const better = await ask('accurate', 80 + expected * 20);
            if (better.list.length > res.list.length) res = better;
        } catch (e) {
            // 补读失败就用第一轮结果
        }
    }
    const list = res.list.slice(0, expected);
    return { list: list, got: res.list.length, detail: res.detail };
}

// 读一批标签：≤4 条直接送原图（原图直送此时最准），更多则拼版分批。
// items 需带 filled（该条实际露出几个色块，用于判断模型是否在猜）。
async function readTagNumbers(filePath, items, pitch, options) {
    const opts = options || {};
    const out = [];
    if (!items.length) return out;

    if (items.length === 1) {
        // ⓪ 本地字形比对（扫码枪通道，几十毫秒，不联网）
        //    数字是同一个字体印的：攒够本机模板后，6 位都能在这里直接定下来，
        //    不必再发一次请求（那一次要 1.3~2.5 秒，且同一张图可能给三种答案）。
        //    没把握时一律返回 ok=false —— 这一步绝不能「猜」，猜错会直接进台账。
        let local = null;
        if (opts.single && opts.pixels && opts.glyphLocal !== false) {
            const _tLocal = Date.now();
            try {
                local = glyphMatch.readTag(opts.pixels, items[0], items[0].rgbs);
            } catch (e) { local = null; }
            if (opts.timing) opts.timing.local = Date.now() - _tLocal;
            if (local) out.__local = local;
        }
        if (local && local.ok && !opts.alignmentAmbiguous && items[0].filled === 6 &&
            glyphMatch.isMature() && agreesWithColor(local.no, items[0].colors)) {
            out.push({
                index: items[0].index, no: local.no, source: 'glyph',
                filled: items[0].filled, colors: items[0].colors || [],
                glyphCheck: 'local', glyphCells: local.cells,
                colorCheck: 'local',
            });
            out.__sheetOk = false;   // 没有拼版，也没有模型往返
            return out;
        }
        if (opts.localOnly) return out;
        // 单盘：先走「按 6 槽切开横排」的专用版式。
        // 旧做法是整图直送——扫码枪拍到的画面里标签只占不到 10% 宽，压缩后每块只剩几十像素，
        // 6/9、1/7 这类同形字最容易混；按槽放大后每块 240px，字形成倍变清楚。
        // 拼版读不出（标签被手指挡了一角、反光过曝）再回退整图直送：整图有上下文，偶尔能救回来。
        try {
            const _tSheet = Date.now();
            const sheet = await buildSlotSheet(filePath, items[0], {
                coordWidth: opts.coordWidth || 1200,
                imgSize: opts.prepared || null,   // 已知工作图尺寸时跳过 getImageInfo
                pixels: opts.pixels || null,      // 复用定位阶段的像素：免一次文件读取 + 一次整图解码
            });
            if (opts.timing) opts.timing.sheet = Date.now() - _tSheet;
            // 拼版成功 = 后面不该再花一轮整图 OCR：标签只占画面一小块，整图必然更糊。
            out.__sheetOk = true;
            // 扫码枪（快速通道）：连同颜色一起读，用颜色序列判定「有没有被反着读」。
            // 这一步就是拦住 101822→228101 这类「数字全对、顺序全反」错误的地方。
            if (opts.single) {
                const _tModel = Date.now();
                const ans = await callModelWithCandidates(sheet.path, 'primary', {
                    systemPrompt: SLOT_SYSTEM,
                    userText: SLOT_PROMPT,
                    detail: 'high',
                    maxTokens: 96,
                    rotate: 0,          // 拼版已转正，绝不能再旋转
                    single: true,
                    budgetMs: opts.budgetMs || 0,
                    timeoutMs: opts.timeoutMs || 0,
                });
                if (opts.timing) opts.timing.model = Date.now() - _tModel;
                const parsed = parseSlotAnswer(ans && (ans.answer || ans.thinking || ''));
                const chk = colorAgreement(items[0].colors, parsed.colors);
                let no = String(parsed.no || '').replace(/\?/g, '');
                let colorCheck = 'none';
                let flipped = false;
                if (chk && chk.n >= 4) {
                    if (chk.rev >= chk.fwd + 2 && chk.rev >= 3) {
                        // 颜色明显是反的 → 数字也是反的，倒回来
                        no = no.split('').reverse().join('');
                        flipped = true;
                        colorCheck = 'flipped';
                    } else if (chk.fwd >= 3) {
                        colorCheck = 'ok';
                    } else {
                        colorCheck = 'weak';
                    }
                }
                if (/^\d{6}$/.test(no)) {
                    // 字形对账：模型读出的每一位，和本地模板比一次。
                    // 只把「本地很确定却和模型不一致」记为 dissent —— 本地没把握时保持沉默，
                    // 绝不因为本地「不确定」就把一次本来正确的读数标成可疑（那会让每盘都要人工核对）。
                    let glyphCheck = 'none';
                    let dissent = [];
                    let glyphNote = '';
                    let vf = null;
                    if (local) {
                        try { vf = glyphMatch.verify(no, local); } catch (e) { vf = null; }
                        if (vf && vf.checked) {
                            glyphCheck = vf.dissent.length ? 'dissent' : 'ok';
                            dissent = vf.dissent;
                            glyphNote = vf.note;
                        }
                    }
                    // 学习：只学「已经站得住的编号」。倒读过的、颜色对不上的都不学——
                    // 把错读写进模板库，等于把这个错误固化下来，以后每次都错。
                    if (!flipped && colorCheck === 'ok' && !dissent.length && opts.pixels) {
                        try { glyphMatch.learnTag(opts.pixels, items[0], items[0].rgbs, no); } catch (e) { }
                    }
                    out.push({
                        index: items[0].index, no: no, source: 'slot',
                        filled: items[0].filled, colors: items[0].colors || [],
                        colorCheck: colorCheck, flipped: flipped,
                        colorStats: chk ? (chk.fwd + '/' + chk.rev + ' of ' + chk.n) : '',
                        glyphCheck: glyphCheck, glyphDissent: dissent, glyphNote: glyphNote,
                        glyphCells: local ? local.cells : null,
                    });
                    return out;
                }
            }
            // 批量通道的单条情形：沿用原来的逐行读法（不要求颜色，避免改变批量行为）
            //
            // 扫码枪（opts.single）不能进这里：上面那一轮读的是**同一张拼版**，
            // 用另一种提示词再读一遍并不会看到新信息，实测这一轮几乎总也是 ??????，
            // 却要多等一整个模型往返（约 2 秒）。扫码枪要的是「读不出就换一帧」，
            // 不是「同一帧换个问法再问一次」。
            if (!opts.single) {
                const res = await readTagSheet(sheet.path, 1, opts);
                const no = String((res.list || [])[0] || '').replace(/\?/g, '');
                if (/^\d{6}$/.test(no)) {
                    out.push({
                        index: items[0].index, no: no, source: 'slot',
                        filled: items[0].filled, colors: items[0].colors || [],
                    });
                    return out;
                }
            }
        } catch (e) {
            // 拼版不可用（老微信没有离线画布）→ 直接走整图。
            // 但超时/断网不能当「拼版不可用」吞掉：吞了之后上层会以为「读不出」，
            // 于是又开一轮整图 OCR，把已经花掉的时间再翻一倍。
            const emsg = String((e && (e.message || e.errMsg)) || e);
            if (e && (e.code === 'TIMEOUT' || /TIMEOUT|超时|NETWORK|网络|abort/i.test(emsg))) throw e;
        }
        // 【2026-12-10 恢复】这里原来在快速模式下直接 return，等于把「整图直送」这条
        // 最早能用的通道彻底关掉了：拼版一旦失败（白图/切错/反光），结果必然是「什么都读不出」，
        // 而最初版本只有这条通道，虽然会读错位、但常常能出号。现在恢复为「有预算就试一次」，
        // 预算不足 3 秒才放弃，避免又变成「长时间没后续」。
        //
        // 扫码枪再收紧一层：拼版已经画好（__sheetOk）却读不出，就不要再整图直送。
        // 标签只占画面一小块，整图必然比 6 槽放大版更糊；实测这条路在这种情形下
        // 几乎不产出编号，却稳定多花一个模型往返（约 2 秒）。
        // 「拼版没做成」才走整图——那才是它真正能救的情形。
        if (opts.single && out.__sheetOk) return out;
        const leftMs = Number(opts.fallbackBudget) || 0;
        if (opts.single && leftMs < 3000) return out;
        try {
            out.__wholeTried = true;
            const detail = await callModelWithCandidates(filePath, 'primary', {
                systemPrompt: SYSTEM_PROMPT,
                userText: TAG_PROMPT,
                detail: 'high',
                maxTokens: 80 + items.length * 24,
                rotate: opts.rotate === undefined ? 0 : opts.rotate,
                prepared: opts.prepared || null,
                budgetMs: opts.single ? leftMs : (opts.budgetMs || 0),
                single: opts.single === true,
                // 必须把时限透传下去：否则挂住的请求会走默认 9s，兜底反而把「快」拖成「慢」
                timeoutMs: opts.timeoutMs || 0,
            });
            const list = parseTagLines(detail && (detail.answer || ''));
            items.forEach(function (it, i) {
                out.push({ index: it.index, no: list[i] || '', source: 'whole', filled: it.filled, colors: it.colors || [] });
            });
        } catch (e) {
            out.__wholeTried = true;
            // 超时/断网必须往外抛：界面要能区分「太慢/断网」和「字看不清」。
            // 吞掉之后用户只会得到一句模糊的「字没看清」，然后再等一轮 —— 这正是旧版的观感。
            const em = String((e && (e.message || e.errMsg)) || '');
            if (e && (e.code === 'TIMEOUT' || e.code === 'NETWORK' || /TIMEOUT|超时|网络|network/i.test(em))) throw e;
            // 其他失败（如画布不可用）不改写已有结论：拼版没读到就是没读到
            return out;
        }
        // 标记「整图已经试过了」：上层据此跳过第二次整图请求，
        // 否则一次失败要付两次模型时间（实测多 1.8~2 秒，正是「慢」的一部分）。
        out.__wholeTried = true;
        return out;
    }

    for (let i = 0; i < items.length; i += TAG_PER_SHEET) {
        const batch = items.slice(i, i + TAG_PER_SHEET);
        const sheet = await buildTagSheet(filePath, batch, {
            coordWidth: opts.coordWidth || 1200,
            pitch: pitch,
        });
        const res = await readTagSheet(sheet.path, batch.length, opts);
        batch.forEach(function (it, k) {
            out.push({ index: it.index, no: res.list[k] || '', source: 'sheet', filled: it.filled, colors: it.colors || [] });
        });
        if (typeof opts.onProgress === 'function') {
            opts.onProgress(Math.min(i + TAG_PER_SHEET, items.length), items.length);
        }
    }
    return out;
}

// 整排识别入口：slots 来自 sampleRowSlots，返回 [{index, no}]
async function recognizeRowStrips(filePath, slots, options) {
    const opts = options || {};
    const items = [];
    (slots || []).forEach(function (s, i) {
        if (!s.empty && s.x1 > s.x0 && s.y1 > s.y0) {
            items.push({ index: i, x0: s.x0, x1: s.x1, y0: s.y0, y1: s.y1 });
        }
    });
    if (!items.length) return { items: [], done: false, sheets: 0 };
    const sheets = [];
    for (let i = 0; i < items.length; i += STRIP_PER_SHEET) {
        sheets.push(items.slice(i, i + STRIP_PER_SHEET));
    }
    const out = [];
    let miss = 0;
    for (let si = 0; si < sheets.length; si++) {
        if (typeof opts.onProgress === 'function') opts.onProgress(si, sheets.length);
        const sheet = sheets[si];
        // 走「按 6 槽裁切 + 网格拼版 + 逐行读字」的新通道：
        // 旧的旋转竖堆版式会把标签转 90° 再按框裁，被遮挡的盘会被裁成 4 位，
        // 读出来是 4 位数又被 6 位规则整条丢弃，表现就是「这条通道永远读不到」。
        const built = await buildTagSheet(filePath, sheet, opts);
        const res = await readTagSheet(built.path, sheet.length, opts);
        sheet.forEach(function (it, k) {
            const no = res.list[k] || '';
            const ok = /^\d{6}$/.test(no);
            if (!ok) miss += 1;
            out.push({ index: it.index, no: ok ? no : '', raw: no });
        });
    }
    return { items: out, done: miss === 0, missed: miss, sheets: sheets.length };
}

// 按实际文件类型声明 MIME：相册里的 PNG/WebP/HEIC 若一律标成 jpeg，视觉模型可能直接判为无效图片
function imageMime(filePath) {
    const path = String(filePath || '').toLowerCase().split(/[?#]/)[0];
    if (/\.png$/.test(path)) return 'image/png';
    if (/\.webp$/.test(path)) return 'image/webp';
    if (/\.gif$/.test(path)) return 'image/gif';
    if (/\.heic$|\.heif$/.test(path)) return 'image/heic';
    return 'image/jpeg';
}

// 把图片临时路径转成 base64 data URL（供视觉模型读取）
function readImageAsBase64(filePath) {
    return new Promise(function (resolve, reject) {
        wx.getFileSystemManager().readFile({
            filePath: filePath,
            encoding: 'base64',
            success: function (res) {
                resolve('data:' + imageMime(filePath) + ';base64,' + res.data);
            },
            fail: reject,
        });
    });
}

// 拍照/从相册选图（只取图片）；兼容低版本基础库，保留原始 errMsg 供上层区分取消与权限拒绝
// 关键：取原图（sizeType: original）。微信的“压缩图”会先把图缩到 ~1280px，
// 数字只剩几个像素，后面的识别怎么调参数都救不回来。
function chooseImage(sourceType) {
    return new Promise(function (resolve, reject) {
        if (typeof wx.chooseMedia !== 'function') {
            wx.chooseImage({
                count: 1,
                sourceType: sourceType || ['camera', 'album'],
                sizeType: ['original'],
                success: function (res) {
                    const paths = res.tempFilePaths || [];
                    if (paths.length === 0) reject({ errMsg: '未选择图片' });
                    else resolve(paths[0]);
                },
                fail: reject,
            });
            return;
        }
        wx.chooseMedia({
            count: 1,
            mediaType: ['image'],
            sourceType: sourceType || ['camera', 'album'],
            sizeType: ['original'],
            success: function (res) {
                const files = res.tempFiles || [];
                if (files.length === 0) {
                    reject({ errMsg: '未选择图片' });
                    return;
                }
                resolve(files[0].tempFilePath);
            },
            fail: reject,
        });
    });
}

// 把底层错误转换成用户可读、可处理的分类错误
function normalizeError(error, stage) {
    const raw = error && (error.message || error.errMsg || error.msg || String(error)) || '';
    const text = typeof raw === 'string' ? raw : String(raw);
    if (/cancel/i.test(text)) return { code: 'CANCEL', message: '已取消', raw: text.slice(0, 200) };
    // 模型未对本应用开放（403）：这不是用户权限问题，提示换成「换个时间/手动输入」，别让人去开相机权限
    if (isModelDenied(error)) {
        return { code: 'MODEL_DENIED', message: '识别模型暂不可用，请稍后再试或手动输入', raw: text.slice(0, 200) };
    }
    if (/auth|permission|denied|scope|unauthorized/i.test(text)) {
        return { code: 'PERMISSION', message: '请允许使用相机/相册权限', raw: text.slice(0, 200) };
    }
    // 我们自己加的硬时限：以前会被归成「网络异常」，用户会以为是手机断网
    if ((error && error.code === 'TIMEOUT') || /^TIMEOUT$|ERR_TIMEOUT/.test(text)) {
        return { code: 'TIMEOUT', message: '识别超时，请重扫一次', raw: text.slice(0, 200) };
    }
    if (/429|rate.?limit|quota|限流|繁忙/i.test(text)) {
        return { code: 'RATE_LIMITED', message: '识别服务繁忙，请稍后再试', raw: text.slice(0, 200) };
    }
    // 本地读像素失败：以前会被丢进「识别失败」，看不出是图片没读进来
    if (/EMPTY_PIXELS|getImageData|createOffscreenCanvas|图片加载失败|无法读取图片/i.test(text)) {
        return { code: 'PIXELS', message: '读不到照片内容，请重拍或换一张原图', raw: text.slice(0, 200) };
    }
    if (/request:fail|network|timeout|ENET|ECONN|网络|超时/i.test(text)) {
        return { code: 'NETWORK', message: '网络异常，请检查网络后重试', raw: text.slice(0, 200) };
    }
    return { code: String(stage || 'ERROR').toUpperCase(), message: text.slice(0, 60) || '识别失败', raw: text.slice(0, 200) };
}

// 识别失败/未识别到编号时，给用户“精细重试 / 手动输入”两个明确选择，而不是笼统失败提示。
// 返回 true 表示用户选择用高精度模型再识别一次。
function askRetryRecognize(message) {
    return new Promise(function (resolve) {
        wx.showModal({
            title: '识别未成功',
            content: (message || '未找到 6 位编号') + '\n可选择精细识别重试，或直接手动输入。',
            confirmText: '精细重试',
            cancelText: '手动输入',
            success: function (res) { resolve(!!res.confirm); },
            fail: function () { resolve(false); },
        });
    });
}

// 识别成功后请用户核对：把识别到的编号显示出来，选“换方向重扫”则用相反旋转方向再识别一次。
// 解决竖排标签因拍摄朝向不同导致个别数字被读错（如 101822 读成 202822）的问题。
function confirmRecognized(found, detail) {
    return new Promise(function (resolve) {
        const shown = found.slice(0, 8).join('、') + (found.length > 8 ? ' 等' + found.length + '个' : '');
        wx.showModal({
            title: '请核对识别结果',
            content: '识别到 ' + found.length + ' 个编号：\n' + shown + '\n\n如有个别数字不对，可换方向重扫。',
            confirmText: '确认使用',
            cancelText: '换方向重扫',
            success: function (res) { resolve(!!res.confirm); },
            fail: function () { resolve(true); },
        });
    });
}

// 完整的“拍照/相册 → 转正识别 → 核对/换方向 → 失败分类提示 → 精细重试”流程，四个识别页面共用。
// onResult(found, detail) 在成功拿到编号时回调；返回 { found, detail, canceled, error }。
async function recognizeFlow(sourceType, onResult) {
    let filePath = null;
    wx.showLoading({ title: '识别中…', mask: true });
    try {
        filePath = await chooseImage(sourceType);
        let detail = await recognizeImageDetailed(filePath);
        let found = detail.numbers;
        if (found.length === 0) {
            wx.hideLoading();
            if (!await askRetryRecognize('照片中未找到 6 位编号')) return { found: [], canceled: false };
            wx.showLoading({ title: '精细识别中…', mask: true });
            detail = await recognizeImageDetailed(filePath, { accurate: true });
            found = detail.numbers;
        }
        wx.hideLoading();
        if (found.length === 0) {
            wx.showToast({ title: '仍未识别到，请手动输入', icon: 'none' });
            return { found: [], detail: detail };
        }
        // 核对：用户发现读错时可换一个旋转方向重扫（默认 -90°，切换为 +90°）
        if (!await confirmRecognized(found, detail)) {
            wx.showLoading({ title: '换方向识别中…', mask: true });
            try {
                const otherDir = detail.rotatedBy === -90 ? 90 : -90;
                detail = await recognizeImageDetailed(filePath, { rotate: otherDir });
                wx.hideLoading();
                found = detail.numbers;
                if (found.length === 0) {
                    wx.showToast({ title: '该方向未识别到，请用首次结果', icon: 'none' });
                    return { found: [], detail: detail };
                }
            } catch (e) {
                wx.hideLoading();
                wx.showToast({ title: '重扫失败，请用首次结果', icon: 'none' });
                return { found: [], detail: detail };
            }
        }
        if (typeof onResult === 'function') onResult(found, detail);
        return { found: found, detail: detail };
    } catch (error) {
        wx.hideLoading();
        const normalized = normalizeError(error, 'recognize');
        if (normalized.code === 'CANCEL') return { found: [], canceled: true };
        // 模型未开放（MODEL_DENIED）已经把候选模型都试过了，再点“精细重试”也不会变，直接提示原因
        if (filePath && normalized.code !== 'PERMISSION' && normalized.code !== 'MODEL_DENIED' && await askRetryRecognize(normalized.message)) {
            wx.showLoading({ title: '精细识别中…', mask: true });
            try {
                const detail = await recognizeImageDetailed(filePath, { accurate: true });
                wx.hideLoading();
                if (!detail.numbers.length) {
                    wx.showToast({ title: '仍未识别到，请手动输入', icon: 'none' });
                    return { found: [], detail: detail };
                }
                if (typeof onResult === 'function') onResult(detail.numbers, detail);
                return { found: detail.numbers, detail: detail };
            } catch (retryError) {
                wx.hideLoading();
                const retryNormalized = normalizeError(retryError, 'recognize');
                wx.showToast({ title: retryNormalized.message, icon: 'none' });
                return { found: [], error: retryNormalized };
            }
        }
        wx.showToast({ title: normalized.message, icon: 'none' });
        return { found: [], error: normalized };
    }
}

// 单次调用视觉模型；reasoning 模型可能把答案放在 reasoning_content 通道，需同时收集。
// 关键准确率优化：竖排标签的数字在照片里是横躺的，先旋转 90° 让数字正立再识别。
async function callModel(filePath, model, options) {
    const opts = options || {};
    // 已经准备好工作图（长边约 1600）就直接用，绝不再重编码一次。
    // 旧实现每调一次模型都要重新 compressImage（+ 视体积二次压缩），
    // 扫码枪一次识别要经历 2~3 轮，光重编码就 1 秒以上。
    const compressed = (opts.prepared && opts.prepared.path)
        ? opts.prepared.path
        : await compressImage(filePath, opts.maxWidth);
    let rotated = null;
    let rotatedBy = 0;
    // 默认逆时针 90° 转正（与实测一致）；rotate:0 可关闭。旋转失败自动回退原图。
    const wantRotate = opts.rotate === undefined ? -90 : Number(opts.rotate) || 0;
    if (wantRotate !== 0) {
        try {
            // 旋转时保持原分辨率（长边与压缩后一致），不放大小图，避免二次损失
            rotated = await rotateImage(compressed, wantRotate, opts.maxSide || 1920);
            rotatedBy = wantRotate;
        } catch (e) {
            rotated = null;
            rotatedBy = 0;
        }
    }
    let dataUrl;
    try {
        dataUrl = await readImageAsBase64(rotated || compressed);
    } catch (e) {
        // 旋转图读取失败时回退原图
        if (rotated) {
            rotated = null;
            rotatedBy = 0;
            dataUrl = await readImageAsBase64(compressed);
        } else {
            throw e;
        }
    }
    let answer = '';
    let thinking = '';
    let aborted = false;
    // 流式读必须能被打断：超时后继续 for-await 会让请求在后台跑到 60 秒，
    // 界面虽然已经提示失败，但下一个请求会和它抢带宽，越扫越慢。
    const consume = async function () {
        for await (const chunk of cloud.llm.chat.completions.create({
            model: model,
            messages: [
                { role: 'system', content: opts.systemPrompt || SYSTEM_PROMPT },
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: opts.userText || '请从左到右逐盒识别每张磁带标签上的 6 位编号，按 JSON 对象返回。' },
                        // 高清晰度模式：低清晰度会把图再缩小一轮，密集小字直接糊掉（实测丢位数），
                        // 宁可多等几秒也要保住位数，识别错比慢更麻烦
                        { type: 'image_url', image_url: { url: dataUrl, detail: opts.detail || 'high' } },
                    ],
                },
            ],
            stream: true,
            // 固定温度：同一张拼版图两次调用曾给出不同结果（一次 104376…，一次 144045/144049，
            // 还有一次带 ? ），这种抖动会让用户以为「识别不准」。temperature=0 后实测两次完全一致。
            temperature: opts.noTemperature ? undefined : 0,
            reasoning_effort: opts.accurate ? 'high' : 'low',
            max_completion_tokens: opts.maxTokens || 600,
        })) {
            if (aborted) break;
            const delta = chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
            if (!delta) continue;
            if (delta.content) answer += delta.content;
            if (delta.reasoning_content) thinking += delta.reasoning_content;
        }
    };
    const streamPromise = consume();
    streamPromise.catch(function () { /* 超时后迟到的失败不再冒泡 */ });
    await withTimeout(streamPromise, Number(opts.timeoutMs) || CALL_TIMEOUT, function () { aborted = true; });

    // 正常答案优先；content 为空时回退解析思考通道，避免“明明识别了却说未识别到”
    const parseText = answer.trim() ? answer : thinking;
    let raw = [];
    let seen = null;
    let confidence = '';
    try {
        let cleaned = parseText.trim();
        const first = cleaned.indexOf('{');
        const firstArr = cleaned.indexOf('[');
        let start = -1;
        if (first >= 0 && (firstArr < 0 || first < firstArr)) start = first;
        else if (firstArr >= 0) start = firstArr;
        if (start >= 0) cleaned = cleaned.slice(start);
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed)) {
            raw = parsed.map(String);
        } else if (parsed && Array.isArray(parsed.numbers)) {
            raw = parsed.numbers.map(String);
            if (typeof parsed.seen === 'number') seen = parsed.seen;
            if (typeof parsed.confidence === 'string') confidence = parsed.confidence;
        }
    } catch (e) {
        // 回退到正则
    }
    if (raw.length === 0) raw = extractNumbersRaw(parseText);

    const salvaged = normalizeDigitRuns(raw);
    const valid = salvaged.numbers;
    const repaired = salvaged.repaired;
    const countMap = {};
    for (let i = 0; i < valid.length; i++) countMap[valid[i]] = (countMap[valid[i]] || 0) + 1;
    const duplicates = [];
    for (const no in countMap) {
        if (countMap[no] > 1) duplicates.push({ no: no, times: countMap[no] });
    }
    if (seen == null) seen = valid.length;

    return {
        numbers: unique(valid),
        raw: valid,
        duplicates: duplicates,
        seen: seen,
        confidence: confidence,
        repaired: repaired,
        accurate: !!opts.accurate,
        rotatedBy: rotatedBy,
        answer: answer,
        thinking: thinking,
    };
}

// 识别入口（正常 / 精细两种模式都走这里）：
//   ① 先用本地通道：定位每一盘标签 → 读色块 → 序列约束求解（不依赖网络、不受拍摄朝向影响）
//   ② 本地通道判不出（单盘特写、标签不是彩色、结果不像真实货架）→ 退回视觉模型 OCR
//   ③ 精细模式在此之上换更强的模型候选、并允许换方向重试
// 返回对象增加 source（grid / ocr）与 items（逐盘不确定度），供界面提示「哪几盘要核对」。
// 把「读字形通道」的逐条结果整理成与旧结构兼容的 detail。
// 判定口径：
//   confident —— 读到完整 6 位，且该条 6 块都露出来了
//   suspect   —— 位数不全、与前一条不连续、编号重复、只露出部分色块
// 宁可标「需核对」也不假装读全：不完整就是不完整。
function buildFromGlyph(read, grid) {
    const items = [];
    const numbers = [];
    (read || []).forEach(function (r) {
        const raw0 = String(r.no == null ? '' : r.no).replace(/[^0-9?]/g, '').slice(0, 6);
        // 先用颜色候选集对账，再判合法
        const rec = reconcileWithColor(raw0, r.colors);
        const raw = rec.no;
        const ok = /^\d{6}$/.test(raw);
        const no = ok ? raw : '';
        const filled = r.filled || 0;
        const gl = grid && grid.labels ? grid.labels[r.index] : null;
        const box = gl ? (gl.span || gl.box || null) : null;
        if (ok && numbers.indexOf(no) === -1) numbers.push(no);
        let note = '';
        if (rec.fixes.length) {
            const f = rec.fixes[0];
            note = '第 ' + (f.pos + 1) + ' 位是' + f.color + '色，按颜色由 ' + f.from + ' 改为 ' + f.to;
        } else if (rec.conflicts.length) {
            const c = rec.conflicts[0];
            note = '第 ' + (c.pos + 1) + ' 位' + c.color + '色少见 ' + c.read + '，请核对';
        }
        // 颜色校验判定「整条是反着读的」时，把这件事明确告诉用户：
        // 这类错误如果不说，用户只会觉得「同一盘每次读出来都不一样」。
        if (r.flipped && !note) note = '这一帧是从下往上读的，已按颜色顺序倒回';
        // 字形对账：本地模板「很确定」却和读数不一致 —— 这类分歧必须让人看见。
        // 只标「需核对」，不改写数字：本地模板可能是刚学来的、也可能被上一次错读污染，
        // 谁对谁错交给现场那一秒的判断，比程序自作聪明安全。
        const dis = (r.glyphDissent || []);
        if (dis.length && !note) note = r.glyphNote || ('第 ' + dis.map(function (i) { return i + 1; }).join('/') + ' 位本地字形与读数不一致');
        if (r.source === 'glyph' && !note) note = '本地字形直读（未联网）';
        items.push({
            no: no,
            raw: raw,
            filled: filled,
            unsure: rec.conflicts.length,
            inferred: false,
            confident: ok && filled >= 5 && !rec.conflicts.length && dis.length === 0,
            // filled 是「颜色采样」的结果，不是物理上的可见块数：块缝、反光、JPEG 噪声、
            // 淡粉色块都会让某一槽采空。实测一张 6 块完整的室内手持照（101822）算出 filled=5，
            // 按 <6 判可疑会把正确结果全标成「需核对」，等于白扫。只有 ≤4 才是真的缺位。
            suspect: !ok || filled < 5 || rec.conflicts.length > 0 || dis.length > 0,
            note: note,
            corrected: rec.fixes.length > 0,
            colors: r.colors || [],
            box: box,
            source: r.source || '',
            colorCheck: r.colorCheck || '',
            flipped: !!r.flipped,
            colorStats: r.colorStats || '',
            glyphCheck: r.glyphCheck || '',
            glyphDissent: dis,
            glyphCells: r.glyphCells || null,
        });
    });

    // 这里**不再**用「相邻编号应当连续」去判定对错。
    // 实测磁带柜里的编号并不连续（同一批里有 104376/104377/104378，紧接着就是 104405/104409），
    // 按连续性打标记会把一整排正确结果全标成「需核对」；更糟的是会诱导算法去「凑连续」，
    // 把读对的位改错。连续性只在下面「重复编号」这一条上保留——同号出现两次至少错一个。

    // 同一编号出现两次，至少有一条读错
    const seenMap = {};
    items.forEach(function (it) {
        if (it.no) seenMap[it.no] = (seenMap[it.no] || 0) + 1;
    });
    items.forEach(function (it) {
        if (it.no && seenMap[it.no] > 1) {
            it.suspect = true;
            it.note = it.note || '编号重复';
        }
    });

    // 只露出「4 块及以下」的：明确标出露了几块，别让用户以为读全了。
    // 5 块不提示：颜色采样在块缝/淡色块上经常少算一块，但 6 位编号仍可能是对的
    // （实测 101822 那张 6 块完整、采出 5 块，读出来完全正确）。
    items.forEach(function (it) {
        if (it.filled && it.filled < 5) {
            it.suspect = true;
            it.note = '只露出 ' + it.filled + ' 块色块，编号可能有误';
        }
    });

    const needReview = items.filter(function (x) { return !x.confident || x.suspect; }).length;
    return {
        numbers: numbers,
        raw: items.map(function (x) { return x.raw; }).filter(Boolean),
        duplicates: Object.keys(seenMap).filter(function (k) { return seenMap[k] > 1; })
            .map(function (k) { return { no: k, times: seenMap[k] }; }),
        seen: items.length,
        confidence: needReview === 0 ? 'high' : (needReview <= Math.ceil(items.length * 0.3) ? 'medium' : 'low'),
        accurate: false,
        rotatedBy: 0,
        answer: '',
        thinking: '',
        repaired: [],
        source: 'glyph',
        grid: grid,
        items: items,
        needReview: needReview,
        localOnly: false,
    };
}

async function recognizeImageDetailed(filePath, options) {
    const opts = options || {};
    const log = recLog.start({ accurate: !!opts.accurate, rotate: opts.rotate });
    // 各阶段耗时（毫秒）：locate=定位 / sheet=拼版 / model=读字模型 / ocr=整图兜底 / total=总
    const timing = {};
    log.timing = timing;
    log.t0 = Date.now();
    const localOnly = opts.localOnly === true;
    const fast = opts.fast === true || localOnly;
    const startedAt = Date.now();
    // 总预算可以由调用方收紧（扫码枪补拍时要把剩余时间传进来），但不能超过 FAST_BUDGET。
    // 没有这一条，三次自动补拍最坏会累加到 36 秒——「慢」就是这么回来的。
    const budget = fast
        ? (Number(opts.budgetMs) > 0 ? Math.min(FAST_BUDGET, Number(opts.budgetMs)) : FAST_BUDGET)
        : 0;
    const remain = function () {
        return fast ? Math.max(0, budget - (Date.now() - startedAt)) : 0;
    };

    // ⓪ 一次解码就够：把相机原图（常见 4000×3000）先压到长边 1600 作为工作图，
    //    后面的定位、拼版、送模型全部用它。旧链路对同一张原图解码 4 次、重编码 2~3 次，
    //    单是这一步就要 1.5~3 秒，且全在串行的热路径上。
    //    只在 fast（扫码枪）模式启用：批量照（整柜 19 盘）每块色块本来就只有几十像素，
    //    压到 1600 会把字形一起压糊，那边必须保留原图裁切的精度。
    let work = null;
    if (fast && !localOnly) {
        try {
            work = await fastImage.prepare(filePath, { maxSide: opts.workSide || fastImage.WORK_SIDE });
        } catch (e) {
            work = null;
        }
    }
    const srcPath = (work && work.path) || filePath;
    recLog.step(log, 'prep', {
        ms: work ? work.ms : -1,
        scaled: !!(work && work.scaled),
        size: work ? (work.width + 'x' + work.height) : '-',
        bytes: work ? work.bytes : 0,
    });

    // ① 本地定位（只求几何，不再把颜色当编号来源）
    // 色块颜色不编码数字：同一个绿色块上印过 2 也印过 7。
    // 颜色只剩两个用途：① 定位每条标签、量出 6 个色块的精确范围；② 对读到的字做一次保守对账。
    let tagGeom = [];      // 供读字形通道使用的几何 [{index,x0,y0,x1,y1,pitch,filled,colors}]
    let gridInfo = null;   // 定位结果（诊断 + 颜色对账用）
    let weakGlyph = null;  // 读字形通道只读到 ?/位数不足时的结果
    let gridPixels = null; // 定位阶段已解码的像素（拼版复用，免一次整图解码）
    let read = null;       // 读字形通道原始结果（带 __wholeTried 标记，避免整图被读两遍）
    if (opts.noGrid !== true && opts.rotate === undefined) {
        try {
            // returnPixels: 只给扫码枪走。定位在 loadPixels 里已经把整图解码成 RGBA，
            // 拼版直接用它裁剪，就不再读第二次文件、解码第二次同一张照片。
            const locateStarted = Date.now();
            const grid = await photoRecognizer.recognizePhoto(srcPath, {
                coordWidth: opts.gridWidth || 1200,
                returnPixels: fast === true,
                preferLocalPath: fast,
            });
            // 原始像素只在本次识别中复用，别随 grid 返回给持久化诊断。
            const { pixels, ...geometry } = grid;
            gridInfo = geometry;
            gridPixels = pixels || null;
            timing.locate = Date.now() - locateStarted;
            tagGeom = (grid.labels || []).map(function (l, i) {
                // 用 span（6 个色块的精确范围）而不是 box：box 常常只框到 4~5 块，
                // 按 box 裁会把第 6 位裁掉，读出来 5 位数又被 6 位规则丢弃（这就是「只识别到一个」）。
                const g = l.span || l.box || {};
                const bx = l.box || {};
                return {
                    index: i,
                    x0: g.x0 || 0, y0: g.y0 || 0, x1: g.x1 || 0, y1: g.y1 || 0,
                    // 检测框长边（标签实际可见长度）：tail=false 时裁切以它为上限
                    len: Math.max((bx.x1 || 0) - (bx.x0 || 0), (bx.y1 || 0) - (bx.y0 || 0)),
                    pitch: l.pitch || 0,
                    filled: l.filled || 0,
                    colors: l.colors || [],
                    // 每槽块平均色：本地字形比对用它定位色块矩形（见 glyph-match.js）
                    rgbs: l.rgbs || [],
                    // false = 标签下沿确实被挡住：裁切只能到本条长度，否则会把下一盘的字切进来
                    tail: l.tail !== false,
                    row: l.row || 0,
                };
            }).filter(function (g) { return g.x1 > g.x0 && g.y1 > g.y0; });
            recLog.step(log, 'grid', {
                total: grid.total, rows: grid.rows,
                pitch: Math.round(grid.pitch || 0),
                filled: tagGeom.map(function (g) { return g.filled; }).join(','),
            });
        } catch (e) {
            recLog.step(log, 'grid-error', { message: String((e && (e.message || e.errMsg)) || e).slice(0, 120) });
        }
    }

    // ② 读字形通道（主判定）
    // 把每条标签按 6 槽裁出来、等比放大、拼版，让模型直接读方块上的字——
    // 这是唯一符合数据本质的做法（数字是印上去的字形，不是颜色编码）。
    // 裁剪基准必须用「定位时那张图的真实像素宽度」（gridInfo.width），不能用请求的目标宽度：
    // 图片比目标窄时 loadPixels 不缩放，两者会差一个 0.6~0.8 的系数，裁切就整块跑偏。
    const coordW = (gridInfo && gridInfo.width) || opts.gridWidth || 1200;
    let alignmentAmbiguous = false;
    if (fast && opts.glyph !== false && gridPixels && tagGeom.length <= 1 && glyphMatch.isMature()) {
        const alignStarted = Date.now();
        try {
            const aligned = readAlignedLabel(gridPixels, agreesWithColor);
            alignmentAmbiguous = aligned.ambiguous;
            timing.align = Date.now() - alignStarted;
            if (aligned.value) {
                const { result, colors, horizontal, skew } = aligned.value;
                const detail = buildFromGlyph([{
                    index: 0, no: result.no, source: 'glyph', filled: 6, colors,
                    glyphCheck: 'local', glyphCells: result.cells, colorCheck: 'local',
                }], gridInfo);
                recLog.step(log, 'single-alignment', { horizontal, skew });
                recLog.finish(log, detail);
                return detail;
            }
        } catch (e) {
            recLog.step(log, 'single-alignment-error', { message: String(e && e.message || e).slice(0, 100) });
        }
        timing.align = Date.now() - alignStarted;
    }
    if (tagGeom.length && (!localOnly || tagGeom.length === 1) && opts.glyph !== false && opts.rotate === undefined) {
        try {
            read = await readTagNumbers(srcPath, tagGeom, gridInfo && gridInfo.pitch, {
                timing: timing,             // 拼版/模型耗时写进同一个容器
                coordWidth: coordW,
                accurate: !!opts.accurate,
                onProgress: opts.onProgress,
                prepared: work || null,     // 工作图尺寸，拼版时免一次 getImageInfo
                single: fast,               // 快速模式：不补读、不换模型（但保留一次整图兜底）
                localOnly: localOnly,
                alignmentAmbiguous: alignmentAmbiguous,
                pixels: gridPixels,         // 复用定位阶段的像素，拼版不再解码整图
                budgetMs: fast ? Math.max(2500, remain()) : 0,
                // 拼版失败后留给「整图兜底」的预算。少于 3 秒就不试，避免拖成「长时间没后续」。
                fallbackBudget: fast ? remain() : 0,
                timeoutMs: opts.timeoutMs || 0,
            });
            const detail = buildFromGlyph(read, gridInfo);
            recLog.step(log, 'glyph', {
                detected: tagGeom.length,
                read: detail.numbers.length,
                mode: tagGeom.length > 4 ? 'sheet' : 'whole',
                sample: detail.items.slice(0, 6).map(function (x) { return x.raw || x.no || '-'; }),
            });
            if (detail.numbers.length) {
                recLog.finish(log, detail);
                return detail;
            }
            if (localOnly) {
                recLog.finish(log, detail);
                return detail;
            }
            // 拼版已经画好、字也送去读过了（read.__sheetOk），模型仍读不出：
            // 这一盘就到此为止。整图直送在这里帮不上忙——标签只占画面一小块，
            // 整图必然比 6 槽放大版更糊，却要再花 2 秒。等用户/自动补拍换一帧更划算。
            if (fast && read && read.__sheetOk) {
                recLog.step(log, 'fast-sheet-empty', { left: Math.round(remain()) });
                recLog.finish(log, detail);
                return detail;
            }
            // 【2026-12-10 恢复】拼版没做成（白图 / 无 createImage / 切不出槽）时，
            // 只要还剩 4 秒预算，就继续走一次整图直送——那正是最初版本唯一的通道。
            if (fast && remain() < 4000) {
                recLog.step(log, 'fast-glyph-empty', { left: Math.round(remain()) });
                recLog.finish(log, detail);
                return detail;
            }
            // 一个完整编号都没读出来（全是 ? 或位数不足）：留作兜底，继续往下试
            weakGlyph = detail;
        } catch (e) {
            recLog.step(log, 'glyph-error', {
                message: String((e && (e.message || e.errMsg)) || e).slice(0, 140),
            });
            // 快速模式下这一轮已经超时：直接告诉用户「太慢」，不要再用整图 OCR 续命
            if (fast && (e && (e.code === 'TIMEOUT' || /TIMEOUT|超时/.test(String(e.message || e.errMsg))))) {
                recLog.finish(log, { numbers: [] });
                throw normalizeError(e, 'recognize');
            }
            if (fast) {
                // 【2026-12-10】拼版失败（白图 BLANK / 老微信没 createImage / 画布不可用）
                // 不等于这盘读不出：只要预算够就继续走整图直送，别把画布问题当成识别结论。
                if (remain() < 4000) {
                    const empty = weakGlyph || { numbers: [], items: [], seen: 0, source: 'glyph' };
                    recLog.finish(log, empty);
                    return empty;
                }
                recLog.step(log, 'glyph-error-fallback', { left: Math.round(remain()) });
            }
        }
    }

    if (localOnly) {
        const empty = { numbers: [], items: [], seen: tagGeom.length };
        recLog.finish(log, empty);
        return empty;
    }

    // 快速模式 + 高清图里根本没定位到标签：预算够就走一次整图直送，预算不够才立刻失败。    // 【2026-12-10 修正】原来这里无条件早退。但「本地定位不到」经常是定位算法的问题
    // （低对比度、反光、标签占画面太小），而模型看整图仍可能读出来——最初版本就是整图直送。
    // 把它无条件关掉，等于让「定位器的短板」直接变成「一个字都读不出」。
    if (fast && !tagGeom.length && opts.wholeOcr !== true && remain() < 4000) {
        const empty = {
            numbers: [], items: [], seen: 0, source: 'glyph',
            note: '没在照片里定位到标签，靠近一点重扫',
        };
        recLog.step(log, 'fast-empty', { reason: 'no-tag' });
        recLog.finish(log, empty);
        return empty;
    }

    // ③ 视觉模型整图 OCR 通道（最后兜底）
    // 但读字通道内部已经试过整图（拼版失败时）就直接收工：同一张图读两遍只是多花 2 秒。
    if (fast && read && read.__wholeTried) {
        const empty = { numbers: [], items: [], seen: 0, source: 'whole', note: '拼版和整图都没读出编号，靠近一点、擦净标签再扫' };
        recLog.step(log, 'fast-empty', { reason: 'whole-tried' });
        recLog.finish(log, empty);
        return empty;
    }
    // 兜底只用「读字形通道读到的那部分」，不再回退到「颜色→数字」的结果：
    // 颜色解码错得很离谱（实测把 104376 读成 105935），把它交给用户比说没读到更糟。
    function pickFallback() {
        if (weakGlyph && weakGlyph.numbers && weakGlyph.numbers.length) return weakGlyph;
        if (weakGlyph && weakGlyph.items && weakGlyph.items.length) return weakGlyph;
        return null;
    }

    let detail = null;
    try {
        // 快速模式：整图 OCR 也只用工作图、不旋转（相机拍的就是正的），
        // 并把剩余预算交下去，绝不在这里再开第二轮「换更强模型」。
        const ocrOpts = Object.assign({}, opts, {
            prepared: work || null,
            rotate: fast ? 0 : opts.rotate,
            single: fast || opts.single === true,
            budgetMs: fast ? Math.max(2000, remain()) : (opts.budgetMs || 0),
        });
        const _tOcr = Date.now();
        detail = await callModelWithCandidates(srcPath, opts.accurate ? 'accurate' : 'primary', ocrOpts);
        if (timing) timing.ocr = Date.now() - _tOcr;
        detail.source = 'ocr';
        if (!detail.numbers || !detail.numbers.length) {
            // 模型没读出东西：交付本地已读到的结果并提示核对，而不是报「未识别」
            const fb = pickFallback();
            if (fb) {
                recLog.step(log, 'local-fallback', { source: fb.source, numbers: fb.numbers.length });
                recLog.finish(log, fb);
                return fb;
            }
            // 连整图都没读出来：给一句能照做的原因，别让页面只剩「字没看清」
            if (fast && !tagGeom.length && !detail.note) {
                detail.note = '整张照片里也没读出编号，靠近一点、擦净标签或换个角度再扫';
            }
        }
        recLog.step(log, 'ocr', {
            model: detail.model, got: (detail.numbers || []).length,
            answer: String(detail.answer || '').slice(0, 200),
        });
        recLog.finish(log, detail);
        return detail;
    } catch (error) {
        const normalized = normalizeError(error, 'recognize');
        recLog.step(log, 'ocr-error', { code: normalized.code, message: normalized.message });
        // 本地已读到的优先于「什么都没有」：让用户看到编号并去核对
        const fb = pickFallback();
        if (fb) {
            recLog.step(log, 'local-fallback', { source: fb.source, numbers: fb.numbers.length, ocrError: normalized.code });
            recLog.finish(log, fb);
            return fb;
        }
        if (fast || opts.noRetry || opts.accurate || normalized.code === 'CANCEL' || normalized.code === 'PERMISSION') {
            recLog.finish(log, { numbers: [] });
            throw normalized;
        }
        try {
            const retried = await callModelWithCandidates(srcPath, 'accurate', Object.assign({}, opts, {
                accurate: true, noRetry: true, prepared: work || null, rotate: opts.rotate,
            }));
            retried.retried = true;
            retried.retryReason = normalized.code;
            retried.source = 'ocr';
            recLog.finish(log, retried);
            return retried;
        } catch (retryError) {
            recLog.finish(log, { numbers: [] });
            throw normalizeError(retryError, 'recognize');
        }
    }
}

// 兼容原有调用：返回去重后的编号数组
async function recognizeImage(filePath, options) {
    const result = await recognizeImageDetailed(filePath, options);
    return result.numbers;
}

// ---------- 颜色判读接入 ----------
// 优先用颜色判读：已完成标定（映射表非空）时，读色块还原编号，稳定且不受朝向/限流影响。
// 结果完整时直接用；若颜色判读不可用（未标定/读不到色块），自动回退到大模型流程。
let colorApi = null;
try {
    colorApi = require('./color-recognizer');
} catch (e) {
    colorApi = null;
}

// 判断当前是否已具备颜色判读条件
function hasColorMapping() {
    if (!colorApi || typeof colorApi.getColorMapInfo !== 'function') return false;
    try {
        return colorApi.getColorMapInfo().learnedCount > 0;
    } catch (e) {
        return false;
    }
}

// 颜色判读流程：拍照 → 转正 → 采样色块 → 查映射还原编号 → 用户核对。
// onResult(found, detail) 成功回调。返回 { found, usedColor, detail, canceled, error, fallback }。
// fallback=true 表示颜色判读失败、调用方应改用 recognizeFlow。
async function recognizeFlowByColor(sourceType, onResult, options) {
    if (!hasColorMapping()) {
        return { found: [], usedColor: false, fallback: true, error: { code: 'NO_COLOR_MAP', message: '尚未标定颜色' } };
    }
    let filePath = null;
    wx.showLoading({ title: '颜色识别中…', mask: true });
    try {
        filePath = await chooseImage(sourceType);
        const rotate = options && options.rotate !== undefined ? options.rotate : -90;
        let samplePath = filePath;
        try {
            samplePath = await rotateImage(filePath, rotate, 1200);
        } catch (e) {
            // 旋转失败用原图
        }
        const result = await colorApi.recognizeByColor(samplePath, options);
        wx.hideLoading();
        if (!result.numbers.length) {
            // 颜色判读没得到完整编号 → 回退大模型
            return { found: [], usedColor: false, fallback: true, detail: result };
        }
        const detail = { source: 'color', colors: result.details, learnedCount: result.learnedCount };
        // 用户核对
        const shown = result.numbers.slice(0, 8).join('、') + (result.numbers.length > 8 ? ' 等' + result.numbers.length + '个' : '');
        const ok = await new Promise(function (resolve) {
            wx.showModal({
                title: '颜色识别结果（请核对）',
                content: '识别到 ' + result.numbers.length + ' 个编号：\n' + shown + '\n\n如有错误可重新拍照，或到「颜色标定」补充标定。',
                confirmText: '确认使用',
                cancelText: '取消',
                success: function (res) { resolve(!!res.confirm); },
                fail: function () { resolve(false); },
            });
        });
        if (!ok) return { found: [], usedColor: true, detail: detail, canceled: true };
        if (typeof onResult === 'function') onResult(result.numbers, detail);
        return { found: result.numbers, usedColor: true, detail: detail };
    } catch (error) {
        wx.hideLoading();
        const normalized = normalizeError(error, 'color');
        if (normalized.code === 'CANCEL') return { found: [], usedColor: false, canceled: true };
        // 颜色判读异常 → 回退大模型
        return { found: [], usedColor: false, fallback: true, error: normalized };
    }
}

// 统一识别入口：优先颜色判读，失败/未标定则自动回退大模型流程。
// 四个识别页面都调用它，避免各自重复判断。
// onResult(found, detail) 在拿到编号时回调；返回流程结果对象。
async function recognizeAuto(sourceType, onResult, options) {
    if (hasColorMapping()) {
        const colorResult = await recognizeFlowByColor(sourceType, onResult, options);
        if (!colorResult.fallback) return colorResult;
        // 用户在颜色识别里主动取消，不要再弹大模型流程
        if (colorResult.canceled) return colorResult;
    }
    return recognizeFlow(sourceType, onResult, options);
}

// ---------- 单盒连拍：一盒一张，多盒批量录入 ----------
// 一张照片里并排多盒时，每个数字只占几十个像素，实测几乎读不对；
// 改成一盒一张（正对拍摄），数字占满画面，准确率大幅提升，再靠“顺序是否连续”做二次校验。
function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// 多选图片（相册一次最多 9 张）
function chooseImages(count, sourceType) {
    return new Promise(function (resolve, reject) {
        const max = Math.min(count || 9, 9);
        if (typeof wx.chooseMedia !== 'function') {
            wx.chooseImage({
                count: max,
                sourceType: sourceType || ['album'],
                sizeType: ['original'],
                success: function (res) { resolve(res.tempFilePaths || []); },
                fail: reject,
            });
            return;
        }
        wx.chooseMedia({
            count: max,
            mediaType: ['image'],
            sourceType: sourceType || ['album'],
            sizeType: ['original'],
            success: function (res) {
                resolve((res.tempFiles || []).map(function (f) { return f.tempFilePath; }));
            },
            fail: reject,
        });
    });
}

// 识别单盒照片：先用默认方向读；读不到或模型自报把握低时，换方向/换高精度模型再试。
// 返回单次识别明细 { numbers, confidence, rotatedBy, ... }。
async function recognizeSingleBox(filePath, options) {
    const opts = options || {};
    if (opts.rotate === undefined && glyphMatch.isMature()) {
        try {
            const local = await withTimeout(
                recognizeImageDetailed(filePath, { localOnly: true }),
                SINGLE_BOX_LOCAL_TIMEOUT
            );
            if (local.numbers.length) return local;
        } catch (e) { /* 本地读图超时或失败，沿用原有云端流程。 */ }
    }
    const firstAngle = opts.rotate === undefined ? -90 : (Number(opts.rotate) || 0);
    const angles = [firstAngle];
    [-90, 90, 0].forEach(function (a) { if (angles.indexOf(a) === -1) angles.push(a); });

    let last = { numbers: [], confidence: '', rotatedBy: 0 };
    for (let i = 0; i < angles.length; i++) {
        try {
            const detail = await callModelWithCandidates(filePath, i === 0 ? 'primary' : 'accurate', {
                systemPrompt: SINGLE_BOX_PROMPT,
                userText: '这张照片只有 1 盘磁带，请只读出它的 6 位编号，按 JSON 返回。',
                detail: 'high',
                // 单盒画面里标签占一大块，1280 已足够（每位数仍有一百多像素），还能省一半上传与推理时间
                maxWidth: 1280,
                maxSide: 1280,
                maxTokens: 200,
                rotate: angles[i],
                accurate: i > 0,
            });
            last = detail;
            if (detail.numbers.length > 0 && detail.confidence !== 'low') return detail;
        } catch (e) {
            const normalized = normalizeError(e, 'recognize');
            if (normalized.code === 'CANCEL' || normalized.code === 'PERMISSION') throw normalized;
            // 单张失败不打断整批：记为未识别，后面手工补
            if (!last.numbers.length) last.error = normalized.message;
        }
    }
    return last;
}

// 顺序校验：相邻两盘编号应递增 1（柜内一格一盒）。
// 不连续不一定是错（可能有空位），但“倒退”或“相同”几乎肯定是读错，给出提示让用户核对。
function checkSequence(items) {
    let lastNo = ''; // 上一个“成功识别到”的编号，中间有未识别也不打断比较
    for (let i = 0; i < items.length; i++) {
        const cur = items[i];
        if (!cur.no) {
            cur.note = cur.error || '未识别到，请手动补';
            cur.warn = true;
            continue;
        }
        if (!lastNo) {
            cur.note = cur.confidence === 'low' ? '把握较低，请核对' : '起始编号';
            cur.warn = cur.confidence === 'low';
            lastNo = cur.no;
            continue;
        }
        const diff = parseInt(cur.no, 10) - parseInt(lastNo, 10);
        const behind = i > 0 && !items[i - 1].no ? '（跳过未识别的一张）' : '';
        if (diff === 1) {
            cur.note = '连续' + behind;
            cur.warn = false;
        } else if (diff === 0) {
            cur.note = '与上一盘重复' + behind;
            cur.warn = true;
        } else if (diff > 1) {
            cur.note = '与上一盘 ' + lastNo + ' 相差 +' + diff + (diff <= 3 ? '（可能隔了空位）' : '，跨度较大请核对');
            cur.warn = diff > 3;
        } else {
            cur.note = '比上一盘 ' + lastNo + ' 小，疑似读错';
            cur.warn = true;
        }
        if (cur.confidence === 'low') {
            cur.note += '｜把握较低';
            cur.warn = true;
        }
        lastNo = cur.no;
    }
    // 颜色校验结论（由调用方写入 verifyNote）拼在顺序结论后面，两类信息都不丢
    for (let i = 0; i < items.length; i++) {
        if (items[i].verifyNote) items[i].note = items[i].note + '｜' + items[i].verifyNote;
    }
    return items;
}

// 批量识别多张单盒照片：串行识别（避免并发触发限流），每张完成即回调进度。
// onProgress(当前序号, 总数, 已得结果) ；返回带校验提示的数组。
async function recognizeBatch(paths, onProgress) {
    const out = [];
    const list = paths || [];
    for (let i = 0; i < list.length; i++) {
        if (typeof onProgress === 'function') onProgress(i + 1, list.length, out);
        let item = { path: list[i], no: '', extra: [], confidence: '', rotatedBy: 0, error: '' };
        try {
            const detail = await recognizeSingleBox(list[i]);
            item.no = detail.numbers[0] || '';
            item.extra = detail.numbers.slice(1);
            item.confidence = detail.confidence || '';
            item.rotatedBy = detail.rotatedBy || 0;
            item.localGlyph = !!(detail.items && detail.items[0] && detail.items[0].source === 'glyph');
            if (item.error && !item.no) item.error = detail.error || item.error;
        } catch (e) {
            const normalized = normalizeError(e, 'recognize');
            if (normalized.code === 'CANCEL' || normalized.code === 'PERMISSION') throw normalized;
            item.error = normalized.message;
        }
        out.push(item);
        if (i < list.length - 1) await sleep(200);
    }
    return checkSequence(out);
}

module.exports = {
    parseSlotAnswer,
    colorAgreement,
    extractNumbers,
    extractNumbersRaw,
    expandRange,
    expandRangesInText,
    unique,
    chooseImage,
    chooseImages,
    compressImage,
    rotateImage,
    normalizeError,
    normalizeDigitRuns,
    isModelDenied,
    loadAvailableModels,
    pickModels,
    askRetryRecognize,
    confirmRecognized,
    recognizeFlow,
    recognizeFlowByColor,
    recognizeAuto,
    hasColorMapping,
    recognizeImage,
    recognizeImageDetailed,
    recognizeSingleBox,
    recognizeBatch,
    checkSequence,
    buildStripSheet,
    recognizeRowStrips,
    buildTagSheet,
    buildSlotSheet,
    readTagNumbers,
    readTagSheet,
    parseTagLines,
    buildFromGlyph,
};
