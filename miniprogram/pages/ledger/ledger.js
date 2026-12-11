const {
    tapeTable, findByTapeNo, formatTime, isOverdue, overdueDays, dedupeByNo, formatLocation,
} = require('../../utils/store');

function decorate(item) {
    var status = item.status || '';
    var cls = '';
    if (status === '借阅中') cls = 'status-borrowed';
    else if (status === '遗失' || status === '报废') cls = 'status-danger';
    else cls = 'status-ok';
    var loc = formatLocation(item, ' - ');
    return {
        id: item.id,
        tapeNo: item.tapeNo,
        status: status,
        statusClass: cls,
        location: loc || '未定位',
        remark: item.remark || '',
        ownerName: item.ownerName || '',
        updatedAt: (item.updatedAt || '').slice(0, 10),
        borrower: item.borrower || '',
        borrowPurpose: item.borrowPurpose || '',
        borrowHandler: item.borrowHandler || '',
        borrowTimeText: formatTime(item.borrowTime),
        dueTimeText: formatTime(item.dueTime),
        returnTimeText: formatTime(item.returnTime),
        returnHandler: item.returnHandler || '',
        returnRemark: item.returnRemark || '',
        hasBorrow: !!item.borrowTime,
        hasReturn: !!item.returnTime,
        overdue: isOverdue(item),
        overdueDays: overdueDays(item),
    };
}

function applyFilter(list, filter) {
    if (filter === 'borrowed') {
        return list.filter(function (item) { return item.status === '借阅中'; });
    }
    if (filter === 'inCabinet') {
        return list.filter(function (item) { return item.status === '在柜'; });
    }
    if (filter === 'overdue') {
        return list.filter(function (item) { return item.overdue; });
    }
    return list;
}

Page({
    data: {
        keyword: '',
        list: [],
        searched: [],
        all: [],
        filter: 'all',
        loading: true,
        error: '',
    },

    onLoad(options) {
        const map = { inCabinet: 'inCabinet', borrowed: 'borrowed', overdue: 'overdue' };
        const incoming = options && options.filter;
        if (incoming) {
            this.setData({ filter: map[incoming] || 'all' });
        }
    },

    async onShow() {
        await this.loadAll();
    },

    async loadAll() {
        this.setData({ loading: true, error: '' });
        const { data, error } = await tapeTable.list();
        if (error) {
            this.setData({ loading: false, error: '加载失败：' + (error.message || '请重试') });
            return;
        }
        const uniqueData = dedupeByNo(data);
        const decorated = uniqueData.map(decorate);
        this.setData({
            loading: false,
            all: uniqueData,
            searched: decorated,
            list: applyFilter(decorated, this.data.filter),
        });
    },

    onKeywordInput(event) {
        this.setData({ keyword: event.detail.value });
    },

    onFilter(e) {
        const filter = e.currentTarget.dataset.filter;
        this.setData({ filter, list: applyFilter(this.data.searched, filter) });
    },

    async doSearch() {
        const keyword = (this.data.keyword || '').trim();
        let searched;
        if (keyword === '') {
            searched = dedupeByNo(this.data.all).map(decorate);
        } else if (/^\d{6}$/.test(keyword)) {
            const { data, error } = await findByTapeNo(keyword);
            if (error) {
                wx.showToast({ title: '查询失败', icon: 'none' });
                return;
            }
            searched = data.map(decorate);
        } else {
            searched = this.data.all.filter(function (item) {
                return (item.tapeNo || '').indexOf(keyword) >= 0 ||
                    (item.remark || '').indexOf(keyword) >= 0 ||
                    (item.cabinet || '').indexOf(keyword) >= 0 ||
                    (item.borrower || '').indexOf(keyword) >= 0;
            }).map(decorate);
        }
        this.setData({ searched, list: applyFilter(searched, this.data.filter) });
    },
});
