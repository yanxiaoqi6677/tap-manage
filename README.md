# 磁带管理助手（微信小程序）

一物一码 · 库位直达 · 手机可办 · 动态盘点

一个用于磁带借还、盘点与库位登记的微信小程序。现场拍照识别 6 位磁带编号，按五段位置（柜位-架位-里外层-上下层-左右顺序）登记，与云端共享台账，并可一键同步到电脑端 Excel。

## 功能

| 模块 | 说明 |
| --- | --- |
| 扫描编号 · 登记位置 | 拍照识别编号，可"一盒一张"连拍多盘；选择保管状态与位置，批量写入台账 |
| 扫码枪快速通道 | 单盘快速识别，本地字形模板校验，颜色序列纠正倒序读取 |
| 磁带位置查询 | 输入或上传 Excel 批量查询编号对应位置，导出结果表 |
| 台账 / 借阅 / 逾期 | 台账查询、借还登记、逾期看板 |
| 清单与文档 | 生成编号清单文档，下载图片 / CSV |
| 云端协作 | 邮箱验证码登录，两人共享同一份云端台账，权限隔离 |

## 目录结构

```
miniprogram/   小程序源码（app.*、pages/、components/、utils/）
tests/         识别回归测试脚本（node *.test.js）
tools/         发布自检与版本工具
docs/          产品说明书（docx）与整理稿（md）
```

## 快速开始

1. 用微信开发者工具「导入项目」，目录选择 `miniprogram/`。
2. 配置云服务密钥（详见下节）。
3. 在开发者工具中编译预览；真机调试需打开调试器。

### 云服务密钥配置（重要）

`miniprogram/utils/cloud.js` 不写入任何真实密钥，运行时从 `miniprogram/utils/cloud.config.js` 读取。请按以下步骤操作：

```bash
cp miniprogram/utils/cloud.config.example.js miniprogram/utils/cloud.config.js
```

然后编辑 `cloud.config.js`，填入你自己的 `endpoint` 与 `publishableKey`（来自你的 WorkBuddy 应用后台）。该文件已在 `.gitignore` 中排除，**请勿提交**。

未配置时代码会回退到占位符 —— 界面可打开，但云数据库 / 登录 / 模型调用不可用。

## 识别方案

拍照识别不是传统 OCR，而是三层组合：

- **本地传统 CV 定位**（`utils/label-detect.js`、`photo-recognizer.js`）：HSV 色彩分割找出标签与 6 个色块，切槽放大拼版。颜色只用于定位与对账，不编码数字。
- **云端多模态视觉大模型读字**（`utils/recognizer.js`）：拼版图以 base64 发给视觉模型（默认 `glm-5.3-flash`），带专用提示词读 6 位编号。
- **本地字形模板校验 / 加速**（`utils/glyph-match.js`）：16×24 墨迹网格与本机模板比对；默认做校验器，本机模板学够后可本地直接出号。

## 开发与质量闸门

```bash
node tools/check-miniprogram.js     # 发布自检：语法/JSON/require/页面/包体
```

识别回归测试需要真实照片样本（`tests/fixtures/`），出于数据保密**未随仓库提供**。若你自有样本，按如下格式放入后即可运行：

- `tests/fixtures/<名称>.json`：`{ "width": W, "height": H, "truth": "6位编号", ... }`
- `tests/fixtures/<名称>.rgba`：同尺寸 RGBA 原始像素

然后：

```bash
node tools/gate.js            # 全量：自检 + 全部回归
node tools/gate.js --quick    # 只跑金标准
```

> 注意：`gate` 的结论分 A/B/C/D 级，详见根目录 `VERIFY-LEDGER.md`（如一并取得）。没有测试样本时 gate 会因缺 fixtures 失败，这属于预期，不代表代码有问题。

## 数据与安全

- 本仓库**不含任何真实台账 Excel、磁带编号清单、标签照片或编号真值** —— 这些属于业务数据，请勿提交。
- `miniprogram/utils/cloud.config.js`、`.wbapp_*`、`.genie`、`*.xlsx`、`*.rgba` 等已在 `.gitignore` 排除。
- 产品说明书中的【待补充】项为资料未提供、需产品责任方确认的内容。

## 版本

见 `miniprogram/utils/version.js`。

## 许可

【待补充】（请产品责任方确定开源许可后填写）
