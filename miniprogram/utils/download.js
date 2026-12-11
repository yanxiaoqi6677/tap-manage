// 清单本地下载工具：把小程序沙箱中的清单通过微信提供的出口保存到本地。
// 支持：① 转发文件到微信聊天 ② 电脑版微信保存到磁盘 ③ 复制编号文本。
// 图片形式（保存相册）由 components/download-panel 用 canvas 绘制。

function pad(n) {
    return n < 10 ? '0' + n : '' + n;
}

function stamp() {
    const d = new Date();
    return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
        '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

function csvCell(v) {
    const s = (v == null ? '' : String(v));
    return '"' + s.replace(/"/g, '""') + '"';
}

// 编号清单 CSV：序号 / 磁带编号
function buildNumbersCsv(numbers, title, ownerName) {
    const lines = [];
    lines.push(csvCell(title || '磁带编号清单'));
    lines.push(csvCell('生成时间') + ',' + csvCell(new Date().toLocaleString('zh-CN')));
    lines.push(csvCell('登记人') + ',' + csvCell(ownerName || '未署名'));
    lines.push(csvCell('合计盘数') + ',' + numbers.length);
    lines.push('');
    lines.push(csvCell('序号') + ',' + csvCell('磁带编号'));
    for (let i = 0; i < numbers.length; i++) {
        lines.push((i + 1) + ',' + csvCell(numbers[i]));
    }
    return '\ufeff' + lines.join('\r\n');
}

// 查询结果 CSV：序号 / 磁带编号 / 磁带位置 / 备注
function buildResultCsv(rows, title, ownerName) {
    const lines = [];
    lines.push(csvCell(title || '磁带位置查询结果'));
    lines.push(csvCell('生成时间') + ',' + csvCell(new Date().toLocaleString('zh-CN')));
    lines.push(csvCell('登记人') + ',' + csvCell(ownerName || '未署名'));
    lines.push(csvCell('合计条数') + ',' + rows.length);
    lines.push('');
    lines.push(csvCell('序号') + ',' + csvCell('磁带编号') + ',' + csvCell('磁带位置') + ',' + csvCell('备注'));
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        lines.push((i + 1) + ',' + csvCell(r.no) + ',' + csvCell(r.location || '') + ',' + csvCell(r.mark || ''));
    }
    return '\ufeff' + lines.join('\r\n');
}

// 写入小程序本地文件，返回 { filePath, fileName }
function writeFile(content, fileName) {
    return new Promise(function (resolve, reject) {
        const filePath = wx.env.USER_DATA_PATH + '/' + fileName;
        wx.getFileSystemManager().writeFile({
            filePath: filePath,
            data: content,
            encoding: 'utf8',
            success: function () { resolve({ filePath: filePath, fileName: fileName }); },
            fail: reject,
        });
    });
}

// 生成清单 CSV 文件（根据模式自动选择内容）
function makeCsvFile(options) {
    const mode = options.mode || 'numbers';
    const fileName = (options.fileBase || '磁带清单') + '_' + stamp() + '.csv';
    const content = mode === 'result'
        ? buildResultCsv(options.rows || [], options.title, options.ownerName)
        : buildNumbersCsv(options.numbers || [], options.title, options.ownerName);
    return writeFile(content, fileName);
}

// 转发文件到微信聊天（手机 / 电脑微信均可，收件后可从聊天保存到手机或电脑）
function shareFile(filePath, fileName) {
    return new Promise(function (resolve, reject) {
        if (!wx.shareFileMessage) {
            reject({ errMsg: '当前微信版本不支持文件转发，请升级微信后重试' });
            return;
        }
        wx.shareFileMessage({
            filePath: filePath,
            fileName: fileName,
            success: resolve,
            fail: reject,
        });
    });
}

// 电脑版微信：直接保存到磁盘
function saveToDisk(filePath) {
    return new Promise(function (resolve, reject) {
        if (!wx.saveFileToDisk) {
            reject({ errMsg: '仅在电脑版微信中支持保存到磁盘' });
            return;
        }
        wx.saveFileToDisk({
            filePath: filePath,
            success: resolve,
            fail: reject,
        });
    });
}

// 复制编号文本到剪贴板
function copyText(text) {
    return new Promise(function (resolve, reject) {
        wx.setClipboardData({
            data: text,
            success: resolve,
            fail: reject,
        });
    });
}

function buildNumbersText(numbers, title) {
    const lines = [];
    lines.push(title || '磁带编号清单');
    lines.push('合计：' + numbers.length + ' 盘');
    for (let i = 0; i < numbers.length; i++) {
        lines.push((i + 1) + '. ' + numbers[i]);
    }
    return lines.join('\n');
}

function buildResultText(rows, title) {
    const lines = [];
    lines.push(title || '磁带位置查询结果');
    lines.push('合计：' + rows.length + ' 条');
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        lines.push((i + 1) + '. ' + r.no + '  ' + (r.location || '') + (r.mark ? '（' + r.mark + '）' : ''));
    }
    return lines.join('\n');
}

// 邮箱地址格式校验
function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

// 邮件主题：磁带编号清单（20盘）- 登记人 - 日期
function buildMailSubject(options) {
    const mode = options.mode || 'numbers';
    const count = mode === 'result'
        ? (options.rows || []).length
        : (options.numbers || []).length;
    const base = options.title || (mode === 'result' ? '磁带位置查询结果' : '磁带编号清单');
    const d = new Date();
    const date = '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate());
    const owner = options.ownerName ? ' - ' + options.ownerName : '';
    return base + '（' + count + (mode === 'result' ? '条' : '盘') + '）' + owner + ' - ' + date;
}

// 邮件正文：开头说明 + 清单 + 落款（CSV 作为附件另行转发）
function buildMailBody(options) {
    const mode = options.mode || 'numbers';
    const isResult = mode === 'result';
    const items = isResult ? (options.rows || []) : (options.numbers || []);
    const title = options.title || (isResult ? '磁带位置查询结果' : '磁带编号清单');
    const lines = [];
    lines.push(title);
    lines.push('');
    lines.push('生成时间：' + new Date().toLocaleString('zh-CN'));
    lines.push('登记人：' + (options.ownerName || '未署名'));
    lines.push('合计：' + items.length + (isResult ? ' 条' : ' 盘'));
    lines.push('');
    if (isResult) {
        lines.push('序号  磁带编号  磁带位置  备注');
        for (let i = 0; i < items.length; i++) {
            const r = items[i];
            lines.push((i + 1) + '. ' + r.no + '  ' + (r.location || '') + (r.mark ? '（' + r.mark + '）' : ''));
        }
    } else {
        lines.push('磁带编号：');
        for (let i = 0; i < items.length; i++) {
            lines.push((i + 1) + '. ' + items[i]);
        }
    }
    lines.push('');
    lines.push('—— 由磁带管理助手生成，CSV 清单见附件');
    return lines.join('\n');
}

module.exports = {
    stamp,
    buildNumbersCsv,
    buildResultCsv,
    writeFile,
    makeCsvFile,
    shareFile,
    saveToDisk,
    copyText,
    buildNumbersText,
    buildResultText,
    isValidEmail,
    buildMailSubject,
    buildMailBody,
};
