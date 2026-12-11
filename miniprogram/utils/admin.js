// 管理员白名单校验：白名单存云端 app_admins 表，客户端只有 SELECT 权限，
// 普通用户无法把自己加进白名单。读取失败时默认拒绝（fail-closed）。
const { cloud } = require('./cloud');

const ADMIN_COLUMNS = 'phone, name, enabled';
const PHONE_RE = /^1[3-9]\d{9}$/;
const CACHE_TTL = 60 * 1000;

let cache = { phones: null, at: 0 };

function normalizePhone(value) {
    return (value || '').replace(/[\s-]/g, '').replace(/^(\+?86)/, '');
}

// 从 SDK 会话中提取手机号。getSession() 返回的 user 未必带 phone 字段，
// 手机号常在 user.raw.phone_number / user.raw.phone / user.raw.user_metadata.phone 中，
// 因此按多个候选位置兜底取值，取到第一个合法 11 位手机号。
function getSessionPhone(session) {
    const user = (session || {}).user || {};
    const raw = user.raw || {};
    const meta = raw.user_metadata || {};
    const candidates = [
        user.phone,
        user.phoneNumber,
        raw.phone_number,
        raw.phone,
        meta.phone_number,
        meta.phone,
    ];
    for (let i = 0; i < candidates.length; i++) {
        const phone = normalizePhone(candidates[i]);
        if (PHONE_RE.test(phone)) return phone;
    }
    return '';
}

// 读取启用的管理员手机号列表（内存缓存 60 秒，force=true 强制刷新）
async function fetchAdminPhones(force) {
    const now = Date.now();
    if (!force && cache.phones && now - cache.at < CACHE_TTL) {
        return { data: cache.phones.slice(), error: null };
    }
    const result = await cloud.database.from('app_admins').select(ADMIN_COLUMNS).limit(1000);
    if (result.error) return { data: null, error: result.error };
    const phones = (Array.isArray(result.data) ? result.data : [])
        .filter(function (row) { return row.enabled !== false; })
        .map(function (row) { return normalizePhone(row.phone); })
        .filter(function (p) { return PHONE_RE.test(p); });
    cache = { phones: phones, at: Date.now() };
    return { data: phones.slice(), error: null };
}

function matchPhone(phones, phone) {
    const normalized = normalizePhone(phone);
    if (!PHONE_RE.test(normalized)) return false;
    return (phones || []).indexOf(normalized) >= 0;
}

// 判断手机号是否管理员；读取失败一律返回 false，避免误放行
async function isAdmin(phone, force) {
    const result = await fetchAdminPhones(force);
    if (result.error || !result.data) return false;
    return matchPhone(result.data, phone);
}

function clearCache() {
    cache = { phones: null, at: 0 };
}

// 登录手机号持久化：登录成功后明确保存，判断管理员时优先使用，
// 避免依赖 SDK 会话结构里手机号字段的不确定性。
const LOGIN_PHONE_KEY = 'tape_login_phone_v1';

function saveLoginPhone(phone) {
    const normalized = normalizePhone(phone);
    if (!PHONE_RE.test(normalized)) return;
    try { wx.setStorageSync(LOGIN_PHONE_KEY, normalized); } catch (e) { /* ignore */ }
}

function loadLoginPhone() {
    try {
        const phone = normalizePhone(wx.getStorageSync(LOGIN_PHONE_KEY));
        return PHONE_RE.test(phone) ? phone : '';
    } catch (e) {
        return '';
    }
}

function clearLoginPhone() {
    try { wx.removeStorageSync(LOGIN_PHONE_KEY); } catch (e) { /* ignore */ }
}

// 取得当前登录手机号：优先本地持久化值，其次会话中提取
function resolveLoginPhone(session) {
    return loadLoginPhone() || getSessionPhone(session);
}

module.exports = {
    normalizePhone,
    getSessionPhone,
    saveLoginPhone,
    loadLoginPhone,
    clearLoginPhone,
    resolveLoginPhone,
    fetchAdminPhones,
    matchPhone,
    isAdmin,
    clearCache,
};
