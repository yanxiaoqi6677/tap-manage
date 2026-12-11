// 云服务唯一客户端：endpoint / publishableKey 来自公开配置（可随源码发布）。
// 小程序用 /miniprogram 子路径工厂，并用诊断适配器包裹 wx。
//
// 关键约束：本模块必须始终导出一个满足 cloud.database.from 契约的客户端。
// 预览沙箱 / 构建环境若因模块解析或 wx 差异导致 SDK 初始化失败，不能用顶层 throw
// 把整个模块变成空导出（那样调用方拿到的 cloud 会是 undefined）。改为导出降级客户端，
// 让页面能正常启动并把不可用原因以 error 的形式返回给调用方。

const { createDiagnosticWx } = require('./workbuddy-cloud-diagnostics');

function readPublicConfig() {
    let config;
    try {
        // 本地开发可用 cloud.config.js 覆盖（该文件被 gitignore 排除）。
        config = require('./cloud.config');
    } catch (e) {
        // 发布/预览环境没有本地配置，回退到随源码发布的公开配置。
        config = require('./cloud.public.config');
    }
    if (!config || typeof config.publishableKey !== 'string' || !/^wbpk_/.test(config.publishableKey)) {
        throw new Error('云服务公开配置缺失或无效：publishableKey 必须以 wbpk_ 开头');
    }
    return config;
}

// 让 Promise 风格调用在降级时也能安全返回 { data, error } / 空集合，
// 页面只读 error.message 展示，不会因为缺方法而崩溃。
function safeQuery(error) {
    const query = {};
    const chain = ['select', 'eq', 'order', 'in', 'limit', 'update', 'insert', 'delete'];
    chain.forEach(function (name) {
        query[name] = function () { return query; };
    });
    query.then = function (resolve) {
        return Promise.resolve({ data: [], error: error }).then(resolve);
    };
    return query;
}

function createFallbackClient(reason) {
    const message = '云服务当前不可用：' + (reason && reason.message ? reason.message : String(reason));
    const fail = function () {
        return Promise.resolve({ data: null, error: { code: 'CLOUD_UNAVAILABLE', message: message } });
    };
    return {
        __fallback: true,
        __reason: message,
        database: { from: function () { return safeQuery({ code: 'CLOUD_UNAVAILABLE', message: message }); } },
        auth: {
            getSession: function () { return Promise.resolve({ session: null, error: null }); },
            signOut: function () { return Promise.resolve({ error: null }); },
            sendOtp: fail,
            verifyOtp: fail,
            getAccessToken: fail,
        },
        llm: {
            models: { list: function () { return Promise.resolve({ data: [], error: { message: message } }); } },
            chat: { completions: { create: fail } },
        },
        storage: { upload: fail, download: fail },
    };
}

function createCloud() {
    try {
        const { createMiniProgramWorkBuddyCloud } = require('@tencent-ai/workbuddy-cloud-sdk/miniprogram');
        if (typeof createMiniProgramWorkBuddyCloud !== 'function') {
            throw new Error('SDK 未导出 createMiniProgramWorkBuddyCloud');
        }
        if (typeof wx === 'undefined' || !wx) {
            throw new Error('未找到全局 wx 对象');
        }
        const publicConfig = readPublicConfig();
        const client = createMiniProgramWorkBuddyCloud({
            endpoint: publicConfig.endpoint,
            publishableKey: publicConfig.publishableKey,
            workBuddyOAuthClientId: publicConfig.workBuddyOAuthClientId,
            wx: createDiagnosticWx(wx),
        });
        if (!client || !client.database || typeof client.database.from !== 'function') {
            throw new Error('SDK 返回的客户端缺少 cloud.database.from');
        }
        return client;
    } catch (error) {
        // 不抛出：保证模块始终有导出，且 cloud 满足数据库访问契约。
        console.error('[WorkBuddy Cloud] 初始化失败，已降级为空客户端', error && error.message ? error.message : error);
        return createFallbackClient(error);
    }
}

const cloud = createCloud();

module.exports = { cloud };
