const { docTable } = require('../../utils/store');

Page({
    data: {
        list: [],
        loading: true,
        error: '',
        showDownload: false,
        dlNumbers: [],
        dlOwnerName: '',
        dlTitle: '',
    },

    onDownloadClose() {
        this.setData({ showDownload: false });
    },

    async onShow() {
        await this.load();
    },

    async load() {
        this.setData({ loading: true, error: '' });
        const { data, error } = await docTable.list();
        if (error) {
            this.setData({ loading: false, error: '加载失败：' + (error.message || '请重试') });
            return;
        }
        this.setData({ loading: false, list: data });
    },

    onRegenerate(event) {
        const index = event.currentTarget.dataset.index;
        const doc = this.data.list[index];
        const numbers = (doc.numbers || '').split(',').filter(function (n) { return /^\d{6}$/.test(n); });
        if (numbers.length === 0) {
            wx.showToast({ title: '该清单无有效编号', icon: 'none' });
            return;
        }
        this.setData({
            showDownload: true,
            dlNumbers: numbers,
            dlOwnerName: doc.ownerName || '',
            dlTitle: doc.docName || '磁带编号清单',
        });
    },
});
