// Pot 用 eval 加载，不能写 import/export；对外只暴露 tts()，返回 0-255 的数字数组。
const TOKEN_URL = "https://aip.baidubce.com/oauth/2.0/token";
const TTS_URL = "https://tsn.baidu.com/text2audio";
const DEFAULT_TIMEOUT_SECONDS = 15;

// 基础音库音量上限 9，精品/臻品 15；超了百度回 err_no 501，需自行钳位。
const BASIC_VOICE_IDS = [0, 1, 3, 4];
const BASIC_VOLUME_MAX = 9;
const FULL_VOLUME_MAX = 15;

// 这些错误码表示 token 无效，换 token 重试才有意义。
const TOKEN_INVALID_ERRNOS = [110, 111, 502];

let accessTokenCache = {
  apiKey: "",
  secretKey: "",
  token: "",
  expiresAt: 0,
};

// 下拉框传回字符串，统一转整数；空/小数/越界给默认值。
function readNumber(value, defaultValue, minimum, maximum) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return defaultValue;
  }

  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || !Number.isInteger(numberValue)) {
    return defaultValue;
  }
  if (numberValue < minimum || numberValue > maximum) {
    return defaultValue;
  }
  return numberValue;
}

// 音量单独处理：越界顶到音库上限，非数字才回默认。
function readVolume(value, volumeMax) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return 5;
  }

  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || !Number.isInteger(numberValue)) {
    return 5;
  }
  if (numberValue < 0) {
    return 0;
  }
  if (numberValue > volumeMax) {
    return volumeMax;
  }
  return numberValue;
}

// 只放行 mp3(3) 和 wav(6)，pcm 无文件头 Pot 解不了，其它按 mp3。
function readAudioFormat(value) {
  const audioFormat = readNumber(value, 3, 3, 6);
  if (audioFormat === 3 || audioFormat === 6) {
    return audioFormat;
  }
  return 3;
}

// 配置可能塞 null/数字，统一洗成去首尾空白的字符串。
function readText(value) {
  if (value === undefined || value === null) {
    return "";
  }
  return String(value).trim();
}

function readConfig(options) {
  const rawConfig =
    options && options.config && typeof options.config === "object"
      ? options.config
      : {};
  const apiKey = readText(rawConfig.apiKey);
  const secretKey = readText(rawConfig.secretKey);

  if (apiKey.length === 0) {
    throw "未填写 API Key，请到插件配置里填写";
  }
  if (secretKey.length === 0) {
    throw "未填写 Secret Key，请到插件配置里填写";
  }

  // 发音人编号范围大，但基础音库编号决定音量上限，先读出来。
  const per = readNumber(rawConfig.per, 0, 0, Number.MAX_SAFE_INTEGER);
  const volumeMax = BASIC_VOICE_IDS.includes(per)
    ? BASIC_VOLUME_MAX
    : FULL_VOLUME_MAX;

  return {
    apiKey,
    secretKey,
    per,
    spd: readNumber(rawConfig.spd, 5, 0, 15),
    pit: readNumber(rawConfig.pit, 5, 0, 15),
    vol: readVolume(rawConfig.vol, volumeMax),
    aue: readAudioFormat(rawConfig.aue),
    timeout: readNumber(rawConfig.timeout, DEFAULT_TIMEOUT_SECONDS, 1, 300),
  };
}

// 网络和表单能力由 Pot 从 utils 传入，缺失则尽早报错。
function readRuntime(options) {
  const runtimeUtils =
    options && options.utils && typeof options.utils === "object"
      ? options.utils
      : {};
  const tauriFetch = runtimeUtils.tauriFetch;
  const bodyFactory = runtimeUtils.http && runtimeUtils.http.Body;

  if (typeof tauriFetch !== "function") {
    throw "插件运行环境缺少网络请求能力，请更新 Pot 后重试";
  }
  if (!bodyFactory || typeof bodyFactory.form !== "function") {
    throw "插件运行环境缺少表单请求能力，请更新 Pot 后重试";
  }

  return { tauriFetch, bodyFactory };
}

// 新响应带 ok 字段，老的没有，退回看状态码。
function isSuccessfulResponse(response) {
  if (!response || typeof response !== "object") {
    return false;
  }
  if (typeof response.ok === "boolean") {
    return response.ok;
  }

  const status = Number(response.status);
  return status >= 200 && status < 300;
}

function getErrorMessage(error) {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (error === undefined || error === null) {
    return "未知错误";
  }
  return String(error);
}

// 抹掉错误里的 URL 和密钥，压掉换行，截断到 120 字。
function sanitizeErrorDetail(message) {
  const cleaned = String(message)
    .replace(/https?:\/\/\S+/gi, "<地址已隐藏>")
    .replace(
      /\b(client_secret|client_id|access_token|tok)=[^&\s]*/gi,
      "$1=<已隐藏>",
    )
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned;
}

// 超时与其余网络故障分开提示，其余附上清洗后的原因。
function describeNetworkFailure(error) {
  const message = getErrorMessage(error);
  const lowerMessage = message.toLowerCase();
  if (lowerMessage.includes("timeout") || lowerMessage.includes("timed out")) {
    return "请求超时，请检查网络或到插件配置中调大超时时间";
  }

  const detail = sanitizeErrorDetail(message);
  if (detail.length === 0) {
    return "网络请求失败，请检查网络连接后重试";
  }
  return `网络请求失败（${detail}），请检查网络连接后重试`;
}

// 密钥错误时百度回 error 字段，不是语音合成的 err_no。
function isCredentialError(data) {
  if (!data || typeof data !== "object") {
    return false;
  }

  const errorCode = String(data.error || "").toLowerCase();
  const description = String(data.error_description || "").toLowerCase();
  return (
    errorCode === "invalid_client" ||
    errorCode === "invalid_client_credentials" ||
    description.includes("unknown client id") ||
    description.includes("client secret")
  );
}

// 内部靠错误类型判断是否重试；userFacing 表示文案已写给终端用户。
function createFailure(message, detail) {
  const failure = new Error(message);
  failure.userFacing = true;
  if (detail) {
    Object.assign(failure, detail);
  }
  return failure;
}

function isTokenInvalidError(error) {
  return (
    error instanceof Error &&
    error.userFacing === true &&
    TOKEN_INVALID_ERRNOS.includes(Number(error.errNo))
  );
}

// token 仅成功时缓存，失败路径须主动清，避免拿着死 token 一直错。
function resetAccessTokenCache() {
  accessTokenCache = {
    apiKey: "",
    secretKey: "",
    token: "",
    expiresAt: 0,
  };
}

async function fetchAccessToken(config, tauriFetch) {
  const now = Date.now();
  const cacheMatches =
    accessTokenCache.apiKey === config.apiKey &&
    accessTokenCache.secretKey === config.secretKey;
  if (
    cacheMatches &&
    accessTokenCache.token &&
    now < accessTokenCache.expiresAt
  ) {
    return accessTokenCache.token;
  }

  let response;
  try {
    response = await tauriFetch(TOKEN_URL, {
      method: "POST",
      query: {
        grant_type: "client_credentials",
        client_id: config.apiKey,
        client_secret: config.secretKey,
      },
      timeout: config.timeout,
      responseType: 1,
    });
  } catch (error) {
    throw describeNetworkFailure(error);
  }

  const data =
    response && response.data && typeof response.data === "object"
      ? response.data
      : {};
  if (isCredentialError(data)) {
    throw "API Key / Secret Key 不正确，请到插件配置里检查后重试";
  }
  if (!isSuccessfulResponse(response)) {
    const status =
      response && response.status !== undefined ? response.status : "未知";
    throw `获取 access_token 的网络请求失败（HTTP 状态码：${status}）`;
  }
  if (data.error) {
    const detail = data.error_description || data.error;
    throw `获取 access_token 失败：${detail}`;
  }
  if (typeof data.access_token !== "string" || data.access_token.length === 0) {
    throw "获取 access_token 失败：响应中没有 access_token";
  }

  // 百度说 token 活一小时，提前 5 分钟当过期，避免踩边。
  const expiresIn = Number(data.expires_in);
  const validSeconds =
    Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
  accessTokenCache = {
    apiKey: config.apiKey,
    secretKey: config.secretKey,
    token: data.access_token,
    expiresAt: now + Math.max(validSeconds - 300, 0) * 1000,
  };
  return accessTokenCache.token;
}

// 设备标识随便给个不重样的串，长度卡 60 内。
function createCuid() {
  const timePart = Date.now().toString(36);
  const randomPart = Math.random().toString(36).slice(2, 12);
  return `pot-baidu-tts-${timePart}-${randomPart}`.slice(0, 60);
}

// 统一把响应数据转成普通数字数组，Pot 只认这个。
function toByteArray(data) {
  if (Array.isArray(data)) {
    return Array.from(Uint8Array.from(data));
  }
  if (data instanceof ArrayBuffer) {
    return Array.from(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return Array.from(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  if (typeof data === "string") {
    return Array.from(new TextEncoder().encode(data));
  }
  throw "语音合成失败：接口没有返回可识别的音频数据";
}

function decodeUtf8(bytes) {
  return new TextDecoder("utf-8").decode(Uint8Array.from(bytes));
}

// 失败时百度回 JSON，responseType=3 会当字节，先按 UTF-8 解出再判断。
function parseTtsError(bytes) {
  const responseText = decodeUtf8(bytes).trim();
  if (!responseText.startsWith("{")) {
    return null;
  }

  try {
    const data = JSON.parse(responseText);
    if (data && typeof data === "object" && data.err_no !== undefined) {
      return data;
    }
  } catch (error) {
    return null;
  }
  return null;
}

// 把百度 err_no 翻成中文提示，sn 保留供对账。
function describeTtsError(data) {
  const errorNumber = Number(data.err_no);
  const errorDescriptions = {
    6: "当前账号没有语音合成权限",
    13: "请求频率超过 QPS 限制",
    15: "请求并发数超过限制",
    16: "文本字数超过接口限制",
    18: "语音合成集群并发数超过限制",
    500: "输入内容不受支持或请求超时",
    501: "输入参数不正确",
    502: "access_token 验证失败、已过期或调用额度已用尽",
    503: "合成服务处理失败，文本中可能含有非 GBK 字符",
    513: "文本中含有接口不支持的特殊符号",
  };
  const description =
    errorDescriptions[errorNumber] ||
    data.err_msg ||
    "百度语音合成接口返回未知错误";
  const serialNumber =
    data.sn === undefined || data.sn === null || data.sn === ""
      ? "未提供"
      : String(data.sn);
  // 501 多半是基础音库音量超了，把话说透。
  const parameterHint =
    errorNumber === 501
      ? "。常见原因：基础音库（度小美/度小宇/度逍遥/度丫丫）的音量只支持 0-9，请调低音量或改用精品/臻品发音人。"
      : "";
  return `语音合成失败：${description}（err_no: ${data.err_no}；sn: ${serialNumber}）${parameterHint}`;
}

// 百度按 GBK 记长度，中文 2 字节、ASCII 1 字节，满 1024 别发。
function estimateGbkByteLength(text) {
  let byteLength = 0;
  for (const character of text) {
    byteLength += character.codePointAt(0) <= 127 ? 1 : 2;
  }
  return byteLength;
}

async function requestTts(text, accessToken, config, runtime) {
  // tex 手动编一次，Tauri Body.form() 再编一次，百度解两次正好对上。
  const formBody = runtime.bodyFactory.form({
    tex: encodeURIComponent(text),
    tok: accessToken,
    cuid: createCuid(),
    ctp: "1",
    lan: "zh",
    spd: String(config.spd),
    pit: String(config.pit),
    vol: String(config.vol),
    per: String(config.per),
    aue: String(config.aue),
  });

  let response;
  try {
    response = await runtime.tauriFetch(TTS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody,
      timeout: config.timeout,
      responseType: 3,
    });
  } catch (error) {
    throw describeNetworkFailure(error);
  }

  if (!isSuccessfulResponse(response)) {
    const status =
      response && response.status !== undefined ? response.status : "未知";
    throw `语音合成请求失败（HTTP 状态码：${status}）`;
  }

  // 音频和报错都是字节，先当报错试一把。
  const audioBytes = toByteArray(response.data);
  const ttsError = parseTtsError(audioBytes);
  if (ttsError) {
    throw createFailure(describeTtsError(ttsError), {
      errNo: Number(ttsError.err_no),
    });
  }
  if (audioBytes.length === 0) {
    throw "语音合成失败：接口返回了空音频";
  }
  return audioBytes;
}

async function tts(text, lang, options = {}) {
  try {
    const inputText = text === undefined || text === null ? "" : String(text);
    if (inputText.trim().length === 0) {
      throw "待合成文本为空";
    }

    const estimatedLength = estimateGbkByteLength(inputText);
    if (estimatedLength >= 1024) {
      throw `待合成文本过长：估算的 GBK 编码长度为 ${estimatedLength} 字节，必须小于 1024 字节，请缩短文本后重试`;
    }

    const config = readConfig(options);
    const runtime = readRuntime(options);
    const accessToken = await fetchAccessToken(config, runtime.tauriFetch);

    try {
      return await requestTts(inputText, accessToken, config, runtime);
    } catch (error) {
      // token 无效就清缓存换新 token 再试一次。
      if (!isTokenInvalidError(error)) {
        throw error;
      }
      resetAccessTokenCache();
      const freshToken = await fetchAccessToken(config, runtime.tauriFetch);
      return await requestTts(inputText, freshToken, config, runtime);
    }
  } catch (error) {
    // Pot 只显示字符串；已写好的用户文案原样抛出。
    if (typeof error === "string") {
      throw error;
    }
    if (error instanceof Error && error.userFacing) {
      throw error.message;
    }
    throw `百度语音合成失败：${getErrorMessage(error)}`;
  }
}
