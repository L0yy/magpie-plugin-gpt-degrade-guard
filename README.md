# GPT 降智自动停用

Magpie 插件。定时检测官方 ChatGPT 订阅账号的模型是否降智；确认降智后自动停用账号 24 小时，到期自动恢复。

## 安装

在 Magpie 中执行：

```sh
magpie plugin add github:L0yy/magpie-plugin-gpt-degrade-guard
```

Docker 环境中在容器内执行同一条命令，然后重新打开插件页面。

## 首次使用：保存管理密钥

自动停用和恢复账号需要一把 Magpie 管理密钥。只需配置一次，不用手动修改文件。

1. 打开 Magpie 的「网关 → 网关密钥」，新建一把密钥并复制完整值。
2. 打开这把密钥所在行的菜单 →「高级」，把「管理 Magpie」设为「仅本机 / From this computer」。
3. 打开「GPT 降智自动停用」页面，把密钥粘贴到「管理 Magpie 密钥」并点击「保存密钥」。

如果之前已经给旧插件配置过管理密钥或环境变量，新插件会自动沿用。

如果当前 Magpie 版本没有显示网关密钥入口，可以在终端执行：

```sh
magpie gateway-key add "gpt-degrade-guard-admin"
magpie gateway-key list
magpie gateway-key admin <id> local
```

第一条命令会打印完整密钥，把 `<id>` 换成列表中对应的密钥 id，然后把密钥粘贴到插件页面。

## 使用

1. 在「检测模型」中勾选要检测的模型，默认勾选 `gpt-6.1-sol`。
2. 填写「定时任务」的五字段 Cron 表达式（北京时间），例如 `0 */6 * * *` 表示每 6 小时一次；留空则关闭定时检测。
3. 「连续 529 次数」可设为 1 至 10，默认 3。
4. 点击「保存设置」启用定时检测，或点击「立即检测」运行一次。

## 检测方式

同一批次最多并行检测 5 个账号。同一账号的模型按顺序检测。每个账号的每个模型在未遇到 529 时最多向 Magpie 提交两次推理请求，固定使用同一账号和模型。若模型支持 low 推理档位，优先使用该档位。

1. TraceOne 一次请求生成 48 对数字和品牌，使用本地 Codex 评分器。识别为目标模型显示「正常」，识别为其他非 Luna 模型显示「未降智」。
2. 如未能归因、回答格式不符或指向 Luna，再发一次 ModelTrace 单题，取 180 个有效数字评分。仅检测 TraceOne 已收录的非 Luna 模型，GPT-5.4 和 GPT-5.5 不参与检测。
3. 两种方法都确认 Luna 或连续 529 达到配置次数时自动停用账号 24 小时。只有一种方法指向 Luna 或仍无法归因时显示「指纹未确认」，账号保持启用。到期恢复后会单独检测，也可以提前手动启用。

仅 HTTP 529 会重试当前题目。计数在成功后清零，不跨账号、模型或批次。默认连续 3 次 529 即按降智停用，最坏情况下主检测和兜底合计 6 次请求。529 表示过载，单独作为停用策略，不能证明模型身份。

每次请求最多等待 60 秒，等待正文或正文停滞上限为 45 秒。插件请求的 max_tokens 为 1024。网关连接失败、超时、429 均不重试，不触发停用。宿主内部重试和实际用量由上游决定。

指纹只反映回答特征。TraceOne 的支持分不能当作概率，页面显示识别结果和有效对数。ModelTrace 单题是本插件的精简方案，其评分与上游三题评测不可直接比较。

## 致谢

- [TraceOne](https://github.com/wangchao0708/TraceOne/tree/b0e0649a5032902d3656e17bc3977d5412bade2d) 提供 Codex 提示词、评分器和参考库，见 `vendor/traceone/LICENSE` 和 `vendor/traceone/NOTICE.md`。
- [ModelTrace](https://github.com/xqy2006/ModelTrace) 提供数字指纹算法与参考库，见 `vendor/LICENSE.ModelTrace`。流式采样参考了 [dubias](https://github.com/Ikaleio/dubias)。
- [gpt 降智指纹批检](https://github.com/dwy124610/model-trace-batch) 提供旧版 Magpie 插件，见 `old/LICENSE`。
