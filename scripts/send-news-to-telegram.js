import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import Parser from "rss-parser";

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const MAX_ITEMS_PER_FEED = Number(process.env.MAX_ITEMS_PER_FEED || 8);
const STATE_FILE = path.resolve("data/state.json");
const TELEGRAM_MAX_TEXT_LENGTH = 4096;

const FEEDS = [
  {
    key: "general",
    label: "🌏 國際與台灣新聞",
    url:
      process.env.RSS_URL_GENERAL ||
      "https://news.google.com/rss?hl=zh-TW&gl=TW&ceid=TW:zh-Hant",
  },
  {
    key: "ai",
    label: "🤖 AI 相關新聞",
    url:
      process.env.RSS_URL_AI ||
      "https://news.google.com/rss/search?q=AI&hl=zh-TW&gl=TW&ceid=TW:zh-Hant",
  },
  {
    key: "changhua",
    label: "📍 彰化新聞與活動",
    url:
      process.env.RSS_URL_CHANGHUA ||
      "https://news.google.com/rss/search?q=%E5%BD%B0%E5%8C%96&hl=zh-TW&gl=TW&ceid=TW:zh-Hant",
  },
  {
    key: "stocks",
    label: "📈 美股與台股新聞",
    url:
      process.env.RSS_URL_STOCKS ||
      `https://news.google.com/rss/search?q=${encodeURIComponent(
        "美股 OR 台股"
      )}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`,
  },
];

async function readState() {
  try {
    const raw = await readFile(STATE_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function writeState(state) {
  await mkdir(path.dirname(STATE_FILE), { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Google 新聞會把來源接在標題後面，例如「某某政策拍板上路 - 聯合報」 */
function splitSource(rawTitle) {
  const separator = rawTitle.lastIndexOf(" - ");
  if (separator === -1) return { title: rawTitle.trim(), source: null };

  return {
    title: rawTitle.slice(0, separator).trim(),
    source: rawTitle.slice(separator + 3).trim(),
  };
}

function formatItem(item, index) {
  const { title, source } = splitSource(item.title);
  const link = `<a href="${escapeHtml(item.link)}">${escapeHtml(title)}</a>`;

  return source
    ? `${index + 1}. ${link} — ${escapeHtml(source)}`
    : `${index + 1}. ${link}`;
}

function formatDateHeader() {
  const parts = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "numeric",
    day: "numeric",
    weekday: "short",
  }).formatToParts(new Date());

  const get = (type) => parts.find((part) => part.type === type)?.value ?? "";
  const weekday = get("weekday").replace(/^週/, "");

  return `📅 ${get("month")}/${get("day")}（${weekday}）早安`;
}

/**
 * 依行切塊，不從字元中間切。
 * 用了 HTML 格式後，硬切會把 <a> 標籤切成兩半，Telegram 會整則拒收。
 */
function chunkText(fullText) {
  const chunks = [];
  let current = "";

  for (const line of fullText.split("\n")) {
    if (current && current.length + 1 + line.length > TELEGRAM_MAX_TEXT_LENGTH) {
      chunks.push(current);
      current = "";
    }

    if (line.length > TELEGRAM_MAX_TEXT_LENGTH) {
      // 單行就超長，Telegram 會擋下來；留著讓錯誤浮出來，而不是默默砍掉內容
      console.warn(`Line exceeds Telegram's limit (${line.length} chars).`);
    }

    current = current ? `${current}\n${line}` : line;
  }

  if (current) chunks.push(current);
  return chunks;
}

async function sendToTelegram(text) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

  for (const chunk of chunkText(text)) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text: chunk,
        parse_mode: "HTML",
        // 一則摘要裡有十幾個連結，開著預覽會在訊息下方塞一大張圖
        disable_web_page_preview: true,
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Telegram sendMessage failed (${response.status}): ${body}`);
    }
  }
}

const FETCH_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5000;
const BETWEEN_FEEDS_MS = 1500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Google 新聞偶爾會對 GitHub Actions 的 IP 回 429，通常隔幾秒就好了。
 * 重試幾次再放棄，每次等久一點。
 */
async function fetchNewItems(feed, lastPubDate) {
  const parser = new Parser();
  let lastError;

  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    try {
      const parsed = await parser.parseURL(feed.url);

      return parsed.items
        .filter((item) => item.pubDate && item.title && item.link)
        .map((item) => ({ ...item, pubDateObj: new Date(item.pubDate) }))
        .filter((item) => !lastPubDate || item.pubDateObj > lastPubDate)
        .sort((a, b) => a.pubDateObj - b.pubDateObj)
        .slice(-MAX_ITEMS_PER_FEED);
    } catch (err) {
      lastError = err;

      if (attempt < FETCH_ATTEMPTS) {
        const wait = RETRY_DELAY_MS * attempt;
        console.warn(
          `${feed.key}: attempt ${attempt} failed (${err.message}), retrying in ${wait}ms`
        );
        await sleep(wait);
      }
    }
  }

  throw lastError;
}

async function main() {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    throw new Error(
      "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID environment variables."
    );
  }

  const state = await readState();
  const sections = [];
  const newState = { ...state };
  const failedFeeds = [];
  let totalItems = 0;

  for (const [index, feed] of FEEDS.entries()) {
    // 四個請求連續打同一個網域容易觸發限流，中間隔一下
    if (index > 0) await sleep(BETWEEN_FEEDS_MS);

    const lastPubDate = state[feed.key]?.lastPubDate
      ? new Date(state[feed.key].lastPubDate)
      : null;

    // 單一來源抓不到不該讓其他三類也沒得推播
    let items;
    try {
      items = await fetchNewItems(feed, lastPubDate);
    } catch (err) {
      console.error(`${feed.key}: giving up — ${err.message}`);
      failedFeeds.push(feed);
      continue;
    }

    if (items.length === 0) continue;

    sections.push(
      `${feed.label} (${items.length})\n${items.map(formatItem).join("\n")}`
    );
    newState[feed.key] = {
      lastPubDate: items[items.length - 1].pubDateObj.toISOString(),
    };
    totalItems += items.length;
  }

  // 全部來源都掛了才算整體失敗，讓 CI 紅燈提醒
  if (failedFeeds.length === FEEDS.length) {
    throw new Error(
      `All ${FEEDS.length} feeds failed to fetch. Nothing sent.`
    );
  }

  if (totalItems === 0) {
    console.log("No new news items since last run.");
    return;
  }

  const footer =
    failedFeeds.length > 0
      ? `— 今日共 ${totalItems} 則（${failedFeeds
          .map((feed) => feed.label)
          .join("、")} 抓取失敗）`
      : `— 今日共 ${totalItems} 則`;

  const message = [formatDateHeader(), ...sections, footer].join("\n\n");

  await sendToTelegram(message);
  await writeState(newState);

  console.log(
    `Sent ${totalItems} news item(s) to Telegram.` +
      (failedFeeds.length > 0 ? ` ${failedFeeds.length} feed(s) failed.` : "")
  );
}

main()
  .then(() => {
    // rss-parser 會留著沒關的連線，等它自己逾時要四分鐘；活該做完就收工
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
