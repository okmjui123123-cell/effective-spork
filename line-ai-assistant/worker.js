/**
 * LINE AI 助手 — Cloudflare Worker
 *
 * 收到 LINE 的訊息後交給 Cloudflare Workers AI 產生回覆，
 * 再用 LINE 的「回覆訊息」(reply) API 回傳。
 *
 * 兩邊都是免費的：
 *   - LINE 的回覆訊息不計入免費方案的每月推播額度
 *   - Workers AI 免費方案每天有 10,000 neurons，用完只會回錯誤，不會被收費
 *
 * 需要的環境變數（在 Cloudflare 後台設為 Secret）：
 *   LINE_CHANNEL_SECRET        — 驗證 webhook 來源
 *   LINE_CHANNEL_ACCESS_TOKEN  — 呼叫 LINE reply API
 *
 * 需要的 binding：
 *   AI — Workers AI（在 Settings → Bindings 新增）
 *
 * 選用的 KV binding（沒綁定時就變成單次問答、不記得前文）：
 *   CHAT_HISTORY — 記住每個使用者最近幾輪對話
 *
 * 這支程式刻意寫成單一檔案、不依賴 npm 套件，
 * 這樣可以直接貼到 Cloudflare 後台編輯器部署，不需要安裝任何工具。
 */

const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";

// 小模型比較省 neurons，免費額度能撐比較多則訊息
const MODEL = "@cf/meta/llama-3.2-3b-instruct";
const MAX_TOKENS = 512;
const LINE_MAX_TEXT_LENGTH = 5000;

// 記住最近幾則訊息（使用者 + 助手各算一則），以及保留多久
const MAX_HISTORY_MESSAGES = 20;
const HISTORY_TTL_SECONDS = 60 * 60 * 24;

const SYSTEM_PROMPT = `你是一個透過 LINE 跟使用者對話的個人助理。

回答規則：
- 一律使用繁體中文（台灣用語）
- 簡潔直接，控制在 LINE 訊息好讀的長度，通常三到五句話以內
- 不要使用 Markdown 語法（LINE 不會渲染），需要條列時用「・」開頭
- 不確定的事情就說不確定，不要編造
- 訊息裡若附有「即時資料」，一律以那份資料為準來回答，不要用你記憶中的舊資料
- 沒有附即時資料、而問題需要即時資訊時（例如股價），說明你沒有那項資料的來源`;

// --- 即時天氣 ---------------------------------------------------------------
// 資料來源 Open-Meteo，免費且不需要申請金鑰

const WEATHER_API_URL = "https://api.open-meteo.com/v1/forecast";

const WEATHER_KEYWORDS = [
  "天氣", "氣溫", "溫度", "幾度", "下雨", "降雨", "雨傘",
  "冷不冷", "熱不熱", "會冷", "會熱", "寒流", "颱風", "紫外線",
];

// 問句沒指定地點時，預設用第一筆
const LOCATIONS = [
  { name: "彰化", lat: 24.0518, lon: 120.5161 },
  { name: "台北", lat: 25.033, lon: 121.5654 },
  { name: "新北", lat: 25.0169, lon: 121.4628 },
  { name: "桃園", lat: 24.9936, lon: 121.301 },
  { name: "新竹", lat: 24.8138, lon: 120.9675 },
  { name: "苗栗", lat: 24.5602, lon: 120.8214 },
  { name: "台中", lat: 24.1477, lon: 120.6736 },
  { name: "南投", lat: 23.9609, lon: 120.9719 },
  { name: "雲林", lat: 23.7092, lon: 120.4313 },
  { name: "嘉義", lat: 23.4801, lon: 120.4491 },
  { name: "台南", lat: 22.9999, lon: 120.2269 },
  { name: "高雄", lat: 22.6273, lon: 120.3014 },
  { name: "屏東", lat: 22.5519, lon: 120.5487 },
  { name: "基隆", lat: 25.1276, lon: 121.7392 },
  { name: "宜蘭", lat: 24.7021, lon: 121.7378 },
  { name: "花蓮", lat: 23.9871, lon: 121.6015 },
  { name: "台東", lat: 22.7583, lon: 121.1444 },
  { name: "澎湖", lat: 23.5711, lon: 119.5793 },
  { name: "金門", lat: 24.4321, lon: 118.3171 },
];

// WMO weather code 對照表
const WEATHER_CODES = {
  0: "晴朗", 1: "大致晴朗", 2: "多雲時晴", 3: "陰天",
  45: "有霧", 48: "凍霧",
  51: "毛毛雨", 53: "毛毛雨", 55: "毛毛雨較大",
  56: "凍毛毛雨", 57: "凍毛毛雨",
  61: "小雨", 63: "中雨", 65: "大雨",
  66: "凍雨", 67: "凍雨",
  71: "小雪", 73: "中雪", 75: "大雪", 77: "雪粒",
  80: "短暫陣雨", 81: "陣雨", 82: "強陣雨",
  85: "陣雪", 86: "強陣雪",
  95: "雷雨", 96: "雷雨伴冰雹", 99: "劇烈雷雨伴冰雹",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/export") {
      return handleExport(request, env);
    }

    if (request.method !== "POST") {
      return new Response("LINE AI assistant is running.", { status: 200 });
    }

    const body = await request.text();
    const signature = request.headers.get("x-line-signature");

    if (!(await isValidSignature(body, signature, env.LINE_CHANNEL_SECRET))) {
      return new Response("Invalid signature", { status: 401 });
    }

    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    for (const event of payload.events ?? []) {
      if (event.type !== "message") continue;

      // 先回 200 給 LINE，避免 webhook 逾時；實際處理在背景繼續跑
      if (event.message?.type === "text") {
        ctx.waitUntil(handleTextMessage(event, env, request.url));
      } else if (event.message?.type === "image") {
        ctx.waitUntil(handleImageMessage(event, env));
      }
    }

    return new Response("OK", { status: 200 });
  },
};

async function isValidSignature(body, signature, channelSecret) {
  if (!signature || !channelSecret) return false;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(channelSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));

  return timingSafeEqual(expected, signature);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function handleTextMessage(event, env, requestUrl) {
  const userId = event.source?.userId;
  const userText = event.message.text;

  try {
    // 記帳指令先攔截，不經過 AI，也不寫進聊天記錄
    const expenseReply = await handleExpenseCommand(
      userText,
      userId,
      env,
      requestUrl
    );
    if (expenseReply) {
      await replyToLine(event.replyToken, expenseReply, env);
      return;
    }

    const history = await loadHistory(env, userId);
    const messages = [...history, { role: "user", content: userText }];

    // 即時資料只放進這次的 system prompt，不存進對話記錄，免得下次拿到過期的數字
    const liveData = await fetchLiveData(userText);
    const reply = await askAI(messages, env, liveData);

    await replyToLine(event.replyToken, reply, env);
    await saveHistory(env, userId, [
      ...messages,
      { role: "assistant", content: reply },
    ]);
  } catch (err) {
    console.error("handleTextMessage failed:", err);
    await replyToLine(event.replyToken, errorMessageFor(err), env).catch(
      (replyErr) => console.error("error reply failed:", replyErr)
    );
  }
}

async function askAI(messages, env, liveData) {
  const system = liveData
    ? `${SYSTEM_PROMPT}\n\n【即時資料】\n${liveData}`
    : SYSTEM_PROMPT;

  const result = await env.AI.run(MODEL, {
    messages: [{ role: "system", content: system }, ...messages],
    max_tokens: MAX_TOKENS,
  });

  const text = (result?.response ?? "").trim();
  return text || "（沒有產生回覆內容，請再試一次）";
}

/**
 * 看使用者的問題需不需要即時資料，需要的話去查回來。
 * 查詢失敗不會中斷對話，只是這次沒有即時資料可用。
 */
async function fetchLiveData(userText) {
  const location = matchWeatherRequest(userText);
  if (!location) return null;

  try {
    return await fetchWeather(location);
  } catch (err) {
    console.error("fetchWeather failed:", err);
    return null;
  }
}

function matchWeatherRequest(text) {
  const normalized = text.replace(/臺/g, "台");

  if (!WEATHER_KEYWORDS.some((keyword) => normalized.includes(keyword))) {
    return null;
  }

  return (
    LOCATIONS.find((location) => normalized.includes(location.name)) ??
    LOCATIONS[0]
  );
}

async function fetchWeather(location) {
  const params = new URLSearchParams({
    latitude: String(location.lat),
    longitude: String(location.lon),
    current: "temperature_2m,relative_humidity_2m,precipitation,weather_code",
    daily:
      "temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code",
    timezone: "Asia/Taipei",
    forecast_days: "3",
  });

  const response = await fetch(`${WEATHER_API_URL}?${params}`);
  if (!response.ok) {
    throw new Error(`Open-Meteo failed (${response.status})`);
  }

  return formatWeather(location, await response.json());
}

function formatWeather(location, data) {
  const lines = [`${location.name}天氣（資料來源 Open-Meteo）`];

  const current = data?.current;
  if (current) {
    const parts = [`目前 ${describeCode(current.weather_code)}`];
    if (current.temperature_2m != null) {
      parts.push(`氣溫 ${Math.round(current.temperature_2m)} 度`);
    }
    if (current.relative_humidity_2m != null) {
      parts.push(`濕度 ${Math.round(current.relative_humidity_2m)}%`);
    }
    if (current.precipitation != null) {
      parts.push(`降雨量 ${current.precipitation} 毫米`);
    }
    lines.push(parts.join("、"));
  }

  const daily = data?.daily;
  const days = daily?.time ?? [];
  for (let i = 0; i < days.length; i++) {
    const label = ["今天", "明天", "後天"][i] ?? days[i];
    const parts = [describeCode(daily.weather_code?.[i])];

    const low = daily.temperature_2m_min?.[i];
    const high = daily.temperature_2m_max?.[i];
    if (low != null && high != null) {
      parts.push(`${Math.round(low)} 到 ${Math.round(high)} 度`);
    }

    const rain = daily.precipitation_probability_max?.[i];
    if (rain != null) {
      parts.push(`降雨機率 ${rain}%`);
    }

    lines.push(`${label}：${parts.join("、")}`);
  }

  return lines.join("\n");
}

function describeCode(code) {
  return WEATHER_CODES[code] ?? "天氣狀況不明";
}

// --- 圖片辨識 ---------------------------------------------------------------

const LINE_CONTENT_URL = "https://api-data.line.me/v2/bot/message";

/**
 * 依序嘗試，哪個模型可用就用哪個。
 * 免費方案能用哪些視覺模型會變動，寫死單一個哪天被移出免費方案就整個壞掉。
 */
const VISION_MODELS = [
  "@cf/llava-hf/llava-1.5-7b-hf",
  "@cf/unum/uform-gen2-qwen-500m",
];

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const VISION_PROMPT =
  "Describe this image in detail. If it contains any text, transcribe that text exactly.";

async function handleImageMessage(event, env) {
  try {
    const image = await fetchLineImage(event.message.id, env);
    const englishDescription = await describeImage(image, env);
    const reply = await translateDescription(englishDescription, env);

    await replyToLine(event.replyToken, reply, env);
  } catch (err) {
    console.error("handleImageMessage failed:", err);
    await replyToLine(event.replyToken, imageErrorFor(err), env).catch(
      (replyErr) => console.error("error reply failed:", replyErr)
    );
  }
}

async function fetchLineImage(messageId, env) {
  const response = await fetch(`${LINE_CONTENT_URL}/${messageId}/content`, {
    headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
  });

  if (!response.ok) {
    // LINE 的錯誤 body 會寫明原因，只有狀態碼不夠判斷
    const detail = await response.text().catch(() => "");
    const probe = await probeToken(env);
    throw new Error(
      `LINE content fetch failed (${response.status}) ${detail} [token probe: ${probe}]`
    );
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > MAX_IMAGE_BYTES) {
    throw new Error("IMAGE_TOO_LARGE");
  }

  return [...new Uint8Array(buffer)];
}

/** 同一組 token 打一個已知正常的端點，用來分辨是 token 壞了還是這個端點特有的限制 */
async function probeToken(env) {
  try {
    const response = await fetch("https://api.line.me/v2/bot/info", {
      headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
    });
    const body = await response.text().catch(() => "");
    return `${response.status} ${body.slice(0, 120)}`;
  } catch (err) {
    return `probe failed: ${err.message}`;
  }
}

async function describeImage(image, env) {
  const failures = [];

  for (const model of VISION_MODELS) {
    try {
      const result = await env.AI.run(model, {
        image,
        prompt: VISION_PROMPT,
        max_tokens: 512,
      });

      const text = (result?.description ?? result?.response ?? "").trim();
      if (text) return text;

      failures.push(`${model}: empty response`);
    } catch (err) {
      console.warn(`vision model ${model} failed:`, err.message);
      failures.push(`${model}: ${err.message}`);
    }
  }

  throw new Error(`ALL_VISION_MODELS_FAILED ${failures.join(" | ")}`);
}

/** 視覺模型輸出的是英文，再交給聊天模型轉成繁體中文 */
async function translateDescription(englishDescription, env) {
  const result = await env.AI.run(MODEL, {
    messages: [
      {
        role: "system",
        content:
          "你是翻譯助理。把使用者提供的英文圖片描述改寫成自然的繁體中文（台灣用語），控制在五句話以內。" +
          "如果描述裡有引號包住的文字，那是圖片中出現的文字，請原樣保留不要翻譯。只輸出改寫結果，不要加任何前言。",
      },
      { role: "user", content: englishDescription },
    ],
    max_tokens: MAX_TOKENS,
  });

  const text = (result?.response ?? "").trim();
  return text || englishDescription;
}

function imageErrorFor(err) {
  const message = String(err?.message ?? err);

  if (message.includes("IMAGE_TOO_LARGE")) {
    return "這張圖太大了（超過 4MB），傳小一點的再試試。";
  }
  if (message.includes("4006")) {
    return "今天的免費 AI 額度用完了，台灣時間明天早上 8 點會重置。";
  }
  if (message.includes("ALL_VISION_MODELS_FAILED")) {
    return `圖片辨識模型目前都不可用。\n${message.slice(0, 300)}`;
  }

  // 帶上實際錯誤：這個 Worker 的 log 不一定看得到，出事時要能從對話本身判斷原因
  return `圖片處理失敗。\n${message.slice(0, 300)}`;
}

// --- 記帳 -------------------------------------------------------------------

const EXPENSE_TTL_SECONDS = 60 * 60 * 24 * 400;
const EXPORT_LINK_TTL_MS = 30 * 60 * 1000;
const RECENT_IN_SUMMARY = 5;

/**
 * 「午餐 120」「記帳 星巴克150」「加油 800元」都算一筆。
 * 品項不得含數字，否則「123」這種純數字訊息會被誤判成記帳。
 */
const EXPENSE_PATTERN =
  /^(?:記帳\s*)?([^\d]{1,20}?)\s*\$?(\d{1,9}(?:\.\d{1,2})?)\s*(?:元|塊)?$/;

/** 問句不該被當成記帳，例如「這包多少錢 300 嗎」 */
const QUESTION_MARKERS = ["嗎", "呢", "?", "？"];

const CATEGORY_RULES = [
  ["飲食", ["早餐", "午餐", "晚餐", "宵夜", "點心", "咖啡", "星巴克", "飲料", "便當", "餐", "吃", "麥當勞", "超商", "全家", "小七", "飲"]],
  ["交通", ["加油", "油錢", "停車", "捷運", "公車", "高鐵", "台鐵", "計程車", "uber", "過路費", "車票", "機票", "油資"]],
  ["居家", ["房租", "水費", "電費", "瓦斯", "網路費", "電話費", "管理費", "租金"]],
  ["醫療", ["醫生", "診所", "醫院", "藥", "健檢", "看牙", "掛號"]],
  ["娛樂", ["電影", "遊戲", "唱歌", "展覽", "門票", "旅遊", "住宿", "書"]],
  ["購物", ["衣服", "鞋", "網購", "蝦皮", "momo", "百貨", "日用品", "生活用品"]],
];

function categorize(item) {
  const text = item.toLowerCase();
  for (const [category, keywords] of CATEGORY_RULES) {
    if (keywords.some((keyword) => text.includes(keyword))) return category;
  }
  return "其他";
}

function taipeiParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    month: `${get("year")}-${get("month")}`,
    time: `${get("hour")}:${get("minute")}`,
  };
}

const money = (amount) => `$${amount.toLocaleString("en-US")}`;

async function loadExpenses(env, userId, month) {
  if (!env.CHAT_HISTORY || !userId) return [];
  try {
    const raw = await env.CHAT_HISTORY.get(`expense:${userId}:${month}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error("loadExpenses failed:", err);
    return [];
  }
}

async function saveExpenses(env, userId, month, records) {
  await env.CHAT_HISTORY.put(
    `expense:${userId}:${month}`,
    JSON.stringify(records),
    { expirationTtl: EXPENSE_TTL_SECONDS }
  );

  // 記下有資料的月份，匯出時才知道要撈哪幾個月
  const indexKey = `expense-months:${userId}`;
  const raw = await env.CHAT_HISTORY.get(indexKey);
  const months = new Set(raw ? JSON.parse(raw) : []);

  if (!months.has(month)) {
    months.add(month);
    await env.CHAT_HISTORY.put(
      indexKey,
      JSON.stringify([...months].sort()),
      { expirationTtl: EXPENSE_TTL_SECONDS }
    );
  }
}

async function listMonths(env, userId) {
  try {
    const raw = await env.CHAT_HISTORY.get(`expense-months:${userId}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.sort() : [];
  } catch {
    return [];
  }
}

/**
 * 記帳相關的指令先攔下來，攔不到才交給 AI 聊天。
 * 回傳 null 代表這則訊息不是記帳指令。
 */
async function handleExpenseCommand(userText, userId, env, requestUrl) {
  if (!env.CHAT_HISTORY || !userId) return null;

  const text = userText.trim();
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length > 1) return handleExpenseBatch(lines, userId, env);

  if (/^(匯出|輸出)(帳目|記帳|excel|全部)?$/i.test(text)) {
    return exportLink(env, userId, requestUrl);
  }

  if (/^(刪除|刪掉|取消)(上一筆|最後一筆|上筆)$/.test(text)) {
    return deleteLastExpense(env, userId);
  }

  if (/(花多少|花了多少|支出|帳目|花費|記帳查詢|這個月花|本月花)/.test(text)) {
    return summarizeExpenses(env, userId);
  }

  const parsed = parseExpenseLine(text);
  if (!parsed) return null;

  return recordExpense(env, userId, [parsed]);
}

/** 解析單行記帳，不是記帳就回 null */
function parseExpenseLine(text) {
  if (QUESTION_MARKERS.some((marker) => text.includes(marker))) return null;

  const match = text.match(EXPENSE_PATTERN);
  if (!match) return null;

  const item = match[1].trim();
  const amount = Number(match[2]);
  if (!item || !Number.isFinite(amount) || amount <= 0) return null;

  return { item, amount };
}

/**
 * 一次貼好幾行就一次記好幾筆。
 * 多數行都不像記帳時整段放行給 AI，免得多行的提問被誤判成記帳。
 */
async function handleExpenseBatch(lines, userId, env) {
  const entries = [];
  const skipped = [];

  for (const line of lines) {
    const parsed = parseExpenseLine(line);
    if (parsed) entries.push(parsed);
    else skipped.push(line);
  }

  if (entries.length < Math.ceil(lines.length / 2)) return null;

  return recordExpense(env, userId, entries, skipped);
}

async function recordExpense(env, userId, entries, skipped = []) {
  if (entries.length === 0) return null;

  const now = taipeiParts();
  const records = await loadExpenses(env, userId, now.month);

  const added = entries.map(({ item, amount }) => ({
    date: now.date,
    time: now.time,
    item,
    amount,
    category: categorize(item),
  }));

  records.push(...added);
  await saveExpenses(env, userId, now.month, records);

  const total = records.reduce((sum, record) => sum + record.amount, 0);
  const monthLabel = Number(now.month.slice(5));
  const monthTotal = `${monthLabel}月累計 ${money(total)}，共 ${records.length} 筆`;

  if (added.length === 1) {
    const one = added[0];
    return `已記錄 ${one.item} ${money(one.amount)}（${one.category}）\n${monthTotal}`;
  }

  const addedSum = added.reduce((sum, record) => sum + record.amount, 0);
  const lines = [
    `已記錄 ${added.length} 筆，合計 ${money(addedSum)}`,
    added
      .map((record) => `・${record.item} ${money(record.amount)}（${record.category}）`)
      .join("\n"),
    monthTotal,
  ];

  if (skipped.length > 0) {
    lines.push(`（略過 ${skipped.length} 行：${skipped.join("、")}）`);
  }

  return lines.join("\n\n");
}

async function summarizeExpenses(env, userId) {
  const now = taipeiParts();
  const records = await loadExpenses(env, userId, now.month);
  const monthLabel = Number(now.month.slice(5));

  if (records.length === 0) {
    return `${monthLabel}月還沒有任何記帳紀錄。直接傳「午餐 120」就能記一筆。`;
  }

  const total = records.reduce((sum, record) => sum + record.amount, 0);

  const byCategory = new Map();
  for (const record of records) {
    byCategory.set(
      record.category,
      (byCategory.get(record.category) ?? 0) + record.amount
    );
  }

  const categoryLines = [...byCategory.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([category, sum]) => `・${category} ${money(sum)}`);

  const recentLines = records
    .slice(-RECENT_IN_SUMMARY)
    .reverse()
    .map((record) => `・${record.item} ${money(record.amount)}（${record.date.slice(5)}）`);

  return [
    `${monthLabel}月支出 ${money(total)}，共 ${records.length} 筆`,
    categoryLines.join("\n"),
    `最近幾筆：\n${recentLines.join("\n")}`,
    "傳「匯出」可以下載 Excel 檔",
  ].join("\n\n");
}

async function deleteLastExpense(env, userId) {
  const now = taipeiParts();
  const records = await loadExpenses(env, userId, now.month);

  if (records.length === 0) {
    return `${Number(now.month.slice(5))}月沒有紀錄可以刪除。`;
  }

  const removed = records.pop();
  await saveExpenses(env, userId, now.month, records);

  return `已刪除 ${removed.item} ${money(removed.amount)}`;
}

async function exportLink(env, userId, requestUrl) {
  const months = await listMonths(env, userId);
  if (months.length === 0) {
    return "還沒有任何記帳紀錄可以匯出。";
  }

  const expiry = Date.now() + EXPORT_LINK_TTL_MS;
  const signature = await signExport(userId, expiry, env.LINE_CHANNEL_SECRET);

  const url = new URL("/export", requestUrl);
  url.searchParams.set("u", userId);
  url.searchParams.set("e", String(expiry));
  url.searchParams.set("s", signature);

  return `帳目匯出連結（30 分鐘內有效）：\n${url.toString()}\n\n下載的 CSV 檔可以直接用 Excel 開啟。`;
}

async function signExport(userId, expiry, secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${userId}:${expiry}`)
  );

  return btoa(String.fromCharCode(...new Uint8Array(mac)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function handleExport(request, env) {
  const url = new URL(request.url);
  const userId = url.searchParams.get("u") ?? "";
  const expiry = Number(url.searchParams.get("e") ?? 0);
  const signature = url.searchParams.get("s") ?? "";

  if (!Number.isFinite(expiry) || Date.now() > expiry) {
    return new Response("連結已過期，請重新傳「匯出」取得新連結。", {
      status: 403,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  const expected = await signExport(userId, expiry, env.LINE_CHANNEL_SECRET);
  if (!timingSafeEqual(expected, signature)) {
    return new Response("連結無效。", {
      status: 403,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  const months = await listMonths(env, userId);
  const rows = [];
  for (const month of months) {
    rows.push(...(await loadExpenses(env, userId, month)));
  }

  return new Response(toCsv(rows), {
    headers: {
      // BOM 不能省，否則 Excel 開中文會是亂碼
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="expenses-${taipeiParts().date}.csv"`,
    },
  });
}

function toCsv(rows) {
  const escape = (value) => `"${String(value).replace(/"/g, '""')}"`;
  const lines = [["日期", "時間", "品項", "金額", "分類"].join(",")];

  for (const row of rows) {
    lines.push(
      [row.date, row.time, escape(row.item), row.amount, row.category].join(",")
    );
  }

  return "﻿" + lines.join("\r\n") + "\r\n";
}

function errorMessageFor(err) {
  // Workers AI 免費額度用完時會丟 4006，每天 UTC 00:00（台灣時間早上 8 點）重置
  if (String(err).includes("4006")) {
    return "今天的免費 AI 額度用完了，台灣時間明天早上 8 點會重置，再來找我聊。";
  }
  return "抱歉，剛剛出了點狀況，請再傳一次訊息試試。";
}

async function replyToLine(replyToken, text, env) {
  const response = await fetch(LINE_REPLY_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: [{ type: "text", text: text.slice(0, LINE_MAX_TEXT_LENGTH) }],
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`LINE reply failed (${response.status}): ${errorBody}`);
  }
}

async function loadHistory(env, userId) {
  if (!env.CHAT_HISTORY || !userId) return [];

  try {
    const raw = await env.CHAT_HISTORY.get(`history:${userId}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error("loadHistory failed:", err);
    return [];
  }
}

async function saveHistory(env, userId, messages) {
  if (!env.CHAT_HISTORY || !userId) return;

  try {
    await env.CHAT_HISTORY.put(
      `history:${userId}`,
      JSON.stringify(messages.slice(-MAX_HISTORY_MESSAGES)),
      { expirationTtl: HISTORY_TTL_SECONDS }
    );
  } catch (err) {
    console.error("saveHistory failed:", err);
  }
}
