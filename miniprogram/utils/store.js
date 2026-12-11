// 台账数据访问层：基于 createTableAccess 封装 tape_assets 与 scan_documents 两张表。
const { cloud } = require('./cloud');
const { createTableAccess } = require('./workbuddy-data-access');

const TAPE_COLUMNS = [
    'id', 'tape_no', 'cabinet', 'shelf_layer', 'depth_layer', 'height_layer', 'side_order', 'status', 'remark',
    'borrow_time', 'due_time', 'borrower', 'borrow_purpose', 'borrow_handler',
    'return_time', 'return_handler', 'return_remark',
    'owner_name', 'created_at', 'updated_at',
];

function toTapeRow(row) {
    return {
        id: row.id,
        tapeNo: row.tape_no,
        cabinet: row.cabinet || '',
        shelfLayer: row.shelf_layer || '',
        depthLayer: row.depth_layer || '',
        heightLayer: row.height_layer || '',
        sideOrder: row.side_order || '',
        status: row.status || '在柜',
        remark: row.remark || '',
        borrowTime: row.borrow_time || '',
        dueTime: row.due_time || '',
        borrower: row.borrower || '',
        borrowPurpose: row.borrow_purpose || '',
        borrowHandler: row.borrow_handler || '',
        returnTime: row.return_time || '',
        returnHandler: row.return_handler || '',
        returnRemark: row.return_remark || '',
        ownerName: row.owner_name || '',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

function fromTapePayload(payload) {
    const row = {};
    if (payload.tapeNo !== undefined) row.tape_no = payload.tapeNo;
    if (payload.cabinet !== undefined) row.cabinet = payload.cabinet;
    if (payload.shelfLayer !== undefined) row.shelf_layer = payload.shelfLayer;
    if (payload.depthLayer !== undefined) row.depth_layer = payload.depthLayer;
    if (payload.heightLayer !== undefined) row.height_layer = payload.heightLayer;
    if (payload.sideOrder !== undefined) row.side_order = payload.sideOrder;
    if (payload.status !== undefined) row.status = payload.status;
    if (payload.remark !== undefined) row.remark = payload.remark;
    if (payload.ownerName !== undefined) row.owner_name = payload.ownerName;
    if (payload.borrowTime !== undefined) row.borrow_time = payload.borrowTime || null;
    if (payload.dueTime !== undefined) row.due_time = payload.dueTime || null;
    if (payload.borrower !== undefined) row.borrower = payload.borrower || null;
    if (payload.borrowPurpose !== undefined) row.borrow_purpose = payload.borrowPurpose || null;
    if (payload.borrowHandler !== undefined) row.borrow_handler = payload.borrowHandler || null;
    if (payload.returnTime !== undefined) row.return_time = payload.returnTime || null;
    if (payload.returnHandler !== undefined) row.return_handler = payload.returnHandler || null;
    if (payload.returnRemark !== undefined) row.return_remark = payload.returnRemark || null;
    if (payload.updatedAt !== undefined) row.updated_at = payload.updatedAt;
    return row;
}

// 位置文本：柜位 - 架位 - 里外层 - 上下层 - 左右顺序（空值自动跳过，与 Excel「当前位置」一致）
function formatLocation(item, sep) {
    var s = sep || '-';
    var parts = [];
    if (!item) return '';
    if (item.cabinet) parts.push(item.cabinet);
    if (item.shelfLayer) parts.push(item.shelfLayer);
    if (item.depthLayer) parts.push(item.depthLayer);
    if (item.heightLayer) parts.push(item.heightLayer);
    if (item.sideOrder) parts.push(item.sideOrder);
    return parts.join(s);
}

// ---------- 时间工具（统一按北京时间 GMT+8 处理） ----------
function parseTime(value) {
    if (!value) return null;
    var d = new Date(value);
    if (isNaN(d.getTime()) && typeof value === 'string') {
        d = new Date(value.replace(' ', 'T'));
    }
    return isNaN(d.getTime()) ? null : d;
}

function pad(n) {
    return n < 10 ? '0' + n : '' + n;
}

function formatTime(value) {
    var d = parseTime(value);
    if (!d) return '—';
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
        ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function dateString(date) {
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function timeString(date) {
    return pad(date.getHours()) + ':' + pad(date.getMinutes());
}

// 日期与时间的本地组合，显式带 +08:00 避免被数据库按 UTC 解释
function toIsoLocal(dateStr, timeStr) {
    if (!dateStr) return null;
    var t = timeStr || '00:00';
    if (t.length === 5) t += ':00';
    return dateStr + 'T' + t + '+08:00';
}

function isOverdue(item, now) {
    if (!item || item.status !== '借阅中' || item.returnTime) return false;
    var due = parseTime(item.dueTime);
    if (!due) return false;
    return due.getTime() < (now || new Date()).getTime();
}

function overdueDays(item, now) {
    var due = parseTime(item.dueTime);
    if (!due) return 0;
    var days = Math.floor(((now || new Date()).getTime() - due.getTime()) / 86400000);
    return days > 0 ? days : 0;
}

const tapeTable = createTableAccess(cloud, {
    table: 'tape_assets',
    columns: TAPE_COLUMNS,
    fromRow: toTapeRow,
    toRow: fromTapePayload,
    orderBy: { column: 'id', ascending: false },
});

const DOC_COLUMNS = ['id', 'doc_name', 'tape_count', 'numbers', 'owner_name', 'created_at'];

function toDocRow(row) {
    return {
        id: row.id,
        docName: row.doc_name,
        tapeCount: row.tape_count,
        numbers: row.numbers || '',
        ownerName: row.owner_name || '',
        createdAt: row.created_at,
    };
}

function fromDocPayload(payload) {
    const row = {};
    if (payload.docName !== undefined) row.doc_name = payload.docName;
    if (payload.tapeCount !== undefined) row.tape_count = payload.tapeCount;
    if (payload.numbers !== undefined) row.numbers = payload.numbers;
    if (payload.ownerName !== undefined) row.owner_name = payload.ownerName;
    return row;
}

const docTable = createTableAccess(cloud, {
    table: 'scan_documents',
    columns: DOC_COLUMNS,
    fromRow: toDocRow,
    toRow: fromDocPayload,
    orderBy: { column: 'id', ascending: false },
});

// 用编号直接查询，判断该盘磁带是否已在台账登记（单条场景保留）
async function findByTapeNo(tapeNo) {
    const result = await cloud.database.from('tape_assets').select(TAPE_COLUMNS.join(',')).eq('tape_no', tapeNo).limit(20);
    return {
        data: Array.isArray(result.data) ? result.data.map(toTapeRow) : [],
        error: result.error || null,
    };
}

// 一次拉取整张台账（显式 limit，避免服务端默认分页截断）。
// 登记/借出/归还等批量场景先拉一次到内存，替代逐条网络查询。
async function listAllTapes(limit) {
    const result = await cloud.database.from('tape_assets')
        .select(TAPE_COLUMNS.join(','))
        .order('id', { ascending: false })
        .limit(limit || 5000);
    return {
        data: Array.isArray(result.data) ? result.data.map(toTapeRow) : [],
        error: result.error || null,
    };
}

// 按编号建索引：同一编号如有多条历史行，保留 id 最大的最新一条，并列出重复编号。
function indexByTapeNo(rows) {
    const map = {};
    const duplicates = [];
    const list = Array.isArray(rows) ? rows : [];
    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const no = String(item.tapeNo || '').trim();
        if (!no) continue;
        if (map[no]) {
            if (duplicates.indexOf(no) === -1) duplicates.push(no);
            if (Number(item.id || 0) > Number(map[no].id || 0)) map[no] = item;
        } else {
            map[no] = item;
        }
    }
    return { map: map, duplicates: duplicates };
}

// 批量更新多条记录为同一组字段（登记/借出/归还的批量提交共用）。
// 按 batchSize 分批，单批失败时逐条补写以定位失败编号，并把 failedIds 返回给调用方提示。
async function updateMany(ids, patch, batchSize) {
    const list = (Array.isArray(ids) ? ids : []).filter(function (id) { return id !== undefined && id !== null && id !== ''; });
    if (list.length === 0) return { updated: 0, failedIds: [], error: null };
    const payload = Object.assign({}, patch || {}, { updatedAt: new Date().toISOString() });
    const row = fromTapePayload(payload);
    if (Object.keys(row).length === 0) return { updated: 0, failedIds: list.slice(), error: null };

    let updated = 0;
    let error = null;
    const failedIds = [];
    const size = batchSize || 100;
    for (let i = 0; i < list.length; i += size) {
        const batch = list.slice(i, i + size);
        const res = await cloud.database.from('tape_assets')
            .update(row)
            .in('id', batch)
            .select('id');
        if (!res.error) {
            const returned = Array.isArray(res.data) ? res.data : [];
            updated += returned.length;
            // 批量返回行数少于请求行数时，把未返回的 id 记为失败，避免“少写却不提示”
            if (returned.length < batch.length) {
                const got = {};
                for (let k = 0; k < returned.length; k++) got[String(returned[k].id)] = true;
                for (let k = 0; k < batch.length; k++) {
                    if (!got[String(batch[k])]) failedIds.push(batch[k]);
                }
            }
            continue;
        }
        // 批量请求本身失败：逐条补写，记录真正失败的 id
        error = res.error;
        for (let j = 0; j < batch.length; j++) {
            const one = await updateOne(batch[j], payload);
            if (one.error) failedIds.push(batch[j]);
            else updated++;
        }
    }
    return { updated: updated, failedIds: failedIds, error: error };
}

// 批量写入位置登记
async function createMany(payloads) {
    const rows = payloads.map(fromTapePayload).filter(function (r) { return Object.keys(r).length > 0; });
    if (rows.length === 0) return { data: [], error: null };
    const result = await cloud.database.from('tape_assets').insert(rows).select(TAPE_COLUMNS.join(','));
    return {
        data: Array.isArray(result.data) ? result.data.map(toTapeRow) : [],
        error: result.error || null,
    };
}

// 一键清空：云端四张表（台账明细、历史清单、共享会话、会话编号）+ 本机缓存。
// 按 id 批量删除，分批处理避免单次请求过大；调用方须先通过管理员校验。
async function clearAllTables(batchSize) {
    const size = batchSize || 100;
    const result = { tape: 0, docs: 0, sessions: 0, items: 0, local: 0, error: null };
    const tables = [
        { name: 'tape_assets', key: 'tape' },
        { name: 'scan_documents', key: 'docs' },
        { name: 'scan_session_items', key: 'items' },
        { name: 'scan_sessions', key: 'sessions' },
    ];
    for (let t = 0; t < tables.length; t++) {
        const name = tables[t].name;
        let removed = 0;
        for (let guard = 0; guard < 100; guard++) {
            const batch = await cloud.database.from(name).select('id').limit(size);
            if (batch.error) {
                result.error = batch.error;
                break;
            }
            const rows = Array.isArray(batch.data) ? batch.data : [];
            if (rows.length === 0) break;
            const ids = rows.map(function (r) { return r.id; });
            const del = await cloud.database.from(name).delete().in('id', ids);
            if (del.error) {
                result.error = del.error;
                break;
            }
            removed += rows.length;
            if (rows.length < size) break;
        }
        result[tables[t].key] = removed;
        if (result.error) break;
    }

    // 本机缓存：扫描草稿与共享会话标记（失败不影响云端清空结果）
    if (!result.error) {
        const localKeys = ['scan_list_draft_v1', 'scan_share_session_v1'];
        for (let i = 0; i < localKeys.length; i++) {
            try {
                if (wx.getStorageSync(localKeys[i]) !== '') {
                    wx.removeStorageSync(localKeys[i]);
                    result.local++;
                }
            } catch (e) {
                // 本机清理失败不影响主流程
            }
        }
    }
    return result;
}

// 按磁带编号去重：云端可能存在同一编号的多条历史行，
// 统计与各页面统一以编号为准（保留 id 最大的最新一条），与 Excel 台账口径一致。
function dedupeByNo(rows) {
    const map = {};
    const list = Array.isArray(rows) ? rows : [];
    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const no = String(item.tapeNo || '').trim();
        if (!no) continue;
        const prev = map[no];
        if (!prev || Number(item.id || 0) > Number(prev.id || 0)) map[no] = item;
    }
    return Object.keys(map).map(function (key) { return map[key]; });
}

// 更新单条磁带记录（借阅登记 / 归还登记共用）
async function updateOne(id, patch) {
    const payload = Object.assign({}, patch || {}, { updatedAt: new Date().toISOString() });
    return tapeTable.update(id, payload);
}

module.exports = {
    cloud,
    tapeTable,
    docTable,
    findByTapeNo,
    listAllTapes,
    indexByTapeNo,
    updateMany,
    createMany,
    updateOne,
    dedupeByNo,
    clearAllTables,
    formatLocation,
    parseTime,
    formatTime,
    dateString,
    timeString,
    toIsoLocal,
    isOverdue,
    overdueDays,
};
