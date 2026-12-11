const { chooseExcelFile, readFileBuffer, parseNumbers, writeResultExcel } = require('../../utils/excel');
const { tapeTable, findByTapeNo, formatTime, dedupeByNo, formatLocation } = require('../../utils/store');

// 从任意文本中提取所有 6 位编号（保留重复，供重复检测使用）
function extractNumbers(text) {
    const parts = String(text || '').split(/[^\d]+/);
    const result = [];
    for (let i = 0; i < parts.length; i++) {
        if (/^\d{6}$/.test(parts[i])) result.push(parts[i]);
    }
    return result;
}

Page({
    data: {
        mode: 'manual',
        manualInput: '',
        manualNumbers: [],
        manualCount: 0,
        parsing: false,
        querying: false,
        exporting: false,
        fileName: '',
        filePath: '',
        columns: [],
        selectedCol: 0,
        result: [],
        sourceLabel: '',
        statIn: 0,
        statBorrowed: 0,
        statDup: 0,
        statMissing: 0,
        error: '',
        showDownload: false,
    },

    onModeChange(event) {
        this.setData({ mode: event.currentTarget.dataset.mode, error: '' });
    },

    onManualInput(event) {
        const text = event.detail.value;
        const numbers = extractNumbers(text);
        this.setData({ manualInput: text, manualNumbers: numbers, manualCount: numbers.length, error: '' });
    },

    clearManual() {
        this.setData({ manualInput: '', manualNumbers: [], manualCount: 0, result: [], error: '' });
    },

    openDownload() {
        if (this.data.result.length === 0) return;
        const owner = getApp().globalData.userInfo || {};
        this.setData({ showDownload: true, ownerName: owner.name || '' });
    },

    onDownloadClose() {
        this.setData({ showDownload: false });
    },

    async onChoose() {
        if (this.data.parsing) return;
        this.setData({ error: '', result: [], columns: [], fileName: '', filePath: '' });
        try {
            const file = await chooseExcelFile();
            this.setData({ parsing: true, fileName: file.name || '已选文件', filePath: file.path });
            wx.showLoading({ title: '解析文件…', mask: true });
            const buffer = await readFileBuffer(file.path);
            const parsed = parseNumbers(buffer);
            wx.hideLoading();
            this.setData({ parsing: false });
            if (!parsed.columns || parsed.columns.length === 0) {
                this.setData({ error: '未在文件中找到 6 位编号，请检查文件是否包含磁带编号列。' });
                return;
            }
            let best = 0;
            for (let i = 1; i < parsed.columns.length; i++) {
                if (parsed.columns[i].numbers.length > parsed.columns[best].numbers.length) best = i;
            }
            this.setData({ columns: parsed.columns, selectedCol: best });
            wx.showToast({ title: '找到 ' + parsed.columns[best].numbers.length + ' 个编号', icon: 'success' });
        } catch (error) {
            wx.hideLoading();
            this.setData({ parsing: false });
            const msg = error && error.errMsg ? error.errMsg : '文件解析失败';
            if (String(msg).indexOf('cancel') === -1) this.setData({ error: msg });
        }
    },

    onSelectCol(event) {
        const index = Number(event.currentTarget.dataset.index);
        this.setData({ selectedCol: index, result: [] });
    },

    // 手动输入查询：单个编号或多个编号
    onManualQuery() {
        if (this.data.manualNumbers.length === 0) {
            this.setData({ error: '请输入 6 位磁带编号，多个编号可用空格、逗号或换行分隔' });
            return;
        }
        this.runQuery(this.data.manualNumbers, '手动输入');
    },

    // 文件列查询
    onQuery() {
        const col = this.data.columns[this.data.selectedCol];
        if (!col) return;
        this.runQuery(col.numbers, col.name || '文件');
    },

    // 核心查询逻辑：输入编号数组，输出位置结果
    async runQuery(numbers, sourceLabel) {
        if (this.data.querying) return;
        this.setData({ querying: true, error: '', result: [] });
        wx.showLoading({ title: '查询台账中…', mask: true });
        try {
            const { data } = await tapeTable.list();
            const uniqueRows = dedupeByNo(data || []);
            const map = {};
            for (let i = 0; i < uniqueRows.length; i++) {
                map[uniqueRows[i].tapeNo] = uniqueRows[i];
            }

            const countMap = {};
            for (let i = 0; i < numbers.length; i++) {
                const no = numbers[i];
                countMap[no] = (countMap[no] || 0) + 1;
            }

            const result = [];
            let statIn = 0, statBorrowed = 0, statDup = 0, statMissing = 0;
            for (let i = 0; i < numbers.length; i++) {
                const no = numbers[i];
                const item = map[no];
                const marks = [];
                let location = '';
                let flag = '';

                if (!item) {
                    location = '未登记';
                    flag = 'none';
                    marks.push('未登记');
                    statMissing++;
                } else if (item.status === '借阅中' && !item.returnTime) {
                    location = '已调阅';
                    flag = 'borrowed';
                    const dt = item.borrowTime ? formatTime(item.borrowTime) : '';
                    marks.push('借阅日期：' + (dt || '未记录'));
                    if (item.borrower) marks.push('借阅人：' + item.borrower);
                    statBorrowed++;
                } else if (item.status === '遗失' || item.status === '报废') {
                    location = item.status;
                    flag = 'none';
                    marks.push(item.status);
                } else {
                    location = formatLocation(item) || '未定位';
                    flag = 'ok';
                    statIn++;
                }

                if (countMap[no] > 1) {
                    marks.unshift('重复（输入中出现 ' + countMap[no] + ' 次）');
                    statDup++;
                }

                result.push({
                    no: no,
                    location: location,
                    mark: marks.join('；'),
                    flag: flag,
                });
            }
            wx.hideLoading();
            this.setData({
                querying: false,
                result: result,
                sourceLabel: sourceLabel,
                statIn: statIn,
                statBorrowed: statBorrowed,
                statDup: statDup,
                statMissing: statMissing,
            });
        } catch (error) {
            wx.hideLoading();
            this.setData({ querying: false });
            this.setData({ error: '查询失败：' + (error && error.message ? error.message : '请重试') });
        }
    },

    async onExport() {
        if (this.data.exporting || this.data.result.length === 0) return;
        this.setData({ exporting: true });
        wx.showLoading({ title: '生成 Excel…', mask: true });
        try {
            const owner = getApp().globalData.userInfo || {};
            const ownerName = owner.name || '';
            const file = await writeResultExcel(this.data.result, ownerName);
            wx.hideLoading();
            this.setData({ exporting: false });
            wx.openDocument({
                filePath: file.filePath,
                fileType: 'xlsx',
                showMenu: true,
                fail: () => {
                    wx.showModal({ title: '结果已生成', content: '文件路径：' + file.filePath, showCancel: false });
                },
            });
        } catch (error) {
            wx.hideLoading();
            this.setData({ exporting: false });
            wx.showToast({ title: '导出失败，请重试', icon: 'none' });
        }
    },
});
