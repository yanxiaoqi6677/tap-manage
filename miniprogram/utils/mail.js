// 邮件发送队列：小程序把邮件内容提交到云端，由定时发信任务读取并发出。
const { cloud } = require('./cloud');
const { createTableAccess } = require('./workbuddy-data-access');

const mailTable = createTableAccess(cloud, {
    table: 'mail_queue',
    columns: ['id', 'to_email', 'subject', 'body', 'csv_name', 'csv_content', 'status', 'created_at'],
    toRow: function (payload) {
        return {
            to_email: payload.toEmail,
            subject: payload.subject,
            body: payload.body,
            csv_name: payload.csvName || '',
            csv_content: payload.csvContent || '',
            status: 'pending',
        };
    },
});

// 生成 CSV 文本（与 download.js 内容一致，供邮件附件使用）
function buildCsv(options) {
    const mode = options.mode || 'numbers';
    const isResult = mode === 'result';
    const items = isResult ? (options.rows || []) : (options.numbers || []);
    const cell = function (v) {
        const s = (v == null ? '' : String(v));
        return '"' + s.replace(/"/g, '""') + '"';
    };
    const lines = [];
    lines.push(cell(options.title || (isResult ? '磁带位置查询结果' : '磁带编号清单')));
    lines.push(cell('生成时间') + ',' + cell(new Date().toLocaleString('zh-CN')));
    lines.push(cell('登记人') + ',' + cell(options.ownerName || '未署名'));
    lines.push(cell('合计') + ',' + items.length);
    lines.push('');
    if (isResult) {
        lines.push(cell('序号') + ',' + cell('磁带编号') + ',' + cell('磁带位置') + ',' + cell('备注'));
        for (let i = 0; i < items.length; i++) {
            const r = items[i];
            lines.push((i + 1) + ',' + cell(r.no) + ',' + cell(r.location || '') + ',' + cell(r.mark || ''));
        }
    } else {
        lines.push(cell('序号') + ',' + cell('磁带编号'));
        for (let i = 0; i < items.length; i++) {
            lines.push((i + 1) + ',' + cell(items[i]));
        }
    }
    return '\ufeff' + lines.join('\r\n');
}

// 提交一封邮件到发送队列
// payload: { toEmail, subject, body, csvName, csvContent }
async function submit(payload) {
    return mailTable.create({
        toEmail: payload.toEmail,
        subject: payload.subject,
        body: payload.body,
        csvName: payload.csvName || '',
        csvContent: payload.csvContent || '',
        status: 'pending',
    });
}

module.exports = {
    mailTable,
    buildCsv,
    submit,
};
