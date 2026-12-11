// 识别诊断日志：把每次识别的关键事实记下来，出问题时能直接看到「卡在哪一步」。
//
// 之前的现象是「两种模式都识别不到」，但手机端没有任何记录，只能靠猜。
// 现在每次识别都记：图像尺寸、检测到几盘、色块完整度、最终编号、走了哪条通道、
// 模型原始返回、耗时、错误码。日志只保留最近 20 条，存在本地 Storage，
// 不会上传；用户可在识别页长按标题查看并复制。
const KEY = 'tape_recog_log_v1';
const MAX = 20;

function read() {
    try {
        const raw = wx.getStorageSync(KEY);
        const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!Array.isArray(arr)) return [];
        // 清掉旧记录里的图像像素，避免后续每次扫描重新写入。
        arr.forEach(function (entry) {
            const grid = entry && entry.result && entry.result.grid;
            if (grid) delete grid.pixels;
        });
        return arr;
    } catch (e) {
        return [];
    }
}

function write(list) {
    try {
        wx.setStorageSync(KEY, JSON.stringify(list.slice(-MAX)));
        return true;
    } catch (e) {
        return false;
    }
}

// 开始一次识别：返回一个可不断补充字段的记录对象
function start(meta) {
    const rec = {
        at: new Date().toISOString(),
        // t0 之前从未赋值 → rec.ms 恒为 0、每步 at 恒为 0，等于没有计时。
        // 没有这一步，用户说「要 10 秒」时我们只能猜——这次 10 秒的归因就是被它挡住的。
        t0: Date.now(),
        meta: meta || {},
        steps: [],
        ok: false,
    };
    return rec;
}

// 追加一步：name 例如 grid / strips / whole-image / parse
function step(rec, name, data) {
    if (!rec) return rec;
    try {
        rec.steps.push({
            name: name,
            at: Date.now() - (rec.t0 || Date.now()),
            data: data || {},
        });
    } catch (e) {
        // 记录失败不影响识别
    }
    return rec;
}

function finish(rec, result) {
    if (!rec) return null;
    rec.ok = !!(result && result.numbers && result.numbers.length);
    rec.result = result || {};
    rec.ms = Date.now() - rec.t0;
    if (rec.timing) { rec.timing.total = rec.ms; rec.result.timing = rec.timing; }
    const list = read();
    list.push(rec);
    write(list);
    // 开发期同步打到控制台，真机调试时可直接看
    try {
        console.log('[识别诊断]', JSON.stringify(rec).slice(0, 2000));
    } catch (e) {}
    return rec;
}

function recent() {
    return read();
}

function clear() {
    try {
        wx.removeStorageSync(KEY);
        return true;
    } catch (e) {
        return false;
    }
}

// 给用户看的一段摘要（用于长按弹窗）
function summary() {
    const list = read();
    if (!list.length) return '暂无识别记录';
    return list.slice(-5).map(function (r) {
        const steps = (r.steps || []).map(function (s) {
            return s.name + (s.data && s.data.count != null ? '(' + s.data.count + ')' : '');
        }).join(' → ');
        return r.at.slice(11, 19) + ' ' + (r.ok ? '成功' : '失败') +
            ' | ' + r.ms + 'ms | ' + steps +
            (r.result && r.result.numbers ? ' | ' + r.result.numbers.length + '个' : '');
    }).join('\n');
}

module.exports = {
    start,
    step,
    finish,
    recent,
    clear,
    summary,
};
