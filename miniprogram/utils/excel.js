// Excel 读写工具：基于本地引入的 SheetJS mini 版（避免小程序 npm 子路径构建问题）。
// 用于「批量查询磁带位置」：读取用户选择的 Excel 中一列编号，输出两列结果 Excel。
const XLSX = require('./xlsx.mini.min.js');

function pad(n) {
    return n < 10 ? '0' + n : '' + n;
}

function stamp() {
    const d = new Date();
    return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
        '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

// 从微信聊天会话中选择 Excel/CSV 文件
function chooseExcelFile() {
    return new Promise(function (resolve, reject) {
        wx.chooseMessageFile({
            count: 1,
            type: 'file',
            extension: ['xlsx', 'xls', 'csv'],
            success: function (res) {
                const files = res.tempFiles || [];
                if (files.length === 0) {
                    reject({ errMsg: '未选择文件' });
                    return;
                }
                resolve(files[0]);
            },
            fail: reject,
        });
    });
}

// 读取 Excel 文件内容为 ArrayBuffer
function readFileBuffer(filePath) {
    return new Promise(function (resolve, reject) {
        wx.getFileSystemManager().readFile({
            filePath: filePath,
            success: function (res) { resolve(res.data); },
            fail: reject,
        });
    });
}

// 解析 Excel，找出所有包含 6 位编号的列，返回编号列表与列信息。
// 结果结构：{ numbers: string[], columns: [{index, name, numbers}] }
function parseNumbers(buffer) {
    const wb = XLSX.read(buffer, { type: 'array' });
    const sheetName = wb.SheetNames[0];
    const ws = wb.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false });
    if (!rows || rows.length === 0) return { numbers: [], columns: [] };

    let maxCols = 0;
    for (let i = 0; i < rows.length; i++) {
        if (rows[i].length > maxCols) maxCols = rows[i].length;
    }

    const columns = [];
    for (let c = 0; c < maxCols; c++) {
        const colNumbers = [];
        const header = String(rows[0] && rows[0][c] != null ? rows[0][c] : '').trim();
        for (let r = 0; r < rows.length; r++) {
            const cell = rows[r] && rows[r][c] != null ? String(rows[r][c]) : '';
            const matched = cell.match(/\d{6}/g) || [];
            for (let k = 0; k < matched.length; k++) colNumbers.push(matched[k]);
        }
        if (colNumbers.length > 0) {
            columns.push({ index: c, name: header || ('第' + (c + 1) + '列'), numbers: colNumbers });
        }
    }
    // 默认取编号最多的那一列
    let best = columns[0] || null;
    for (let i = 1; i < columns.length; i++) {
        if (columns[i].numbers.length > (best ? best.numbers.length : 0)) best = columns[i];
    }
    return { numbers: best ? best.numbers : [], columns: columns, best: best };
}

// 生成两列结果 Excel：第一列磁带编号，第二列磁带位置。
// rows: [{no: '300100', location: '1号柜-里层-上层', mark: '重复/未登记/已调阅（日期）'}]
function writeResultExcel(rows, ownerName) {
    const header = ['磁带编号', '磁带位置'];
    const aoa = [header];
    for (let i = 0; i < rows.length; i++) {
        aoa.push([rows[i].no, rows[i].location || '']);
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 16 }, { wch: 42 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '调阅位置结果');
    const data = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });

    const fileName = '调阅磁带位置_' + stamp() + '.xlsx';
    const filePath = wx.env.USER_DATA_PATH + '/' + fileName;
    return new Promise(function (resolve, reject) {
        wx.getFileSystemManager().writeFile({
            filePath: filePath,
            data: data,
            success: function () { resolve({ filePath: filePath, fileName: fileName }); },
            fail: reject,
        });
    });
}

module.exports = {
    chooseExcelFile,
    readFileBuffer,
    parseNumbers,
    writeResultExcel,
    stamp,
};
