// 扫描编号汇总文档：生成带表头的 TXT/CSV 文件，写入小程序本地文件系统，
// 支持预览（wx.openDocument）与转发（wx.shareFileMessage）。同时把文档记录存入云数据库。
const { docTable } = require('./store');

function pad(n) {
    return n < 10 ? '0' + n : '' + n;
}

function timestamp() {
    const d = new Date();
    return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

function buildCsv(numbers, ownerName) {
    const lines = [];
    lines.push('磁带编号扫描汇总清单');
    lines.push('生成时间,' + new Date().toLocaleString('zh-CN'));
    lines.push('登记人,' + (ownerName || '未署名'));
    lines.push('合计盘数,' + numbers.length);
    lines.push('');
    lines.push('序号,磁带编号');
    for (let i = 0; i < numbers.length; i++) {
        lines.push((i + 1) + ',' + numbers[i]);
    }
    return '\ufeff' + lines.join('\r\n');
}

// 生成本地文档文件，返回临时文件路径
function writeLocalFile(numbers, ownerName) {
    return new Promise(function (resolve, reject) {
        const fileName = '磁带编号清单_' + timestamp() + '.csv';
        const filePath = wx.env.USER_DATA_PATH + '/' + fileName;
        const content = buildCsv(numbers, ownerName);
        wx.getFileSystemManager().writeFile({
            filePath: filePath,
            data: content,
            encoding: 'utf8',
            success: function () {
                resolve({ filePath: filePath, fileName: fileName });
            },
            fail: reject,
        });
    });
}

// 把文档元信息保存到云数据库
function saveDocument(numbers, ownerName) {
    const sorted = numbers.slice().sort();
    const docName = '磁带编号清单_' + timestamp();
    return docTable.create({
        docName: docName,
        tapeCount: numbers.length,
        numbers: sorted.join(','),
        ownerName: ownerName || '',
    });
}

module.exports = {
    buildCsv,
    writeLocalFile,
    saveDocument,
};
