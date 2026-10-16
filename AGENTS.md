# AGENTS.md

## 项目

Pot 的百度 TTS 插件，调用百度「短文本在线合成」API。交付物：`main.js`、`info.json`、`baidu.svg`，打包为 `.potext`。

- 百度 API 文档: <https://cloud.baidu.com/doc/SPEECH/s/mlbxh7xie>
- Pot 插件文档: <https://pot-app.com/docs/guide/plugin>

## 硬性约束

- 无构建系统，无 npm，无 import/export。Pot 用 `eval()` 加载 `main.js`
- 必须定义全局 `async function tts(text, lang, options = {})`
- 返回值必须是 `number[]`（0-255），Pot 播放端 `new Uint8Array(data).buffer`
- 抛字符串，不抛 Error 对象（Pot 只显示字符串）

## Pot 注入的运行时

`options.config` 为用户配置，`options.utils` 为工具：

| 成员 | 说明 |
|------|------|
| `utils.tauriFetch` | Tauri v1 `http.fetch`，选项 `{ method, headers, body, query, timeout, responseType }` |
| `utils.http.Body` | `form()` / `text()` / `json()` |

`responseType`: 1=JSON, 2=Text, 3=Binary。**timeout 单位是秒**。

## 踩坑记录

1. **`Body.form()` 只接受字符串值**。传数字 Rust 侧反序列化失败，表现为网络错误。所有字段 `String()` 转换
2. **responseType=3 时错误响应也是字节**。百度返回 JSON 错误，需 UTF-8 解码后 `JSON.parse` 检查 `err_no`
3. **Pot select 组件传字符串**。`"5"` 不是 `5`，读配置需 `Number()` + 范围校验，越界回退默认值
4. **JS 对象纯数字 key 强制升序**。`info.json` 用 `"5.0"` 保序（Pot 取首项作默认），`Number("5.0")` 无损
5. **基础音库 (per=0/1/3/4) 音量上限 9**，超限百度报 501。插件按发音人钳位
6. **PCM (aue=4/5) 无声**。Pot `decodeAudioData` 无错误回调，只放行 mp3(3) 和 wav(6)
7. **tex 只需一次手动 `encodeURIComponent`**。Tauri `Body.form()` 自动编码第二次，百度解两次。编两次中文变逐字念，不编 `+/%` 被解坏
8. **PowerShell `Compress-Archive` 打包 Pot 无法解压**。用 Python `zipfile` + `ZIP_STORED`，三文件放 zip 根目录
9. **`.potext` 文件名决定安装目录名**，与 `info.json` 中 id 保持一致

## 验证

无测试框架，不加测试框架。改代码后：

1. `node --check main.js`
2. 检查 info.json 每个 needs key 在 main.js 中有对应读取，icon 存在，JSON 合法
3. 行为回归：系统临时目录写 Node 脚本，`eval(source + '; tts;')`，stub `tauriFetch`。覆盖：正常路径、请求内容（单次编码 tex、全字符串 form、responseType、timeout）、配置回退、所有错误分支、token 缓存
4. 全绿才交付

## 百度 API 速查

| 项目 | 值 |
|------|-----|
| 控制台 | <https://console.bce.baidu.com/ai-engine/speech/overview/index?type=1> |
| 鉴权 | `POST https://aip.baidubce.com/oauth/2.0/token`，`grant_type=client_credentials&client_id=&client_secret=` |
| 合成 | `POST https://tsn.baidu.com/text2audio`，表单提交 |
| 必填 | tex（一次 encodeURIComponent）、tok、cuid（≤60字符随机串）、ctp=1、lan=zh |
| 可选 | spd/pit/vol 0-15 默认 5（基础音库 vol 上限 9）；per；aue 3=mp3 6=wav |
| 文本限制 | < 1024 GBK 字节 |
| Token 缓存 | expires_in 提前 5 分钟过期；绑定凭据，换 key 重取 |

常见 err_no：500 超时/不支持、501 参数错（先查基础音库音量）、502 token 失效、503 非 GBK 字符、513 特殊符号、6 无权限、13 QPS 超限。错误提示保留 err_no 和 sn，指向可操作的修复方案。

## 打包

`main.js`、`info.json`、`baidu.svg` 放 zip 根目录，重命名为 `plugin.com.pot-app.baidu_tts.potext`。本地打包用 Python `zipfile` STORED。GitHub Actions push 自动构建，tag 触发 Release。
