import path from "node:path";

/**
 * 五平台非侵入式只读上传/转码就绪探针（Ready-First Probes）。
 *
 * 设计铁律：
 * 1. 只读 DOM / 只读凭证 fetch，绝不切前台（不调 bringToFront），绝不触发任何点击或输入；
 * 2. 任何异常均安全降级返回 { ready: false, error }，交由调度器继续轮询或软降级；
 * 3. 绝不包含任何发布/定时发布/关联活动交互逻辑。
 */

async function probeXhsUploadReady(page, job) {
  const st = await page.evaluate(() => {
    const txt = (document.body?.innerText || "").replace(/\s+/g, " ");
    const hasEditor = !!document.querySelector('input.d-text[placeholder*="填写标题"]');
    const idx = txt.indexOf("视频文件");
    const vidSec = idx >= 0 ? txt.slice(idx, idx + 220) : txt.slice(0, 260);
    const hasEmptyPrompt = txt.includes("暂未上传视频") || txt.includes("拖拽或点击上传");
    const isUploading =
      /上传中|正在上传|取消上传|转码中|已上传\s*\d+%/.test(vidSec) ||
      txt.includes("取消上传") ||
      /\b上传中\s*\d+%/.test(txt);
    const hasDoneSignal =
      /重新上传|替换视频|上传成功|检测为高清视频|高清视频/.test(vidSec) ||
      txt.includes("检测为高清视频") ||
      txt.includes("替换视频");
    const isStuckZero = /\b0%/.test(vidSec) || hasEmptyPrompt;
    return { hasEditor, hasEmptyPrompt, isUploading, hasDoneSignal, isStuckZero };
  });
  const ready = st.hasEditor && !st.hasEmptyPrompt && !st.isUploading && st.hasDoneSignal;
  return {
    ready,
    activelyUploading: st.isUploading && !st.isStuckZero,
    stuckZero: st.isStuckZero && !ready,
    reason: ready ? "xhs_upload_done" : st.isStuckZero ? "xhs_stuck_zero" : "xhs_uploading",
    detail: st,
  };
}

async function probeDouyinUploadReady(page, job) {
  const st = await page.evaluate(() => {
    const txt = (document.body?.innerText || "").replace(/\s+/g, " ");
    const hasEditor = !!document.querySelector('input.semi-input[placeholder*="作品标题"]');
    const vids = [...document.querySelectorAll("video")].map((v) => ({
      rs: v.readyState,
      dur: Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : null,
      srcHost: (() => {
        try {
          return new URL(v.currentSrc || v.src).host;
        } catch {
          return "";
        }
      })(),
    }));
    const validVids = vids.filter((v) => v.dur && v.dur > 0.5);
    const hasCloudVideo = validVids.some((v) => v.srcHost && !v.srcHost.startsWith("blob"));
    const hasReupload = txt.includes("重新上传") || txt.includes("更换视频");
    const hasEmptyPrompt =
      txt.includes("将视频文件拖入此区域") || (txt.includes("点击上传") && !hasReupload);
    const isUploading =
      /上传中|正在上传|取消上传|转码中|已上传\s*\d+%/.test(txt) ||
      (!hasReupload && !hasCloudVideo && validVids.length === 0);
    return { hasEditor, hasEmptyPrompt, isUploading, hasCloudVideo, hasReupload, validVidCount: validVids.length };
  });
  const ready =
    st.hasEditor &&
    !st.hasEmptyPrompt &&
    !st.isUploading &&
    (st.hasCloudVideo || (st.hasReupload && st.validVidCount > 0));
  return {
    ready,
    activelyUploading: st.hasEditor && st.isUploading && !st.hasEmptyPrompt,
    reason: ready ? "douyin_upload_done" : "douyin_uploading",
    detail: st,
  };
}

async function probeBilibiliUploadReady(page, job) {
  const st = await page.evaluate(() => {
    const txt = document.body?.innerText || "";
    const hasEditor = !!document.querySelector('input.input-val[placeholder*="稿件标题"]');
    const uploadComplete = txt.includes("上传完成");
    const isUploading = /上传中|已上传|\d+%|等待上传/.test(txt) && !uploadComplete;
    return { hasEditor, uploadComplete, isUploading };
  });
  const ready = st.hasEditor && st.uploadComplete;
  return {
    ready,
    activelyUploading: st.hasEditor && st.isUploading,
    reason: ready ? "bilibili_upload_done" : "bilibili_uploading",
    detail: st,
  };
}

async function probeWechatUploadReady(page, job) {
  const st = await page.evaluate(() => {
    const root = document.querySelector("wujie-app")?.shadowRoot;
    if (!root) return { hasShadow: false, hasEditor: false, locked: true, validVidCount: 0 };
    const txt = root.body?.innerText || "";
    const hasEditor = !!root.querySelector("div.input-editor");
    const locked =
      txt.includes("文件上传中") ||
      txt.includes("转码中") ||
      txt.includes("取消上传") ||
      txt.includes("处理中");
    const validVidCount = [...root.querySelectorAll("video")].filter(
      (v) => Number.isFinite(v.duration) && v.duration > 0.5
    ).length;
    return { hasShadow: true, hasEditor, locked, validVidCount };
  });
  const ready = st.hasShadow && st.hasEditor && !st.locked && st.validVidCount > 0;
  // 视频号后台页签偶发 readyState===0 导致读不出本地时长，允许调度器在空闲时轻切前台唤醒
  const needsWakeup = st.hasShadow && !st.locked && st.validVidCount === 0;
  return {
    ready,
    activelyUploading: st.hasShadow && st.locked,
    needsWakeup,
    reason: ready ? "wechat_unlocked" : needsWakeup ? "wechat_needs_wakeup" : "wechat_uploading",
    detail: st,
  };
}

async function probeXUploadReady(page, job) {
  const fileName = path.basename(job.x?.videoPath || job.video?.path || "");
  const st = await page.evaluate((fn) => {
    const t = (document.body?.innerText || "").replace(/\s+/g, " ");
    const idx = fn ? t.indexOf(fn) : -1;
    const win = idx >= 0 ? t.slice(Math.max(0, idx - 60), idx + 120) : t.slice(0, 220);
    const uploading = /正在载入|正在上传|正在处理|处理中|Uploading|Processing|\d+%/.test(win);
    return { found: idx >= 0, uploading, win };
  }, fileName);
  const ready = st.found && !st.uploading;
  return {
    ready,
    activelyUploading: st.uploading,
    reason: ready ? "x_upload_done" : "x_uploading",
    detail: { found: st.found, uploading: st.uploading },
  };
}

/**
 * 统一探针入口：视频模式探测实际上传/转码就绪态，图文模式立即可填。
 */
export async function probePlatformUploadReady(platform, page, job) {
  if (job?.mode === "image") {
    return { ready: true, reason: "image_mode_immediate" };
  }
  try {
    if (platform === "xhs") return await probeXhsUploadReady(page, job);
    if (platform === "douyin") return await probeDouyinUploadReady(page, job);
    if (platform === "bilibili") return await probeBilibiliUploadReady(page, job);
    if (platform === "wechat") return await probeWechatUploadReady(page, job);
    if (platform === "x") return await probeXUploadReady(page, job);
    return { ready: true, reason: "unknown_platform_passthrough" };
  } catch (err) {
    return { ready: false, reason: "probe_error", error: err?.message || String(err) };
  }
}
