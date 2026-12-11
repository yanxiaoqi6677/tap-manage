const {
    tapeTable, formatTime, isOverdue, overdueDays, dedupeByNo, formatLocation,
} = require('../../utils/store');

function decorate(item) {
    var loc = formatLocation(item);
    return {
        id: item.id,
        tapeNo: item.tapeNo,
        borrower: item.borrower || '',
        borrowHandler: item.borrowHandler || '',
        purpose: item.borrowPurpose || '',
        borrowTimeText: formatTime(item.borrowTime),
        dueTimeText: formatTime(item.dueTime),
        overdue: isOverdue(item),
        overdueDays: overdueDays(item),
        location: loc,
        ownerName: item.ownerName || '',
    };
}

Page({
    data: {
        loading: true,
        error: '',
        filter: 'overdue',
        overdueCount: 0,
        borrowedCount: 0,
        overdueList: [],
        borrowedList: [],
        list: [],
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
        const borrowed = dedupeByNo(data).filter(function (item) {
            return item.status === '借阅中' && !item.returnTime;
        }).map(decorate);
        const overdue = borrowed.filter(function (item) {
            return item.overdue;
        });
        this.setData({
            loading: false,
            borrowedList: borrowed,
            overdueList: overdue,
            overdueCount: overdue.length,
            borrowedCount: borrowed.length,
            list: this.data.filter === 'overdue' ? overdue : borrowed,
        });
    },

    onFilter(e) {
        const filter = e.currentTarget.dataset.filter;
        this.setData({
            filter,
            list: filter === 'overdue' ? this.data.overdueList : this.data.borrowedList,
        });
    },

    goReturn(e) {
        const no = e.currentTarget.dataset.tapeno;
        wx.navigateTo({ url: '/pages/return/return?tapeNo=' + no });
    },
});
