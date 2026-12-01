# 上架清单

从「能跑」到「在市场里能被搜到」还差几步。按顺序做即可。

## 0. 上架前必须改的地方

| 位置 | 现状 | 要改成 |
| --- | --- | --- |
| `package.json` → `publisher` | `wangjiahao111` | 你在 [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage) 创建的 publisher ID，**必须完全一致** |
| `package.json` → `repository` | 缺失 | 你的 Git 仓库地址（缺失只会警告，但 README 里的相对链接会失效） |
| `package.json` → `displayName` | `微信读书 · 状态栏摸鱼` | ⚠️ 见下方「品牌风险」，建议改成不含第三方商标的名字 |
| `LICENSE` | MIT / wangjiahao111 | 确认署名 |

### 品牌风险（重要）

市场审核对「使用他人商标作为名称」比较敏感，`displayName` 直接叫「微信读书」有被拒或要求更名的可能。两种处理：

1. 保守：`displayName` 改成 `摸鱼阅读器 · 状态栏读书`，把「兼容微信读书网页版」放进 description 里说明。
2. 激进：保留现名，接受可能被要求整改。

description 里同样避免出现「官方」「授权」这类暗示。

### 合规风险

这个插件会读取用户自己账号的正文并缓存到本地。审核不一定会拦，但上架后要能自证定位：

- README 的「隐私与合规」段落保留（已写明只读、不外传、不分发、不绕过付费墙）。
- 不要在任何宣传里出现「下载全书」「免费看付费书」「破解」这类措辞。
- 如果审核问询，回复口径：个人离线阅读工具，数据只在本机，需要用户自己的有效账号与会员权限。

## 1. 准备账号

```bash
# 装打包工具（不需要全局安装）
npx @vscode/vsce --version

# 登录（会打开浏览器拿 token；也可以直接用 -p <token>）
npx @vscode/vsce login <publisher-id>
```

token 在 Azure DevOps 的 Personal Access Tokens 里创建，scope 选 **Marketplace → Manage**。

## 2. 本地验证

```bash
npm install
npm run compile
npm test          # 68+ 项回归，必须全绿
npm run icon      # 改了图标设计才需要跑
```

F5 起一个扩展宿主窗口，跑一遍主流程：

- 扫码登录 → 展开书架 → 点章节 → 状态栏出字 → 翻页
- 缓存整本（挑一本短的）→ 导出五种格式各一次
- 打开一个本地 txt（含 GBK 编码的）→ 翻页 → 导出 epub
- 快捷键设置里改一个键 → 确认立即生效 → 清除回默认

## 3. 打包

```bash
# 还没填 repository 时加 --allow-missing-repository 绕过告警（只影响 README 里的相对链接检查）
npx @vscode/vsce package --allow-missing-repository
```

产出 `weread-moyu-0.2.0.vsix`（约 3 MB / 142 个文件）。检查包里没有多余文件：

```bash
npx @vscode/vsce ls
```

预期包含：`out/**`、`media/**`、`node_modules/playwright-core/**`（约 11 MB 未压缩）、`README.md`、`CHANGELOG.md`、`LICENSE`、`docs/internals.md`、`package.json`。

> ⚠️ 不要用 `--no-dependencies`。那样打出来的包只有 109 KB，`playwright-core` 不在里面，装上后取正文会直接报 `Cannot find module 'playwright-core'`。
>
> `playwright-core` 本身就有十几 MB，这是取正文的硬依赖，去掉插件就跑不起来。想瘦身只能改成直接连 CDP，工作量大，暂不做。

本地安装验证：

```bash
code --install-extension weread-moyu-0.2.0.vsix
```

## 4. 发布

```bash
npx @vscode/vsce publish
```

或先在网页上手动上传 vsix：manage 页面 → 你的扩展 → **New extension → Visual Studio Code**。

首次发布会让你确认 README 会被公开展示。

## 5. 发布后

- 版本号升了要同步更新 `CHANGELOG.md`，市场详情页的 Changelog 页签直接读它。
- 图标改动后重新 `npm run icon` 再打包。
- 市场页面截图建议放在 README 顶部（`![...](docs/images/xxx.png)`），至少三张：书架、状态栏、导出格式选择。

## 检查表

- [ ] publisher / repository 填的是真值
- [ ] displayName 不含第三方商标（或已接受风险）
- [ ] `npm test` 全绿
- [ ] vsix 本地装过一遍，主流程走通
- [ ] README 的「隐私与合规」还在
- [ ] CHANGELOG 有本次版本的条目
- [ ] 图标是 128×128 PNG
