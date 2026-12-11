const download = require('../../utils/download');
const mail = require('../../utils/mail');

function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

Component({
    properties: {
        visible: { type: Boolean, value: false },
        mode: { type: String, value: 'numbers' }, // numbers | result
        numbers: { type: Array, value: [] },
        rows: { type: Array, value: [] },
        title: { type: String, value: '磁带编号清单' },
        ownerName: { type: String, value: '' },
    },

    observers: {
        'visible, numbers, rows, mode': function () {
            const items = this.data.mode === 'result' ? this.data.rows : this.data.numbers;
            if (this.data.count !== items.length) this.setData({ count: items.length });
        },
    },

    data: {
        count: 0,
        acting: '',
        view: 'list', // list | mail
        mailTo: '',
        mailSubject: '',
        mailBody: '',
    },

    methods: {
        noop() {},

        onClose() {
            this.setData({ view: 'list', mailTo: '', mailSubject: '', mailBody: '' });
            this.triggerEvent('close');
        },

        _items() {
            return this.data.mode === 'result' ? this.data.rows : this.data.numbers;
        },

        _isEmpty() {
            if (this._items().length === 0) {
                wx.showToast({ title: '清单为空', icon: 'none' });
                return true;
            }
            return false;
        },

        async _makeCsv() {
            return download.makeCsvFile({
                mode: this.data.mode,
                numbers: this.data.numbers,
                rows: this.data.rows,
                title: this.data.title,
                ownerName: this.data.ownerName,
                fileBase: this.data.mode === 'result' ? '磁带位置查询' : '磁带编号清单',
            });
        },

        // ===== 邮件发送 =====
        onMail() {
            if (this._isEmpty()) return;
            const opts = {
                mode: this.data.mode,
                numbers: this.data.numbers,
                rows: this.data.rows,
                title: this.data.title,
                ownerName: this.data.ownerName,
            };
            this.setData({
                view: 'mail',
                mailTo: '',
                mailSubject: download.buildMailSubject(opts),
                mailBody: download.buildMailBody(opts),
            });
        },

        onMailBack() {
            this.setData({ view: 'list' });
        },

        onMailToInput(e) {
            this.setData({ mailTo: e.detail.value });
        },

        onMailSubjectInput(e) {
            this.setData({ mailSubject: e.detail.value });
        },

        onMailBodyInput(e) {
            this.setData({ mailBody: e.detail.value });
        },

        // 直接提交邮件到云端发送队列，由定时任务自动发出
        async onSubmitMail() {
            const mailTo = String(this.data.mailTo || '').trim();
            if (!download.isValidEmail(mailTo)) {
                wx.showToast({ title: '请填写正确的收件邮箱', icon: 'none' });
                return;
            }
            if (this.data.acting) return;
            this.setData({ acting: 'submitmail' });
            wx.showLoading({ title: '提交中…', mask: true });
            try {
                const opts = {
                    mode: this.data.mode,
                    numbers: this.data.numbers,
                    rows: this.data.rows,
                    title: this.data.title,
                    ownerName: this.data.ownerName,
                };
                const csvContent = mail.buildCsv(opts);
                const csvName = (this.data.mode === 'result' ? '磁带位置查询' : '磁带编号清单') + '_' + download.stamp() + '.csv';
                const res = await mail.submit({
                    toEmail: mailTo,
                    subject: this.data.mailSubject,
                    body: this.data.mailBody,
                    csvName: csvName,
                    csvContent: csvContent,
                });
                wx.hideLoading();
                this.setData({ acting: '' });
                if (res.error) {
                    wx.showToast({ title: '提交失败，请重试', icon: 'none' });
                    return;
                }
                this.triggerEvent('close');
                wx.showModal({
                    title: '已提交发送',
                    content: '邮件已加入发送队列，系统会自动发出（约 1 小时内）。收件人：' + mailTo + '。CSV 清单将作为附件一并发送。',
                    showCancel: false,
                });
            } catch (error) {
                wx.hideLoading();
                this.setData({ acting: '' });
                wx.showToast({ title: '提交失败，请检查网络', icon: 'none' });
            }
        },

        // 生成 CSV 并转发到微信聊天，作为邮件附件中转
        async onMailCsv() {
            if (this.data.acting || this._isEmpty()) return;
            this.setData({ acting: 'mailcsv' });
            wx.showLoading({ title: '生成附件…', mask: true });
            try {
                const file = await this._makeCsv();
                wx.hideLoading();
                this.setData({ acting: '' });
                this.triggerEvent('close');
                await download.shareFile(file.filePath, file.fileName);
            } catch (error) {
                wx.hideLoading();
                this.setData({ acting: '' });
                const msg = error && (error.errMsg || error.message) || '转发失败';
                if (String(msg).indexOf('cancel') === -1) {
                    wx.showToast({ title: String(msg).replace(/.*?fail:/, ''), icon: 'none' });
                }
            }
        },

        async onShare() {
            if (this.data.acting || this._isEmpty()) return;
            this.setData({ acting: 'share' });
            wx.showLoading({ title: '生成文件…', mask: true });
            try {
                const file = await this._makeCsv();
                wx.hideLoading();
                this.setData({ acting: '' });
                this.triggerEvent('close');
                await download.shareFile(file.filePath, file.fileName);
            } catch (error) {
                wx.hideLoading();
                this.setData({ acting: '' });
                const msg = error && (error.errMsg || error.message) || '转发失败';
                if (String(msg).indexOf('cancel') === -1) {
                    wx.showToast({ title: String(msg).replace(/.*?fail:/, ''), icon: 'none' });
                }
            }
        },

        async onDisk() {
            if (this.data.acting || this._isEmpty()) return;
            this.setData({ acting: 'disk' });
            wx.showLoading({ title: '生成文件…', mask: true });
            try {
                const file = await this._makeCsv();
                await download.saveToDisk(file.filePath);
                wx.hideLoading();
                this.setData({ acting: '' });
                this.triggerEvent('close');
                wx.showToast({ title: '已保存到本地磁盘', icon: 'success' });
            } catch (error) {
                wx.hideLoading();
                this.setData({ acting: '' });
                const msg = error && (error.errMsg || error.message) || '保存失败';
                wx.showModal({
                    title: '保存失败',
                    content: String(msg).replace(/.*?fail:/, '') + '。请改用「转发文件到微信聊天」后在电脑上保存。',
                    showCancel: false,
                });
            }
        },

        onCopy() {
            if (this._isEmpty()) return;
            const text = this.data.mode === 'result'
                ? download.buildResultText(this.data.rows, this.data.title)
                : download.buildNumbersText(this.data.numbers, this.data.title);
            download.copyText(text).then(() => {
                this.triggerEvent('close');
                wx.showToast({ title: '已复制到剪贴板', icon: 'success' });
            }).catch(() => {
                wx.showToast({ title: '复制失败', icon: 'none' });
            });
        },

        async onImage() {
            if (this.data.acting || this._isEmpty()) return;
            const items = this._items();
            const perPage = 80;
            const totalPages = Math.ceil(items.length / perPage);
            this.setData({ acting: 'image' });
            wx.showLoading({ title: '生成图片…', mask: true });
            try {
                for (let p = 0; p < totalPages; p++) {
                    const pageItems = items.slice(p * perPage, (p + 1) * perPage);
                    await this._drawAndSave(pageItems, p + 1, totalPages);
                }
                wx.hideLoading();
                this.setData({ acting: '' });
                this.triggerEvent('close');
                wx.showToast({
                    title: totalPages > 1 ? '已保存 ' + totalPages + ' 张图片到相册' : '已保存到相册',
                    icon: 'success',
                });
            } catch (error) {
                wx.hideLoading();
                this.setData({ acting: '' });
                const msg = error && (error.errMsg || error.message) || '';
                if (String(msg).indexOf('auth') !== -1 || String(msg).indexOf('deny') !== -1) {
                    wx.showModal({
                        title: '需要相册权限',
                        content: '请允许本小程序保存图片到相册，否则无法保存到本地。',
                        confirmText: '去设置',
                        success: (res) => {
                            if (res.confirm && wx.openSetting) wx.openSetting();
                        },
                    });
                } else if (String(msg).indexOf('cancel') === -1) {
                    wx.showToast({ title: '保存图片失败', icon: 'none' });
                }
            }
        },

        _drawAndSave(pageItems, pageNo, totalPages) {
            const that = this;
            return new Promise(function (resolve, reject) {
                that.createSelectorQuery().select('#dlCanvas').fields({ node: true, size: true }).exec(function (res) {
                    if (!res || !res[0] || !res[0].node) {
                        reject({ errMsg: '画布初始化失败' });
                        return;
                    }
                    const canvas = res[0].node;
                    const ctx = canvas.getContext('2d');
                    const dpr = Math.min(wx.getSystemInfoSync().pixelRatio || 1, 2);
                    const W = 750;
                    const cols = 4;
                    const cellW = 172;
                    const cellH = 60;
                    const gapX = 14;
                    const gapY = 14;
                    const rows = Math.ceil(pageItems.length / cols);
                    const H = 220 + rows * (cellH + gapY) + 70;

                    canvas.width = W * dpr;
                    canvas.height = H * dpr;
                    ctx.scale(dpr, dpr);

                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(0, 0, W, H);

                    ctx.fillStyle = '#1a5fb4';
                    ctx.fillRect(0, 0, W, 120);
                    ctx.fillStyle = '#ffffff';
                    ctx.font = 'bold 34px sans-serif';
                    ctx.fillText(that.data.title || '磁带编号清单', 32, 66);
                    ctx.font = '22px sans-serif';
                    ctx.fillStyle = '#dbe8ff';
                    ctx.textAlign = 'right';
                    ctx.fillText('第 ' + pageNo + ' / ' + totalPages + ' 页', W - 32, 66);
                    ctx.textAlign = 'left';

                    ctx.fillStyle = '#4b5563';
                    ctx.font = '22px sans-serif';
                    ctx.fillText('登记人：' + (that.data.ownerName || '未署名'), 32, 162);
                    ctx.fillText('本页 ' + pageItems.length + ' 条', 32, 192);

                    for (let i = 0; i < pageItems.length; i++) {
                        const c = i % cols;
                        const r = Math.floor(i / cols);
                        const x = 32 + c * (cellW + gapX);
                        const y = 220 + r * (cellH + gapY);
                        ctx.fillStyle = '#eef4fb';
                        roundRect(ctx, x, y, cellW, cellH, 10);
                        ctx.fill();
                        ctx.textAlign = 'center';
                        const item = pageItems[i];
                        const no = that.data.mode === 'result' ? item.no : item;
                        ctx.fillStyle = '#1a5fb4';
                        ctx.font = 'bold 27px sans-serif';
                        ctx.fillText(String(no), x + cellW / 2, y + 38);
                        if (that.data.mode === 'result' && item.location) {
                            ctx.fillStyle = '#6b7280';
                            ctx.font = '18px sans-serif';
                            ctx.fillText(String(item.location).slice(0, 12), x + cellW / 2, y + 55);
                        }
                        ctx.textAlign = 'left';
                    }

                    ctx.fillStyle = '#9ca3af';
                    ctx.font = '20px sans-serif';
                    ctx.fillText('磁带管理助手', 32, H - 28);

                    wx.canvasToTempFilePath({
                        canvas: canvas,
                        success: function (r) {
                            wx.saveImageToPhotosAlbum({
                                filePath: r.tempFilePath,
                                success: resolve,
                                fail: reject,
                            });
                        },
                        fail: reject,
                    });
                });
            });
        },
    },
});
