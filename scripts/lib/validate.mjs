import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * 小红书标题加权字数（向上取整，上限 20）：
 * ASCII 字符（字母、数字、半角空格、半角标点）计 0.5，其余字符计 1，合计后 Math.ceil。
 */
export function calcXhsTitleWeight(title) {
  let sum = 0;
  for (const ch of String(title || "")) {
    const code = ch.codePointAt(0);
    sum += code <= 0x7f ? 0.5 : 1;
  }
  return Math.ceil(sum);
}

/**
 * 抖音标题字数（上限 30）：
 * 普通字符计 1，emoji / 非 BMP 扩展象形文字实测计 2。
 */
export function calcDouyinTitleLength(title) {
  let sum = 0;
  for (const ch of String(title || "")) {
    sum += /\p{Extended_Pictographic}/u.test(ch) ? 2 : 1;
  }
  return sum;
}

/**
 * 用 ffprobe 探测成片真实元数据与旋转后实际显示方向。
 */
export function probeVideo(videoPath) {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=format_name,duration,size,bit_rate:format_tags=title,comment",
      "-show_entries",
      "stream=codec_type,codec_name,profile,pix_fmt,width,height,display_aspect_ratio:stream_side_data=rotation",
      "-of",
      "json",
      videoPath,
    ],
    { encoding: "utf-8", timeout: 15000 }
  );
  const info = JSON.parse(out);
  const vStream = (info.streams || []).find((s) => s.codec_type === "video");
  const aStream = (info.streams || []).find((s) => s.codec_type === "audio");
  if (!vStream) throw new Error(`视频中未找到有效 video 流: ${videoPath}`);

  let rotation = 0;
  for (const sd of vStream.side_data_list || []) {
    if (typeof sd.rotation === "number") rotation = sd.rotation;
  }
  const absRot = Math.abs(rotation) % 360;
  const swapped = absRot === 90 || absRot === 270;
  const displayWidth = swapped ? Number(vStream.height) : Number(vStream.width);
  const displayHeight = swapped ? Number(vStream.width) : Number(vStream.height);
  const orientation =
    displayHeight > displayWidth
      ? "portrait"
      : displayWidth > displayHeight
        ? "landscape"
        : "square";

  return {
    path: path.resolve(videoPath),
    formatName: info.format?.format_name || "",
    durationSec: Number(Number(info.format?.duration || 0).toFixed(2)),
    sizeBytes: Number(info.format?.size || 0),
    bitRateBps: Number(info.format?.bit_rate || 0),
    videoCodec: vStream.codec_name || "",
    videoProfile: vStream.profile || "",
    pixFmt: vStream.pix_fmt || "",
    audioCodec: aStream?.codec_name || "",
    hasDataTrack: (info.streams || []).some((s) => s.codec_type === "data"),
    width: displayWidth,
    height: displayHeight,
    rotation,
    orientation,
    tags: info.format?.tags || {},
  };
}

/**
 * 多点快速抽帧探测成片有效画幅（Active Viewport / 黑边错配检测）。
 * - 统一经 format=yuv420p 转 8-bit，避免达芬奇 10-bit HEVC (TV range 黑电平=64) 导致 cropdetect=limit=24 失效；
 * - 对多帧有效框取并集（Union Box），防止单帧暗部/黑衣服误裁或正常视频中偶发竖屏插片误报；
 * - 双向覆盖「竖屏误导成横屏时间线 (pillarbox)」与「横屏误导成竖屏时间线 (letterbox)」。
 */
export function probeVideoActiveViewport(videoPath, videoMeta) {
  const w = Number(videoMeta?.width || 0);
  const h = Number(videoMeta?.height || 0);
  const dur = Number(videoMeta?.durationSec || 0);
  const containerOrientation = videoMeta?.orientation || (h > w ? "portrait" : w > h ? "landscape" : "square");
  if (w <= 0 || h <= 0) {
    return { status: "skipped", reason: "invalid_dimensions" };
  }

  const fracs = dur >= 1.5 ? [0.12, 0.30, 0.50, 0.70, 0.88] : [0.5];
  const boxes = [];
  const t0 = Date.now();

  for (const frac of fracs) {
    const ts = dur > 0.2 ? Math.max(0.05, Math.min(dur - 0.05, dur * frac)) : 0;
    const proc = spawnSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-v",
        "info",
        "-ss",
        ts.toFixed(2),
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-vf",
        "format=yuv420p,cropdetect=limit=24:round=2:reset=0:skip=0",
        "-f",
        "null",
        "-",
      ],
      { encoding: "utf-8", timeout: 8000 }
    );
    if (proc.error) {
      return { status: "skipped", reason: `ffmpeg_unavailable: ${proc.error.message}`, elapsedMs: Date.now() - t0 };
    }
    const matches = [...(proc.stderr || "").matchAll(/x1:(\d+)\s+x2:(\d+)\s+y1:(\d+)\s+y2:(\d+)\s+w:(\d+)\s+h:(\d+)/g)];
    if (!matches.length) continue;
    const last = matches[matches.length - 1];
    const [x1, x2, y1, y2, cw, ch] = last.slice(1).map(Number);
    if (cw <= 0 || ch <= 0) continue;
    if (cw * ch < w * h * 0.04) continue; // 忽略纯黑转场帧
    boxes.push({ ts: Number(ts.toFixed(2)), x1, x2, y1, y2, cw, ch });
  }

  const elapsedMs = Date.now() - t0;
  if (!boxes.length) {
    return { status: "skipped", reason: "no_non_black_frames", samplesCount: 0, elapsedMs };
  }

  const ux1 = Math.min(...boxes.map((b) => b.x1));
  const ux2 = Math.max(...boxes.map((b) => b.x2));
  const uy1 = Math.min(...boxes.map((b) => b.y1));
  const uy2 = Math.max(...boxes.map((b) => b.y2));
  const uw = Math.min(w, ux2 - ux1 + 1);
  const uh = Math.min(h, uy2 - uy1 + 1);

  const activeOrientation = uh > uw ? "portrait" : uw > uh ? "landscape" : "square";
  const fillWidthPct = Number(((uw / w) * 100).toFixed(1));
  const fillHeightPct = Number(((uh / h) * 100).toFixed(1));
  const leftBarPct = Number(((ux1 / w) * 100).toFixed(1));
  const rightBarPct = Number((((w - 1 - ux2) / w) * 100).toFixed(1));
  const topBarPct = Number(((uy1 / h) * 100).toFixed(1));
  const bottomBarPct = Number((((h - 1 - uy2) / h) * 100).toFixed(1));

  const isPillarboxMismatch =
    containerOrientation === "landscape" &&
    activeOrientation === "portrait" &&
    fillWidthPct < 75 &&
    leftBarPct >= 12 &&
    rightBarPct >= 12;

  const isLetterboxMismatch =
    containerOrientation === "portrait" &&
    activeOrientation === "landscape" &&
    fillHeightPct < 75 &&
    topBarPct >= 12 &&
    bottomBarPct >= 12;

  // 检查是否存在“片头/片尾全屏撑大并集，但主体 ≥80% 帧仍为异向大黑边”的情况
  let frameMismatchCount = 0;
  for (const b of boxes) {
    const fOrient = b.ch > b.cw ? "portrait" : b.cw > b.ch ? "landscape" : "square";
    const fFillW = (b.cw / w) * 100;
    const fFillH = (b.ch / h) * 100;
    const fLeft = (b.x1 / w) * 100;
    const fRight = ((w - 1 - b.x2) / w) * 100;
    const fTop = (b.y1 / h) * 100;
    const fBottom = ((h - 1 - b.y2) / h) * 100;
    if (
      (containerOrientation === "landscape" && fOrient === "portrait" && fFillW < 75 && fLeft >= 12 && fRight >= 12) ||
      (containerOrientation === "portrait" && fOrient === "landscape" && fFillH < 75 && fTop >= 12 && fBottom >= 12)
    ) {
      frameMismatchCount += 1;
    }
  }

  let status = "ok";
  let mismatchType = null;
  if (isPillarboxMismatch) {
    status = "mismatch_error";
    mismatchType = "pillarbox_portrait_in_landscape";
  } else if (isLetterboxMismatch) {
    status = "mismatch_error";
    mismatchType = "letterbox_landscape_in_portrait";
  } else if (boxes.length >= 3 && frameMismatchCount / boxes.length >= 0.8) {
    status = "warning";
    mismatchType = "majority_frames_orientation_mismatch";
  } else if (
    (fillWidthPct < 75 && leftBarPct >= 12 && rightBarPct >= 12) ||
    (fillHeightPct < 70 && topBarPct >= 15 && bottomBarPct >= 15)
  ) {
    status = "warning";
    mismatchType = "heavy_symmetric_black_bars";
  }

  return {
    status,
    mismatchType,
    containerOrientation,
    activeOrientation,
    activeWidth: uw,
    activeHeight: uh,
    activeRatio: uh > 0 ? Number((uw / uh).toFixed(3)) : 0,
    fillWidthPct,
    fillHeightPct,
    barsPct: { left: leftBarPct, right: rightBarPct, top: topBarPct, bottom: bottomBarPct },
    samplesCount: boxes.length,
    frameMismatchCount,
    elapsedMs,
  };
}

/**
 * 探测图片真实像素尺寸（macOS sips 或 ffprobe 兜底）。
 */
export function probeImage(imgPath) {
  const abs = path.resolve(imgPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`封面文件不存在: ${abs}`);
  }
  try {
    const out = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", abs], {
      encoding: "utf-8",
      timeout: 8000,
    });
    const w = Number(out.match(/pixelWidth:\s*(\d+)/)?.[1] || 0);
    const h = Number(out.match(/pixelHeight:\s*(\d+)/)?.[1] || 0);
    if (w > 0 && h > 0) {
      return { path: abs, width: w, height: h, ratio: Number((w / h).toFixed(3)) };
    }
  } catch {
    // fallback to ffprobe below
  }
  const out = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=width,height", "-of", "json", abs],
    { encoding: "utf-8", timeout: 8000 }
  );
  const s = JSON.parse(out).streams?.[0] || {};
  const w = Number(s.width || 0);
  const h = Number(s.height || 0);
  return { path: abs, width: w, height: h, ratio: h > 0 ? Number((w / h).toFixed(3)) : 0 };
}

const VALID_VIDEO_PLATFORMS = ["xhs", "douyin", "bilibili", "wechat", "x"];
const VALID_IMAGE_PLATFORMS = ["xhs", "douyin", "wechat", "wechat_mp", "x", "bilibili"];
const DEFAULT_IMAGE_PLATFORMS = ["xhs", "douyin", "wechat", "wechat_mp"];
const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
export const WECHAT_NO_LOCATION = "不显示位置";

const SCHEDULE_PLATFORM_RULES = {
  xhs: { name: "小红书", minMinutes: 60, maxDays: 14, stepMinutes: 1 },
  douyin: { name: "抖音", minMinutes: 120, maxDays: 14, stepMinutes: 1 },
  bilibili: { name: "B 站", minMinutes: 5, maxDays: 15, stepMinutes: 5 },
  wechat: { name: "微信视频号", minMinutes: 5, maxDays: 30, stepMinutes: 1 },
  x: { name: "X（Media Studio）", minMinutes: 5, maxDays: 365 * 5, stepMinutes: 1 },
};

/**
 * 解析定时发布时间字符串（支持 "YYYY-MM-DD HH:mm" 或 "YYYY-MM-DDTHH:mm"，按本机/北京时间解释）。
 * 严格校验公历日期有效性（拦截如 2026-02-30）并附带 X 所需的 12 小时制 AM/PM 表示。
 */
export function parseScheduleAt(rawValue) {
  if (rawValue == null) return null;
  const trimmed = String(rawValue).trim();
  if (!trimmed || trimmed.toLowerCase() === "none" || trimmed === "不定时") return null;

  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
  if (!m) {
    return {
      error: `定时发布时间格式无效 "${trimmed}"，必须使用 "YYYY-MM-DD HH:mm"（例如 "2026-12-07 20:00"）。`,
    };
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return { error: `定时发布时间数值越界 "${trimmed}"。` };
  }
  const dt = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    dt.getFullYear() !== year ||
    dt.getMonth() !== month - 1 ||
    dt.getDate() !== day ||
    dt.getHours() !== hour ||
    dt.getMinutes() !== minute
  ) {
    return { error: `定时发布日期不存在 "${trimmed}"（请检查大小月或闰年）。` };
  }

  const date = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const ampm = hour >= 12 ? "PM" : "AM";
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  const time12 = `${hour12}:${String(minute).padStart(2, "0")} ${ampm}`;

  return {
    raw: trimmed,
    formatted: `${date} ${time}`,
    date,
    time,
    year,
    month,
    day,
    hour,
    minute,
    hour12,
    ampm,
    time12,
    timestampMs: dt.getTime(),
  };
}

/**
 * 归一化并校验单平台的定时发布配置（支持顶级 scheduleAt 与各平台独立覆写/关闭）。
 */
function resolvePlatformSchedule(platformKey, platformCfg, topScheduleAt, nowMs, errors, warnings, skipTimeWindowCheck = false) {
  const hasOwn = platformCfg && Object.prototype.hasOwnProperty.call(platformCfg, "scheduleAt");
  const raw = hasOwn ? platformCfg.scheduleAt : topScheduleAt;
  if (raw == null || raw === "") return null;
  if (typeof raw === "string" && ["none", "不定时"].includes(raw.trim().toLowerCase())) return null;

  const parsed = parseScheduleAt(raw);
  if (!parsed) return null;
  if (parsed.error) {
    errors.push(`${SCHEDULE_PLATFORM_RULES[platformKey]?.name || platformKey}: ${parsed.error}`);
    return null;
  }

  const rule = SCHEDULE_PLATFORM_RULES[platformKey];
  if (!rule) return parsed;

  if (rule.stepMinutes > 1 && parsed.minute % rule.stepMinutes !== 0) {
    errors.push(
      `${rule.name}定时发布分钟仅支持 ${rule.stepMinutes} 分钟整点步长（00/05/.../55），当前 "${parsed.formatted}" 的分钟为 :${String(parsed.minute).padStart(2, "0")}，请调整为 5 的倍数。`
    );
  }

  if (!skipTimeWindowCheck) {
    const diffMs = parsed.timestampMs - nowMs;
    const minMs = rule.minMinutes * 60 * 1000;
    const maxMs = rule.maxDays * 24 * 60 * 60 * 1000;
    if (diffMs < minMs) {
      const minDesc = rule.minMinutes >= 60 ? `${rule.minMinutes / 60} 小时` : `${rule.minMinutes} 分钟`;
      const extraHint =
        platformKey === "douyin"
          ? "（实测抖音填入不足 2 小时的时间不会弹窗报错，而是静默回弹到最早合法值）"
          : "";
      errors.push(
        `${rule.name}定时发布要求至少提前 ${minDesc}，当前 "${parsed.formatted}" 距离现在仅约 ${Math.floor(diffMs / 60000)} 分钟${extraHint}。`
      );
    } else if (diffMs > maxMs) {
      errors.push(
        `${rule.name}定时发布最晚支持未来 ${rule.maxDays} 天内，当前 "${parsed.formatted}" 已超出上限。`
      );
    } else if (diffMs - minMs < 10 * 60 * 1000) {
      warnings.push(
        `${rule.name}定时时间 "${parsed.formatted}" 紧贴最早提前下限（余量不足 10 分钟），考虑到上传与填稿耗时，建议再延后 10–15 分钟。`
      );
    }
  }

  return parsed;
}

/**
 * 归一化图文背景音乐配置：
 * - undefined / null -> { action: "unset", query: "", prefer: "" }
 * - "none" / "不添加音乐" -> { action: "none", query: "", prefer: "" }
 * - 字符串 -> { action: "search", query: str, prefer: "" }
 * - 对象 { query, prefer, action } -> 对应归一化
 */
function resolvePlatformMusic(platformCfg, topMusic) {
  const hasPlatformMusic = platformCfg && Object.prototype.hasOwnProperty.call(platformCfg, "music");
  const raw = hasPlatformMusic ? platformCfg.music : topMusic;
  if (raw == null || raw === "") {
    return { action: "unset", query: "", prefer: "" };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { action: "unset", query: "", prefer: "" };
    if (trimmed === "none" || trimmed === "不添加音乐") {
      return { action: "none", query: "", prefer: "" };
    }
    return { action: "search", query: trimmed, prefer: "" };
  }
  if (typeof raw === "object") {
    const actionRaw = String(raw.action || "").trim();
    const query = String(raw.query || "").trim();
    const prefer = String(raw.prefer || "").trim();
    if (actionRaw === "none" || query === "none" || query === "不添加音乐") {
      return { action: "none", query: "", prefer: "" };
    }
    if (query) return { action: "search", query, prefer };
    return { action: "unset", query: "", prefer: "" };
  }
  return { action: "unset", query: "", prefer: "" };
}

/**
 * 归一化单平台地点配置：绝不写死具体地标；留空或「不显示位置」时按平台返回空串或「不显示位置」。
 */
function resolvePlatformLocation(platformCfg, topLocation, topLocationQuery, isWechat = false) {
  const hasPlatformLoc = platformCfg && Object.prototype.hasOwnProperty.call(platformCfg, "location");
  const raw = hasPlatformLoc ? platformCfg.location : topLocation;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed === WECHAT_NO_LOCATION) {
    return {
      location: isWechat ? WECHAT_NO_LOCATION : "",
      locationQuery: isWechat ? WECHAT_NO_LOCATION : "",
    };
  }
  const queryRaw =
    (platformCfg && typeof platformCfg.locationQuery === "string" && platformCfg.locationQuery.trim()) ||
    (typeof topLocationQuery === "string" && topLocationQuery.trim()) ||
    trimmed;
  return { location: trimmed, locationQuery: queryRaw };
}

/**
 * 校验并标准化任务配置，返回含探测元数据与默认推导结果的 normalizedJob。
 * 绝不擅自截断未超限标题或静默改词；超限或缺失硬要素直接抛出清晰错误。
 */
export function validateAndNormalizeJob(rawJob, options = {}) {
  const errors = [];
  const warnings = [];
  const job = structuredClone(rawJob || {});

  // 模式推导：显式指定 mode 优先；未指定时有 images 且无 video 自动进入 image 模式，否则默认 video 模式
  const rawMode = job.mode
    ? String(job.mode).trim().toLowerCase()
    : (job.images && !job.video ? "image" : "video");
  if (!["video", "image"].includes(rawMode)) {
    errors.push(`未知任务模式 mode="${rawMode}"，仅支持 "video" 或 "image"。`);
  }
  const isImageMode = rawMode === "image";

  if (!job.title || typeof job.title !== "string" || !job.title.trim()) {
    errors.push("缺少必填字段 title（原标题）。");
  }
  const title = (job.title || "").trim();

  const validPlatforms = isImageMode ? VALID_IMAGE_PLATFORMS : VALID_VIDEO_PLATFORMS;
  const platforms = Array.isArray(job.platforms) && job.platforms.length
    ? job.platforms
    : (isImageMode ? [...DEFAULT_IMAGE_PLATFORMS] : [...VALID_VIDEO_PLATFORMS]);
  for (const p of platforms) {
    if (!validPlatforms.includes(p)) {
      if (!isImageMode && p === "wechat_mp") {
        errors.push('wechat_mp（微信公众号贴图）仅支持原生图文模式（mode="image"）；短视频请发 wechat（微信视频号）并绑定公众号。');
      } else {
        errors.push(`未知平台标识 "${p}"，${isImageMode ? "图文" : "视频"}模式仅支持: ${validPlatforms.join(", ")}`);
      }
    }
  }

  // 标题硬上限检查（注意：抖音视频上限 30，抖音图文实测上限 20；微信视频号图文独立标题上限 22；微信公众号贴图上限 20；B 站动态标题上限 20）
  const xhsWeight = calcXhsTitleWeight(title);
  const dyLen = calcDouyinTitleLength(title);
  const dyLimit = isImageMode ? 20 : 30;
  const biliLen = [...title].length;
  const biliLimit = isImageMode ? 20 : 80;
  const wechatTitle = (job.wechat?.title || title).trim();
  const wechatTitleLen = [...wechatTitle].length;
  const wechatMpTitle = (job.wechat_mp?.title || title).trim();
  const wechatMpTitleLen = [...wechatMpTitle].length;

  if (platforms.includes("xhs") && xhsWeight > 20 && !job.xhs?.title) {
    errors.push(`小红书标题加权计数为 ${xhsWeight}/20（超限），请在 job.xhs.title 显式提供协商后的小红书标题。`);
  }
  if (platforms.includes("xhs") && job.xhs?.title) {
    const customW = calcXhsTitleWeight(job.xhs.title);
    if (customW > 20) errors.push(`job.xhs.title 加权计数为 ${customW}/20（仍超限）。`);
  }
  if (platforms.includes("douyin") && dyLen > dyLimit && !job.douyin?.title) {
    errors.push(
      `抖音${isImageMode ? "图文" : ""}标题字数为 ${dyLen}/${dyLimit}（超限），请在 job.douyin.title 显式提供协商后的抖音标题。`
    );
  }
  if (platforms.includes("douyin") && job.douyin?.title) {
    const customDy = calcDouyinTitleLength(job.douyin.title);
    if (customDy > dyLimit) errors.push(`job.douyin.title 字数为 ${customDy}/${dyLimit}（仍超限）。`);
  }
  if (isImageMode && platforms.includes("wechat") && wechatTitleLen > 22) {
    errors.push(`微信视频号图文标题字数为 ${wechatTitleLen}/22（超限），请在 job.wechat.title 显式提供 ≤22 字标题。`);
  }
  if (isImageMode && platforms.includes("wechat_mp") && wechatMpTitleLen > 20) {
    errors.push(`微信公众号贴图标题字数为 ${wechatMpTitleLen}/20（超限），请在 job.wechat_mp.title 显式提供 ≤20 字标题。`);
  }
  if (platforms.includes("bilibili") && biliLen > biliLimit && !job.bilibili?.title) {
    errors.push(`B 站${isImageMode ? "图文动态" : ""}标题字数为 ${biliLen}/${biliLimit}（超限）。`);
  }
  if (platforms.includes("bilibili") && job.bilibili?.title && [...job.bilibili.title.trim()].length > biliLimit) {
    errors.push(`job.bilibili.title 字数为 ${[...job.bilibili.title.trim()].length}/${biliLimit}（仍超限）。`);
  }
  const xTitle = (job.x?.title || title).trim();
  if (!isImageMode && platforms.includes("x") && [...xTitle].length > 70) {
    errors.push(`X 媒体标题字数为 ${[...xTitle].length}/70（超限），请在 job.x.title 显式提供 ≤70 字标题。`);
  }

  const shortTitle = job.wechat?.shortTitle || "";
  if (!isImageMode && shortTitle) {
    if ([...shortTitle].length > 16) {
      errors.push(`微信视频号短标题超限（${[...shortTitle].length}/16）。`);
    }
    if (shortTitle.includes("，")) {
      errors.push("微信视频号短标题禁止包含中文逗号「，」。");
    }
  }

  if (typeof job.aiGenerated !== "boolean") {
    errors.push("必须显式声明 aiGenerated (true/false)，不可由脚本猜测是否含 AI 生成素材。");
  }

  const original = job.original !== false; // 默认本人自制原创，可显式设为 false
  const allowActivities = job.allowActivities === true; // 全平台红线：默认绝不关联任何活动，仅当用户明确提起并显式开启时才允许
  const allowBlackBars = job.allowBlackBars === true; // 仅在作者明确确认有意留黑边/异向套框时放行

  // ========== 图文模式独立分支 ==========
  if (isImageMode) {
    const rawImages = Array.isArray(job.images)
      ? job.images
      : (typeof job.images === "string" && job.images.trim() ? [job.images.trim()] : []);
    if (!rawImages.length) {
      errors.push("图文模式（mode=\"image\"）缺少必填字段 images（至少 1 张本地图片绝对路径）。");
    }
    if (rawImages.length > 18) {
      errors.push(`图文模式单次最多支持 18 张图片（小红书与微信视频号上限），当前提供了 ${rawImages.length} 张。`);
    }

    const imageMetas = [];
    for (const imgPath of rawImages) {
      const abs = path.resolve(String(imgPath || ""));
      if (!fs.existsSync(abs)) {
        errors.push(`图文图片不存在: ${abs}`);
        continue;
      }
      const ext = path.extname(abs).toLowerCase();
      if (!ALLOWED_IMAGE_EXTS.has(ext)) {
        errors.push(`图文图片格式不支持 (${ext})：${abs}（小红书与抖音图文不支持 gif，请用 png/jpg/jpeg/webp）`);
        continue;
      }
      const sizeBytes = fs.statSync(abs).size;
      if (platforms.includes("wechat") && sizeBytes > 20 * 1024 * 1024) {
        errors.push(`微信视频号图文单张图片不能超过 20 MB: ${abs} (${(sizeBytes / 1024 / 1024).toFixed(2)} MB)`);
      } else if (platforms.includes("wechat_mp") && sizeBytes > 20 * 1024 * 1024) {
        errors.push(`微信公众号贴图单张图片不能超过 20 MB: ${abs} (${(sizeBytes / 1024 / 1024).toFixed(2)} MB)`);
      } else if (platforms.includes("xhs") && sizeBytes > 32 * 1024 * 1024) {
        errors.push(`小红书图文单张图片不能超过 32 MB: ${abs} (${(sizeBytes / 1024 / 1024).toFixed(2)} MB)`);
      } else if (platforms.includes("douyin") && sizeBytes > 50 * 1024 * 1024) {
        errors.push(`抖音图文单张图片不能超过 50 MB: ${abs} (${(sizeBytes / 1024 / 1024).toFixed(2)} MB)`);
      }
      const meta = options.skipProbe
        ? { path: abs, width: 0, height: 0, ratio: 0 }
        : probeImage(abs);
      imageMetas.push({ ...meta, sizeBytes });
    }

    // 可选：微信公众号贴图支持独立图片列表（例如小红书发脱敏图、公众号发完整实证图）
    let mpImageMetas = imageMetas;
    if (Array.isArray(job.wechat_mp?.images) && job.wechat_mp.images.length) {
      if (job.wechat_mp.images.length > 20) {
        errors.push(`微信公众号贴图单次最多支持 20 张图片，当前 job.wechat_mp.images 提供了 ${job.wechat_mp.images.length} 张。`);
      }
      mpImageMetas = [];
      for (const imgPath of job.wechat_mp.images) {
        const abs = path.resolve(String(imgPath || ""));
        if (!fs.existsSync(abs)) {
          errors.push(`微信公众号贴图图片不存在: ${abs}`);
          continue;
        }
        const ext = path.extname(abs).toLowerCase();
        if (!ALLOWED_IMAGE_EXTS.has(ext)) {
          errors.push(`微信公众号贴图图片格式不支持 (${ext})：${abs}`);
          continue;
        }
        const sizeBytes = fs.statSync(abs).size;
        if (sizeBytes > 20 * 1024 * 1024) {
          errors.push(`微信公众号贴图单张图片不能超过 20 MB: ${abs} (${(sizeBytes / 1024 / 1024).toFixed(2)} MB)`);
        }
        const meta = options.skipProbe ? { path: abs, width: 0, height: 0, ratio: 0 } : probeImage(abs);
        mpImageMetas.push({ ...meta, sizeBytes });
      }
    }

    if (errors.length) {
      const err = new Error("图文任务配置校验未通过:\n- " + errors.join("\n- "));
      err.validationErrors = errors;
      throw err;
    }

    const baseDescription = typeof job.description === "string" ? job.description.trim() : "";
    const baseTopics = Array.isArray(job.topics)
      ? job.topics.map((t) => String(t).replace(/^#/, "").trim()).filter(Boolean)
      : [];
    const taskName = job.taskName || `多平台图文草稿 · ${title.slice(0, 18)}`;

    const topicLine = baseTopics.slice(0, 5).map((t) => `#${t}`).join(" ");
    const defaultWechatImageDesc = baseDescription
      ? [baseDescription, topicLine].filter(Boolean).join("\n")
      : (topicLine ? `${wechatTitle} ${topicLine}` : wechatTitle);

    const hasExplicitLocation =
      Object.prototype.hasOwnProperty.call(job, "location") ||
      (job.xhs && Object.prototype.hasOwnProperty.call(job.xhs, "location")) ||
      (job.douyin && Object.prototype.hasOwnProperty.call(job.douyin, "location")) ||
      (job.wechat && Object.prototype.hasOwnProperty.call(job.wechat, "location")) ||
      (job.wechat_mp && Object.prototype.hasOwnProperty.call(job.wechat_mp, "location"));
    if (!hasExplicitLocation && platforms.some((p) => ["xhs", "douyin", "wechat"].includes(p))) {
      warnings.push(
        "未显式声明 location（小红书/抖音/公众号贴图将留空不填，微信视频号将从默认本机城市切为「不显示位置」）；地点绝不写死，开工前请先向作者确认本次是否添加地点及具体地标。"
      );
    }

    const topLocation = typeof job.location === "string" ? job.location.trim() : "";
    const topLocationQuery = typeof job.locationQuery === "string" ? job.locationQuery.trim() : "";
    const xhsLoc = resolvePlatformLocation(job.xhs, topLocation, topLocationQuery, false);
    const douyinLoc = resolvePlatformLocation(job.douyin, topLocation, topLocationQuery, false);
    const wechatLoc = resolvePlatformLocation(job.wechat, topLocation, topLocationQuery, true);
    const wechatMpLoc = resolvePlatformLocation(job.wechat_mp, topLocation, topLocationQuery, false);

    const douyinMusic = resolvePlatformMusic(job.douyin, job.music);
    const wechatMusic = resolvePlatformMusic(job.wechat, job.music);
    if (platforms.includes("wechat") && wechatMusic.action === "unset") {
      warnings.push(
        "微信视频号图文上传图片后会自动随机配一首系统 BGM（可能与内容风格不符）；建议通过 job.music 或 job.wechat.music 显式指定纯音乐搜索词（如 \"钢琴\"）或 \"none\"（不添加音乐）。"
      );
    }
    if (platforms.includes("bilibili")) {
      warnings.push(
        "B 站图文动态（t.bilibili.com）原生无草稿箱功能，填完后仅停留在当前动态编辑页交由作者手动确认发布，刷新或关闭标签会丢失。"
      );
    }

    return {
      mode: "image",
      taskName,
      spaceId: job.spaceId ?? null,
      pageLabels: job.pageLabels || {},
      platforms,
      title,
      description: baseDescription,
      titleMetrics: { xhsWeight, dyLen, dyLimit, wechatTitleLen, wechatMpTitleLen, biliLen, biliLimit },
      images: imageMetas,
      video: null,
      covers: {},
      original,
      aiGenerated: job.aiGenerated,
      allowActivities,
      location: topLocation,
      topics: baseTopics,
      xhs: {
        title: job.xhs?.title || title,
        description: job.xhs?.description ?? baseDescription,
        topics: job.xhs?.topics || baseTopics.slice(0, 5),
        location: xhsLoc.location,
        locationQuery: xhsLoc.locationQuery,
      },
      douyin: {
        title: job.douyin?.title || title,
        description: job.douyin?.description ?? baseDescription,
        topics: job.douyin?.topics || baseTopics.slice(0, 5),
        location: douyinLoc.location,
        locationQuery: douyinLoc.locationQuery,
        music: douyinMusic,
        allowDownload: job.douyin?.allowDownload !== false,
        allowContinueExisting: Boolean(job.douyin?.allowContinueExisting),
      },
      wechat: {
        title: wechatTitle,
        topics: job.wechat?.topics || baseTopics.slice(0, 5),
        description: job.wechat?.description || defaultWechatImageDesc,
        location: wechatLoc.location,
        locationQuery: wechatLoc.locationQuery,
        music: wechatMusic,
      },
      wechat_mp: {
        title: wechatMpTitle,
        description: job.wechat_mp?.description ?? baseDescription,
        topics: job.wechat_mp?.topics || baseTopics.slice(0, 5),
        images: mpImageMetas,
        location: wechatMpLoc.location,
        locationQuery: wechatMpLoc.locationQuery,
        reward: job.wechat_mp?.reward !== false,
        rewardAccount: typeof job.wechat_mp?.rewardAccount === "string" ? job.wechat_mp.rewardAccount.trim() : "",
        platformRecommend: job.wechat_mp?.platformRecommend !== false,
      },
      bilibili: {
        title: (job.bilibili?.title || title).trim(),
        description: job.bilibili?.description ?? baseDescription,
        topics: job.bilibili?.topics || baseTopics.slice(0, 5),
      },
      x: {
        tweetText: job.x?.tweetText || "",
      },
      warnings,
    };
  }

  // ========== 视频模式（原有完整逻辑，零破坏） ==========
  // 探测成片（含有效画幅黑边错配检测；pass2/finish 可传 skipFrameAudit 跳过以实现零额外耗时）
  let videoMeta = null;
  let activeViewport = null;
  if (!job.video) {
    errors.push("缺少必填字段 video（本地成片绝对路径）。");
  } else if (!fs.existsSync(job.video)) {
    errors.push(`本地成片不存在: ${job.video}`);
  } else if (!options.skipProbe) {
    videoMeta = probeVideo(job.video);
    if (!options.skipFrameAudit) {
      activeViewport = probeVideoActiveViewport(job.video, videoMeta);
      videoMeta.activeViewport = activeViewport;
      if (activeViewport.status === "mismatch_error") {
        const desc =
          activeViewport.mismatchType === "pillarbox_portrait_in_landscape"
            ? `疑似「竖屏素材误导成横屏时间线」（左右黑边左 ${activeViewport.barsPct.left}% / 右 ${activeViewport.barsPct.right}%，有效宽仅占 ${activeViewport.fillWidthPct}%）`
            : `疑似「横屏素材误导成竖屏时间线」（上下黑边上 ${activeViewport.barsPct.top}% / 下 ${activeViewport.barsPct.bottom}%，有效高仅占 ${activeViewport.fillHeightPct}%）`;
        const msg =
          `成片有效画幅方向与容器冲突：${desc}。容器 ${videoMeta.width}×${videoMeta.height}（${videoMeta.orientation}），` +
          `5 帧并集有效画面 ${activeViewport.activeWidth}×${activeViewport.activeHeight}（${activeViewport.activeOrientation}）。` +
          `请先核对达芬奇/剪辑软件时间线分辨率并重新导出；若作者明确确认就是要带黑边发此版，请在 job.json 显式写入 "allowBlackBars": true 放行。`;
        if (allowBlackBars) {
          warnings.push(`[已授权 allowBlackBars=true 放行] ${msg}`);
        } else {
          errors.push(msg);
        }
      } else if (activeViewport.status === "warning") {
        warnings.push(
          `成片存在较明显对称黑边或主体帧方向异常（${activeViewport.mismatchType}）：容器 ${videoMeta.width}×${videoMeta.height}，有效画面 ${activeViewport.activeWidth}×${activeViewport.activeHeight}（宽占比 ${activeViewport.fillWidthPct}% / 高占比 ${activeViewport.fillHeightPct}%），建议发车前确认。`
        );
      }
    }
  } else {
    videoMeta = {
      path: path.resolve(job.video),
      orientation: job.orientation || "portrait",
      durationSec: 0,
      width: 0,
      height: 0,
      sizeBytes: fs.statSync(job.video).size,
    };
  }

  // 探测封面图
  const covers = {};
  const rawCovers = job.covers || {};
  for (const key of ["3x4", "4x3", "16x9", "9x16"]) {
    if (rawCovers[key]) {
      if (!fs.existsSync(rawCovers[key])) {
        errors.push(`封面 ${key} 文件不存在: ${rawCovers[key]}`);
      } else {
        covers[key] = options.skipProbe
          ? { path: path.resolve(rawCovers[key]) }
          : probeImage(rawCovers[key]);
      }
    }
  }

  // 推导小红书默认封面比例（竖屏 3:4 / 横屏默认 4:3，但横屏支持显式设为 3x4 竖封测试双列瀑布流）
  const orientation = videoMeta?.orientation || "portrait";
  if (platforms.includes("xhs") && orientation === "landscape" && !job.xhs?.coverRatio) {
    warnings.push(
      "横屏视频未显式声明 job.xhs.coverRatio（当前默认 4x3）；开工前请主动询问作者本次小红书封面用 4:3 横封还是测试 3:4 竖封（若测竖封请显式写入 job.xhs.coverRatio=\"3x4\"）。"
    );
  }
  let xhsCoverRatio = job.xhs?.coverRatio || (orientation === "landscape" ? "4x3" : "3x4");
  if (!covers[xhsCoverRatio]) {
    const avail = Object.keys(covers);
    if (avail.length === 1 && job.xhs?.allowSingleCoverFallback) {
      xhsCoverRatio = avail[0];
      warnings.push(`小红书未提供默认 ${orientation === "landscape" ? "4x3" : "3x4"} 封面，按授权使用唯一来图 ${xhsCoverRatio}。`);
    } else if (platforms.includes("xhs")) {
      warnings.push(`小红书目标封面比例为 ${xhsCoverRatio}，但 job.covers["${xhsCoverRatio}"] 未提供；将保留平台默认并记录待补。`);
    }
  }

  // 小红书可选独立视频路径（如高码率 8-bit H.264 MP4 兼容版）与 10-bit HEVC .mov 预警
  let xhsVideoPath = null;
  if (job.xhs?.videoPath) {
    if (!fs.existsSync(job.xhs.videoPath)) {
      errors.push(`小红书指定视频文件不存在: ${job.xhs.videoPath}`);
    } else {
      xhsVideoPath = path.resolve(job.xhs.videoPath);
    }
  } else if (platforms.includes("xhs") && videoMeta) {
    const is10BitHevc =
      videoMeta.videoCodec === "hevc" &&
      (/10/.test(videoMeta.pixFmt || "") || /Main 10/i.test(videoMeta.videoProfile || ""));
    const isPcmAudio = /^pcm_/.test(videoMeta.audioCodec || "");
    const isMov = path.extname(videoMeta.path).toLowerCase() === ".mov";
    if (isMov && (is10BitHevc || isPcmAudio)) {
      warnings.push(
        `成片为 ${videoMeta.videoCodec}(${videoMeta.pixFmt || videoMeta.videoProfile || "10bit"}) / ${videoMeta.audioCodec} .mov：小红书默认先按正常流程直接上传原片（切勿提前预防性转码）；仅在实测前端无响应或进度停在 0% 时，再征得作者同意仅为小红书生成 8-bit H.264 + AAC MP4 并写入 job.xhs.videoPath 兜底。`
      );
    }
  }

  let xVideoPath = null;
  if (job.x?.videoPath) {
    if (!fs.existsSync(job.x.videoPath)) {
      errors.push(`X 指定视频文件不存在: ${job.x.videoPath}`);
    } else {
      xVideoPath = path.resolve(job.x.videoPath);
    }
  } else if (platforms.includes("x") && videoMeta) {
    const is10BitHevc =
      videoMeta.videoCodec === "hevc" &&
      (/10/.test(videoMeta.pixFmt || "") || /Main 10/i.test(videoMeta.videoProfile || ""));
    const isPcmAudio = /^pcm_/.test(videoMeta.audioCodec || "");
    const isMov = path.extname(videoMeta.path).toLowerCase() === ".mov";
    const bitRateMbps = videoMeta.bitRateBps ? Number((videoMeta.bitRateBps / 1_000_000).toFixed(1)) : 0;
    const isHighBitrate = videoMeta.bitRateBps > 25_000_000;
    if (isHighBitrate || (isMov && is10BitHevc && isPcmAudio)) {
      const reasons = [];
      if (isHighBitrate) reasons.push(`总码率 ${bitRateMbps} Mbps > 25 Mbps`);
      if (is10BitHevc) reasons.push(`${videoMeta.videoCodec}(${videoMeta.pixFmt || videoMeta.videoProfile || "10bit"})`);
      if (isPcmAudio) reasons.push(`未压缩音频 ${videoMeta.audioCodec}`);
      if (videoMeta.hasDataTrack) reasons.push("含 tmcd 时间码数据轨");
      warnings.push(
        `X Media Studio 兼容性预警（${reasons.join(" + ")}）：此类达芬奇高码率 .mov 传至 X 容易在 100% 后返回 MetadataUnavailable（缩略图不可用且无法挂自定义缩略图）。国内四平台继续保留原片不动；如 X 实测报 MetadataUnavailable 或需提速上传，可征得作者同意后仅为 X 用 ffmpeg 转 8-bit H.264(yuv420p/bt709, -maxrate 20M) + AAC-LC(256k) + -dn -write_tmcd 0 + -movflags +faststart 标准 MP4，再写入 job.x.videoPath。`
      );
    }
  }

  let douyinVideoPath = null;
  if (job.douyin?.videoPath) {
    if (!fs.existsSync(job.douyin.videoPath)) {
      errors.push(`抖音指定视频文件不存在: ${job.douyin.videoPath}`);
    } else {
      douyinVideoPath = path.resolve(job.douyin.videoPath);
    }
  }

  let bilibiliVideoPath = null;
  if (job.bilibili?.videoPath) {
    if (!fs.existsSync(job.bilibili.videoPath)) {
      errors.push(`B 站指定视频文件不存在: ${job.bilibili.videoPath}`);
    } else {
      bilibiliVideoPath = path.resolve(job.bilibili.videoPath);
    }
  }

  let wechatVideoPath = null;
  if (job.wechat?.videoPath) {
    if (!fs.existsSync(job.wechat.videoPath)) {
      errors.push(`微信视频号指定视频文件不存在: ${job.wechat.videoPath}`);
    } else {
      wechatVideoPath = path.resolve(job.wechat.videoPath);
    }
  }

  // 对不同于主 video 的分平台独立视频同样执行黑边错配质检
  if (!options.skipProbe && !options.skipFrameAudit) {
    const checkedExtras = new Set([videoMeta?.path].filter(Boolean));
    for (const [pLabel, extraPath] of [
      ["小红书", xhsVideoPath],
      ["抖音", douyinVideoPath],
      ["B 站", bilibiliVideoPath],
      ["微信视频号", wechatVideoPath],
      ["X", xVideoPath],
    ]) {
      if (!extraPath || checkedExtras.has(extraPath)) continue;
      checkedExtras.add(extraPath);
      const em = probeVideo(extraPath);
      const eav = probeVideoActiveViewport(extraPath, em);
      if (eav.status === "mismatch_error") {
        const msg = `${pLabel}独立成片（${path.basename(extraPath)}）有效画幅方向与容器冲突（${eav.mismatchType}）：容器 ${em.width}×${em.height}，有效画面 ${eav.activeWidth}×${eav.activeHeight}。`;
        if (allowBlackBars) warnings.push(`[已授权 allowBlackBars=true 放行] ${msg}`);
        else errors.push(msg);
      } else if (eav.status === "warning") {
        warnings.push(`${pLabel}独立成片（${path.basename(extraPath)}）存在较明显对称黑边或主体帧方向异常（${eav.mismatchType}）。`);
      }
    }
  }

  // 推导 X（Media Studio）默认封面比例（同微信视频号/小红书：竖屏 9:16 优先其次 3:4，横屏 16:9）
  const xDefaultRatio =
    orientation === "portrait"
      ? (covers["9x16"] ? "9x16" : "3x4")
      : (covers["16x9"] ? "16x9" : "4x3");
  const xCoverRatio = job.x?.coverRatio || xDefaultRatio;
  let xCoverPath = null;
  if (job.x?.coverPath) {
    if (!fs.existsSync(job.x.coverPath)) {
      errors.push(`X 指定封面文件不存在: ${job.x.coverPath}`);
    } else {
      xCoverPath = path.resolve(job.x.coverPath);
    }
  } else if (job.x?.cover16x9 && orientation !== "portrait") {
    if (!fs.existsSync(job.x.cover16x9)) {
      errors.push(`X 指定 16:9 封面文件不存在: ${job.x.cover16x9}`);
    } else {
      xCoverPath = path.resolve(job.x.cover16x9);
    }
  } else if (covers[xCoverRatio]) {
    xCoverPath = covers[xCoverRatio].path;
  } else if (platforms.includes("x")) {
    warnings.push(
      `X（Media Studio）按成片方向（${orientation}）期望 ${xCoverRatio} 封面，但未提供；将保留平台默认抽帧缩略图（不强塞异方向封面）。`
    );
  }

  if (platforms.includes("bilibili") && !job.bilibili?.category) {
    warnings.push("未指定 job.bilibili.category（B 站分区），默认将尝试「人工智能」，建议按成片主旨显式指定。");
  }

  // 解析并校验可选定时发布配置（仅预填时间，绝不代点最终发布或提交排期按钮）
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const skipScheduleWindow = Boolean(options.skipScheduleWindow);
  const topScheduleAt = typeof job.scheduleAt === "string" ? job.scheduleAt.trim() : "";
  const schedules = {};
  for (const pKey of platforms) {
    schedules[pKey] = resolvePlatformSchedule(
      pKey,
      job[pKey],
      topScheduleAt,
      nowMs,
      errors,
      warnings,
      skipScheduleWindow
    );
  }
  if (Object.values(schedules).some(Boolean)) {
    const hasWechatOrDouyin = Boolean(schedules.wechat || schedules.douyin || schedules.x);
    if (hasWechatOrDouyin) {
      warnings.push(
        "已配置定时发布预填（仅预填时间、绝不代点提交）：抖音/微信视频号/X 定时设置不随草稿持久化（微信视频号开定时会直接禁用保存草稿），流水线将在复开草稿总检完成后的最后一步统一预填；此外微信视频号登录态约 1–2 小时易过期，留页后请及时手动确认提交。"
      );
    }
  }

  if (errors.length) {
    const err = new Error("任务配置校验未通过:\n- " + errors.join("\n- "));
    err.validationErrors = errors;
    if (activeViewport) err.activeViewport = activeViewport;
    throw err;
  }

  const baseDescription = typeof job.description === "string" ? job.description.trim() : "";
  const baseTopics = Array.isArray(job.topics) ? job.topics.map((t) => String(t).replace(/^#/, "").trim()).filter(Boolean) : [];
  const biliTags = Array.isArray(job.bilibili?.tags) && job.bilibili.tags.length
    ? job.bilibili.tags.map((t) => String(t).replace(/^#/, "").trim()).filter(Boolean)
    : baseTopics;

  const taskName = job.taskName || `五平台草稿 · ${title.slice(0, 18)}`;

  const topicLine = baseTopics.slice(0, 5).map((t) => `#${t}`).join(" ");
  const defaultWechatDesc = baseDescription
    ? [title, baseDescription, topicLine].filter(Boolean).join("\n\n")
    : (topicLine ? `${title} ${topicLine}` : title);

  const hasExplicitLocation =
    Object.prototype.hasOwnProperty.call(job, "location") ||
    (job.xhs && Object.prototype.hasOwnProperty.call(job.xhs, "location")) ||
    (job.douyin && Object.prototype.hasOwnProperty.call(job.douyin, "location")) ||
    (job.wechat && Object.prototype.hasOwnProperty.call(job.wechat, "location"));
  if (!hasExplicitLocation && platforms.some((p) => ["xhs", "douyin", "wechat"].includes(p))) {
    warnings.push(
      "未显式声明 location（小红书/抖音将留空不填，微信视频号将设为「不显示位置」）；地点绝不写死，开工前请先向作者确认本次是否添加地点及具体地标。"
    );
  }

  const topLocation = typeof job.location === "string" ? job.location.trim() : "";
  const topLocationQuery = typeof job.locationQuery === "string" ? job.locationQuery.trim() : "";
  const xhsLoc = resolvePlatformLocation(job.xhs, topLocation, topLocationQuery, false);
  const douyinLoc = resolvePlatformLocation(job.douyin, topLocation, topLocationQuery, false);
  const wechatLoc = resolvePlatformLocation(job.wechat, topLocation, topLocationQuery, true);

  return {
    mode: "video",
    taskName,
    spaceId: job.spaceId ?? null,
    pageLabels: job.pageLabels || {},
    platforms,
    title,
    description: baseDescription,
    titleMetrics: { xhsWeight, dyLen, biliLen, xLen: [...xTitle].length },
    video: videoMeta,
    covers,
    original,
    aiGenerated: job.aiGenerated,
    allowActivities,
    allowBlackBars,
    location: topLocation,
    scheduleAt: topScheduleAt,
    topics: baseTopics,
    xhs: {
      title: job.xhs?.title || title,
      description: job.xhs?.description ?? baseDescription,
      topics: job.xhs?.topics || baseTopics.slice(0, 5),
      location: xhsLoc.location,
      locationQuery: xhsLoc.locationQuery,
      scheduleAt: schedules.xhs || null,
      videoPath: xhsVideoPath,
      coverRatio: xhsCoverRatio,
      coverPath: covers[xhsCoverRatio]?.path || null,
    },
    douyin: {
      title: job.douyin?.title || title,
      description: job.douyin?.description ?? baseDescription,
      topics: job.douyin?.topics || baseTopics.slice(0, 5),
      location: douyinLoc.location,
      locationQuery: douyinLoc.locationQuery,
      scheduleAt: schedules.douyin || null,
      videoPath: douyinVideoPath,
      allowDownload: job.douyin?.allowDownload !== false,
      allowContinueExisting: Boolean(job.douyin?.allowContinueExisting),
      cover3x4: covers["3x4"]?.path || null,
      cover4x3: covers["4x3"]?.path || null,
    },
    bilibili: {
      title,
      category: job.bilibili?.category || "人工智能",
      tags: biliTags.slice(0, 10),
      description: job.bilibili?.description ?? baseDescription,
      authDeclaration: job.bilibili?.authDeclaration === true, // 默认不勾选「内容为自制：未经作者允许，禁止转载」
      scheduleAt: schedules.bilibili || null,
      videoPath: bilibiliVideoPath,
      cover4x3: covers["4x3"]?.path || null,
      cover16x9: covers["16x9"]?.path || null,
    },
    wechat: {
      topics: job.wechat?.topics || baseTopics.slice(0, 5),
      description: job.wechat?.description || defaultWechatDesc,
      shortTitle,
      location: wechatLoc.location,
      locationQuery: wechatLoc.locationQuery,
      scheduleAt: schedules.wechat || null,
      videoPath: wechatVideoPath,
      cover3x4: covers["3x4"]?.path || null,
      cover4x3: covers["4x3"]?.path || null,
    },
    x: {
      title: xTitle,
      description: job.x?.description || "",
      tweetText: job.x?.tweetText || "",
      scheduleAt: schedules.x || null,
      videoPath: xVideoPath,
      coverRatio: xCoverRatio,
      coverPath: xCoverPath,
    },
    warnings,
  };
}
