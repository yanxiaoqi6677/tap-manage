// 颜色标定页：拍一盒/多盒清晰的磁带，输入对应编号，学习「颜色→数字」映射。
// 标定后，识别时可直接读颜色还原编号，不受拍摄朝向与模型波动影响。
const { chooseImage, rotateImage, normalizeError } = require('../../utils/recognizer');
const colorApi = require('../../utils/color-recognizer');
const colorVerify = require('../../utils/color-verify');

Page({
    data: {
        imagePath: '',
        boxes: [],          // 采样到的盒子：[{ colors:[6个颜色名], keys:[6个key] }]
        inputs: [],         // 用户输入的编号数组，与 boxes 一一对应
        learnedDigits: [],  // 已学习的数字
        sampleCount: 0,
        busy: false,
        rotate: -90,        // 拍摄朝向：-90 或 90，可切换
    },

    onLoad() {
        this.refreshInfo();
    },

    refreshInfo() {
        const info = colorApi.getColorMapInfo();
        this.setData({
            learnedDigits: info.learnedDigits,
            sampleCount: info.sampleCount,
        });
    },

    onRotateToggle() {
        this.setData({ rotate: this.data.rotate === -90 ? 90 : -90, boxes: [], inputs: [] });
    },

    async onTakePhoto() {
        if (this.data.busy) return;
        const { data: session } = await getApp().ensureSession();
        if (!session) {
            wx.showToast({ title: '请先登录', icon: 'none' });
            return;
        }
        this.setData({ busy: true });
        wx.showLoading({ title: '采样中…', mask: true });
        try {
            let path = await chooseImage(['camera', 'album']);
            // 先旋转转正再采样
            try {
                path = await rotateImage(path, this.data.rotate, 1200);
            } catch (e) {
                // 旋转失败用原图
            }
            const sample = await colorApi.sampleImageBlocks(path);
            wx.hideLoading();
            this.setData({ busy: false });
            if (!sample.boxes.length) {
                wx.showModal({
                    title: '未找到色块',
                    content: '请用「换方向」后再拍，或确认照片中磁带标签清晰、无强反光。',
                    showCancel: false,
                });
                return;
            }
            const boxes = sample.boxes.map(function (b) {
                return {
                    colors: b.blocks.map(function (x) { return x.name; }),
                    swatches: b.blocks.map(function (x, idx) {
                        return { name: x.name, cls: colorApi.colorSlug(x.name), idx: idx };
                    }),
                    keys: b.blocks.map(function (x) { return x.key; }),
                };
            });
            this.setData({
                imagePath: path,
                boxes: boxes,
                inputs: boxes.map(function () { return ''; }),
            });
            wx.showToast({ title: '采到 ' + boxes.length + ' 盒，请填编号', icon: 'success' });
        } catch (error) {
            wx.hideLoading();
            this.setData({ busy: false });
            const issue = normalizeError(error, 'sample');
            wx.showToast({ title: issue.message, icon: 'none' });
        }
    },

    onInputNumber(e) {
        const index = Number(e.currentTarget.dataset.index);
        const inputs = this.data.inputs.slice();
        inputs[index] = e.detail.value;
        this.setData({ inputs: inputs });
    },

    async onCalibrate() {
        if (this.data.busy) return;
        const numbers = this.data.inputs.filter(function (n) { return /^\d{6}$/.test(String(n || '').trim()); });
        if (numbers.length === 0) {
            wx.showToast({ title: '请至少填写一个 6 位编号', icon: 'none' });
            return;
        }
        if (numbers.length !== this.data.boxes.length) {
            wx.showModal({
                title: '编号数量不符',
                content: '采到 ' + this.data.boxes.length + ' 盒，但填了 ' + numbers.length + ' 个编号。请按顺序逐盒填写。',
                showCancel: false,
            });
            return;
        }
        this.setData({ busy: true });
        wx.showLoading({ title: '学习中…', mask: true });
        try {
            const result = await colorApi.calibrate(this.data.imagePath, numbers);
            wx.hideLoading();
            this.setData({ busy: false });
            this.refreshInfo();
            let content = result.message + '\n已掌握数字：' + (result.learnedDigits.join('、') || '无');
            if (result.conflicts.length) {
                content += '\n\n有 ' + result.conflicts.length + ' 处颜色对应冲突，该颜色已按首次标定为准；如识别有误请重新标定。';
            }
            wx.showModal({ title: '标定完成', content: content, showCancel: false });
            if (result.ok) this.setData({ boxes: [], inputs: [] });
        } catch (error) {
            wx.hideLoading();
            this.setData({ busy: false });
            wx.showToast({ title: '标定失败：' + (error.message || '请重试'), icon: 'none' });
        }
    },

    onReset() {
        wx.showModal({
            title: '重置颜色映射',
            content: '将清空已学习的颜色对应关系，需要重新标定。确定继续？',
            success: (res) => {
                if (res.confirm) {
                    colorApi.resetColorMap();
                    // 同时清空交叉校验用的调色板，避免旧的错误色被继续沿用
                    colorVerify.resetPrototypes();
                    this.setData({ boxes: [], inputs: [] });
                    this.refreshInfo();
                    wx.showToast({ title: '已重置', icon: 'success' });
                }
            },
        });
    },
});
