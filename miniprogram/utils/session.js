// 多人协作共享清单：基于云端 scan_sessions（会话）与 scan_session_items（编号条目）。
// 一人创建会话生成口令，其他人输入口令加入；各自扫描的编号合并进同一个清单，
// 页面通过轮询拉取会话内全部编号实现多端同步。
const { cloud } = require('./cloud');
const { createTableAccess } = require('./workbuddy-data-access');

const SESSION_COLUMNS = ['id', 'session_code', 'title', 'owner_id', 'owner_name', 'created_at', 'updated_at'];
const ITEM_COLUMNS = ['id', 'session_id', 'tape_no', 'contributor', 'created_at'];

function toSession(row) {
    return {
        id: row.id,
        code: row.session_code,
        title: row.title || '',
        ownerId: row.owner_id || '',
        ownerName: row.owner_name || '',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

function fromSessionPayload(payload) {
    const row = {};
    if (payload.code !== undefined) row.session_code = payload.code;
    if (payload.title !== undefined) row.title = payload.title;
    if (payload.ownerName !== undefined) row.owner_name = payload.ownerName;
    if (payload.updatedAt !== undefined) row.updated_at = payload.updatedAt;
    return row;
}

function toItem(row) {
    return {
        id: row.id,
        sessionId: row.session_id,
        tapeNo: row.tape_no,
        contributor: row.contributor || '',
        createdAt: row.created_at,
    };
}

const sessionTable = createTableAccess(cloud, {
    table: 'scan_sessions',
    columns: SESSION_COLUMNS,
    fromRow: toSession,
    toRow: fromSessionPayload,
});

// 生成 6 位口令（大写字母+数字，去掉易混淆字符）
function generateCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
        code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return code;
}

// 创建会话：生成唯一口令并写入云端
async function createSession(title, ownerName) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const code = generateCode();
        const existed = await cloud.database.from('scan_sessions').select('id').eq('session_code', code).limit(1);
        if (existed.error) return { data: null, error: existed.error };
        if (existed.data && existed.data.length > 0) continue;
        const created = await sessionTable.create({ code: code, title: title || '共享扫描清单', ownerName: ownerName || '' });
        if (created.error || !created.data) return { data: null, error: created.error || { message: '创建失败' } };
        // createTableAccess.create 返回的数据已经过 toSession 转换
        return { data: created.data, error: null };
    }
    return { data: null, error: { message: '生成口令失败，请重试' } };
}

// 按口令查找会话
async function findSession(code) {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) return { data: null, error: { message: '请输入口令' } };
    const result = await cloud.database.from('scan_sessions').select(SESSION_COLUMNS.join(',')).eq('session_code', clean).limit(1);
    if (result.error) return { data: null, error: result.error };
    const rows = Array.isArray(result.data) ? result.data : [];
    return { data: rows.length > 0 ? toSession(rows[0]) : null, error: null };
}

// 拉取会话内全部编号条目
async function listItems(sessionId) {
    const result = await cloud.database.from('scan_session_items')
        .select(ITEM_COLUMNS.join(','))
        .eq('session_id', sessionId)
        .order('id', { ascending: true })
        .limit(5000);
    return {
        data: Array.isArray(result.data) ? result.data.map(toItem) : [],
        error: result.error || null,
    };
}

// 批量写入编号条目。
// 多人扫描时同一编号可能已被别人写入，唯一约束 session_id+tape_no 会让整批 insert 回滚，
// 因此先查出云端已有编号，只插入真正新增的部分，保证协作稳定。
async function addItems(sessionId, numbers, contributor) {
    const candidates = [];
    for (let i = 0; i < numbers.length; i++) {
        const no = String(numbers[i]).trim();
        if (/^\d{6}$/.test(no) && candidates.indexOf(no) === -1) candidates.push(no);
    }
    if (candidates.length === 0) return { data: [], error: null };

    const existing = await cloud.database.from('scan_session_items')
        .select('tape_no')
        .eq('session_id', sessionId)
        .limit(5000);
    if (existing.error) return { data: [], error: existing.error };
    const existingSet = {};
    for (let i = 0; i < (existing.data || []).length; i++) existingSet[existing.data[i].tape_no] = true;

    const list = [];
    for (let i = 0; i < candidates.length; i++) {
        if (!existingSet[candidates[i]]) {
            list.push({ session_id: sessionId, tape_no: candidates[i], contributor: contributor || '' });
        }
    }
    if (list.length === 0) return { data: [], error: null };
    const result = await cloud.database.from('scan_session_items').insert(list).select(ITEM_COLUMNS.join(','));
    if (result.error && String(result.error.code || result.error.message || '').indexOf('23505') >= 0) {
        return { data: [], error: null };
    }
    return {
        data: Array.isArray(result.data) ? result.data.map(toItem) : [],
        error: result.error || null,
    };
}

// 删除某条编号条目（协作删除）
async function removeItem(sessionId, tapeNo) {
    const result = await cloud.database.from('scan_session_items')
        .delete()
        .eq('session_id', sessionId)
        .eq('tape_no', tapeNo)
        .select('id');
    return { data: result.data, error: result.error || null };
}

// 更新会话时间戳（有新增时刷新）
async function touchSession(sessionId) {
    return sessionTable.update(sessionId, { updatedAt: new Date().toISOString() });
}

module.exports = {
    cloud,
    sessionTable,
    generateCode,
    createSession,
    findSession,
    listItems,
    addItems,
    removeItem,
    touchSession,
};
