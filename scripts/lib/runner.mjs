import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  bringToFront,
  calcUploadTimeoutMs,
  muteAndPausePage,
  restorePausedUnmuted,
  spawnUnmutedPage,
} from "./utils.mjs";
import { probePlatformUploadReady } from "./probes.mjs";
import { runReadyFirstPipeline } from "./scheduler.mjs";
import { XHS_URL, xhsInspectAndInject, xhsFillAndSave, xhsReopenAndVerify } from "./xhs.mjs";
import { DOUYIN_URL, douyinInspectAndInject, douyinFillAndSave, douyinReopenAndVerify } from "./douyin.mjs";
import { BILI_URL, bilibiliInspectAndInject, bilibiliFillAndSave, bilibiliReopenAndVerify } from "./bilibili.mjs";
import { WECHAT_URL, wechatInspectAndInject, wechatFillAndSave, wechatVerifyAndLabel } from "./wechat.mjs";
import { X_URL, xInspectAndInject, xFillAndSave, xVerifyAndCompose } from "./x.mjs";
import { applyPlatformSchedule } from "./schedule.mjs";
import {
  IMAGE_PLATFORM_URLS,
  xhsImageInspectAndInject,
  xhsImageFillAndSave,
  xhsImageReopenAndVerify,
  douyinImageInspectAndInject,
  douyinImageFillAndSave,
  douyinImageReopenAndVerify,
  wechatImageInspectAndInject,
  wechatImageFillAndSave,
  wechatImageVerifyAndLabel,
  wechatMpImageInspectAndInject,
  wechatMpImageFillAndSave,
  wechatMpImageReopenAndVerify,
  xImageInspectAndInject,
  xImageFillAndVerify,
  bilibiliDynamicInspectAndInject,
  bilibiliDynamicFillAndVerify,
} from "./image-mode.mjs";

const PLATFORM_URLS = {
  xhs: XHS_URL,
  douyin: DOUYIN_URL,
  bilibili: BILI_URL,
  wechat: WECHAT_URL,
  x: X_URL,
};

/**
 * 复用已有空间或新建空间；严格遵循规范，绝不擅自接管 ownership === "user" 的其他空间。
 */
async function resolveSpace(ctx, job, mustExist = false) {
  const spaces = await ctx.listTaskSpaces();
  if (job.spaceId != null) {
    const entry = spaces.find((s) => s.id === job.spaceId);
    if (entry) {
      if (entry.ownership === "user") {
        throw new Error(
          `spaceId=${job.spaceId} 当前归属 user（${entry.name}），须先经用户明确同意后再 claimTaskSpace。`
        );
      }
      if (entry.ownership === "agentDelegatedToUser") {
        return ctx.takeOverTaskSpace(job.spaceId);
      }
      return ctx.taskSpace(job.spaceId);
    }
  }
  if (mustExist) {
    throw new Error(`未找到可继续的 TaskSpace (spaceId=${job.spaceId})，请先执行 pipeline / pass1 或检查 listTaskSpaces()。`);
  }
  const sameName = spaces.find((s) => s.name === job.taskName);
  if (sameName) {
    throw new Error(
      `已存在同名任务空间 id=${sameName.id} (ownership=${sameName.ownership})，请先向用户确认接管或改名，禁止盲目新建重传。`
    );
  }
  return ctx.taskSpace(job.taskName);
}

/**
 * 离线演练：严格遵循 SKILL.md 离线演练步骤，跑完自动 finish({ keep: [] })。
 */
async function runOfflineDrill(ctx, skillRoot) {
  const formUrl = pathToFileURL(path.join(skillRoot, "fixtures", "draft.html")).href;
  const clipPath = path.join(skillRoot, "fixtures", "clip.mp4");
  const coverPath = path.join(skillRoot, "fixtures", "cover-3x4.png");
  const fs = await import("node:fs");
  const clipBytes = fs.statSync(clipPath).size;
  const coverBytes = fs.statSync(coverPath).size;

  const task = await ctx.taskSpace("本机离线演练 · Ego 草稿验证");
  const p1 = task.page("p1");
  try {
    await p1.goto(formUrl, { timeout: 15000 });
    await p1.setInputFiles("#clip", [clipPath]);
    await p1.setInputFiles("#cover", [coverPath]);
    await p1.fill("#title", "Ego 草稿演练");
    await p1.selectOption("#topic", { label: "剪辑教程" });

    await p1.waitForFunction(
      () => {
        const saveBtn = document.querySelector("#save");
        const v = document.querySelector("#preview");
        const img = document.querySelector("#thumbnail");
        return !!saveBtn && !saveBtn.disabled && v?.duration > 0 && img?.naturalWidth > 0;
      },
      undefined,
      { timeout: 10000 }
    );

    const beforeSave = await p1.evaluate(() => {
      const clip = document.querySelector("#clip")?.files?.[0];
      const cover = document.querySelector("#cover")?.files?.[0];
      const v = document.querySelector("#preview");
      const img = document.querySelector("#thumbnail");
      return {
        clipName: clip?.name,
        clipSize: clip?.size,
        duration: v?.duration,
        coverName: cover?.name,
        coverSize: cover?.size,
        coverWidth: img?.naturalWidth,
        coverHeight: img?.naturalHeight,
      };
    });

    await p1.click("#save", { label: "save offline draft" });
    await p1.waitForSelector("#reopen", { state: "visible", timeout: 5000 });
    await p1.reload({ timeout: 15000 });
    await p1.waitForSelector("#reopen", { state: "visible", timeout: 5000 });
    await p1.click("#reopen", { label: "reopen offline draft" });
    await p1.waitForSelector("#details", { state: "visible", timeout: 5000 });

    const details = await p1.evaluate(() => JSON.parse(document.querySelector("#details")?.textContent || "{}"));
    const ok =
      beforeSave.clipSize === clipBytes &&
      beforeSave.coverSize === coverBytes &&
      details.title === "Ego 草稿演练" &&
      details.topic === "剪辑教程" &&
      Math.round(details.video?.duration) === 2 &&
      details.video?.bytes === clipBytes &&
      details.cover?.bytes === coverBytes &&
      details.cover?.width === 240 &&
      details.cover?.height === 320;

    await task.finish({ keep: [] });
    return {
      mode: "本机离线演练",
      ok,
      beforeSave,
      expectedBytes: { clipBytes, coverBytes },
      details,
    };
  } catch (err) {
    await task.finish({ keep: [] }).catch(() => {});
    return { mode: "本机离线演练", ok: false, error: err.message };
  }
}

function getFillHandlers(isImageMode) {
  return isImageMode
    ? {
        xhs: xhsImageFillAndSave,
        douyin: douyinImageFillAndSave,
        wechat: wechatImageFillAndSave,
        wechat_mp: wechatMpImageFillAndSave,
        x: xImageFillAndVerify,
        bilibili: bilibiliDynamicFillAndVerify,
      }
    : {
        xhs: xhsFillAndSave,
        douyin: douyinFillAndSave,
        bilibili: bilibiliFillAndSave,
        wechat: wechatFillAndSave,
        x: xFillAndSave,
      };
}

async function runPlatformVerify(task, key, page, job, isImageMode) {
  if (isImageMode) {
    if (key === "xhs") return xhsImageReopenAndVerify(page, job);
    if (key === "douyin") return douyinImageReopenAndVerify(page, job);
    if (key === "wechat") return wechatImageVerifyAndLabel(task, page, job);
    if (key === "wechat_mp") return wechatMpImageReopenAndVerify(page, job);
    if (key === "x") return xImageFillAndVerify(page, job);
    if (key === "bilibili") return { status: "ok", note: "B 站动态无草稿箱，已在填稿阶段保留原发布页交接。" };
    return { status: "needs_agent_fallback", failedStep: "verify_dispatch", reason: `未知平台: ${key}` };
  }

  let res;
  if (key === "xhs") res = await xhsReopenAndVerify(page, job);
  else if (key === "douyin") res = await douyinReopenAndVerify(page, job);
  else if (key === "bilibili") res = await bilibiliReopenAndVerify(page, job);
  else if (key === "wechat") res = await wechatVerifyAndLabel(task, page, job);
  else if (key === "x") res = await xVerifyAndCompose(page, job);
  else return { status: "needs_agent_fallback", failedStep: "verify_dispatch", reason: `未知平台: ${key}` };

  // 可选定时发布预填：严格在复开总检通过（且微信原页视频标注完成）之后的最后一步统一执行，绝不代点提交按钮
  const scheduleSpec = job?.[key]?.scheduleAt || null;
  if (res?.status === "ok" && scheduleSpec) {
    const schedRes = await applyPlatformSchedule(key, page, scheduleSpec);
    res.schedule = schedRes;
    if (schedRes && schedRes.status !== "ok") {
      res.status = schedRes.status || "needs_agent_fallback";
      res.failedStep = schedRes.failedStep || "schedule";
      res.issues = [...(res.issues || []), schedRes.reason || `${key} 定时发布预填失败`];
    }
  }
  return res;
}

/**
 * 公共前置阶段：开/接管空间 -> 分配未静音标签页 -> 并行导航 -> 验登录并注入素材 -> 静音。
 */
async function prepareAndInject(ctx, job) {
  const task = await resolveSpace(ctx, job, false);
  const existingPages = await task.pages();
  const pageMap = {};
  const pageLabels = { ...(job.pageLabels || {}) };

  // 通过跳板页 <a target="_blank"> 弹出原生未静音标签页；干活期间靠 DOM 静音，交接前恢复可听状态。
  const assignedLabels = new Set(Object.values(pageLabels).filter(Boolean));
  let launcherPage = null;
  let shouldCloseLauncher = false;
  const needNewCount = job.platforms.filter(
    (key) => !(pageLabels[key] && existingPages.some((p) => p.label === pageLabels[key]))
  ).length;
  if (needNewCount > 0) {
    if (!assignedLabels.has("p1") && existingPages.some((p) => p.label === "p1")) {
      launcherPage = task.page("p1");
      shouldCloseLauncher = true;
    } else {
      launcherPage = await task.newPage();
      shouldCloseLauncher = true;
    }
  }

  for (let i = 0; i < job.platforms.length; i++) {
    const key = job.platforms[i];
    if (pageLabels[key] && existingPages.some((p) => p.label === pageLabels[key])) {
      pageMap[key] = task.page(pageLabels[key]);
    } else {
      const np = await spawnUnmutedPage(task, launcherPage);
      pageMap[key] = np;
      pageLabels[key] = np.label;
    }
  }

  if (shouldCloseLauncher && launcherPage && !Object.values(pageLabels).includes(launcherPage.label)) {
    await launcherPage.close().catch(() => {});
  }

  const isImageMode = job.mode === "image";
  const urlMap = isImageMode ? IMAGE_PLATFORM_URLS : PLATFORM_URLS;

  console.error(`[publisher] spaceId=${task.spaceId} 已打开 ${job.platforms.length} 个标签页，开始并行导航并注入素材...`);

  await Promise.all(
    job.platforms.map((key) =>
      pageMap[key].goto(urlMap[key], { timeout: 30000 }).catch((e) => ({ navErr: e.message }))
    )
  );

  const injectHandlers = isImageMode
    ? {
        xhs: xhsImageInspectAndInject,
        douyin: douyinImageInspectAndInject,
        wechat: wechatImageInspectAndInject,
        wechat_mp: wechatMpImageInspectAndInject,
        x: xImageInspectAndInject,
        bilibili: bilibiliDynamicInspectAndInject,
      }
    : {
        xhs: xhsInspectAndInject,
        douyin: douyinInspectAndInject,
        bilibili: bilibiliInspectAndInject,
        wechat: wechatInspectAndInject,
        x: xInspectAndInject,
      };

  const injectResults = {};
  if (isImageMode) {
    for (const key of job.platforms) {
      try {
        injectResults[key] = await injectHandlers[key](pageMap[key], job);
      } catch (e) {
        injectResults[key] = { status: "needs_agent_fallback", failedStep: "inject", reason: e.message };
      }
    }
  } else {
    await Promise.all(
      job.platforms.map(async (key) => {
        try {
          injectResults[key] = await injectHandlers[key](pageMap[key], job);
        } catch (e) {
          injectResults[key] = { status: "needs_agent_fallback", failedStep: "inject", reason: e.message };
        }
      })
    );
  }

  await Promise.all(job.platforms.map((key) => muteAndPausePage(pageMap[key])));

  const injectedList = job.platforms.filter((k) => injectResults[k]?.status === "injected");
  console.error(`[publisher] 注入完成：已起传 [${injectedList.join(", ") || "无"}]，进入异步抢跑调度。`);

  return { task, pageMap, pageLabels, isImageMode, injectResults };
}

function logPipelineEvent(ev) {
  const sec = (ev.atMs / 1000).toFixed(1);
  const tail = ev.triggerReason
    ? ` (${ev.triggerReason})`
    : ev.reason
      ? ` (${ev.reason})`
      : ev.failedStep
        ? ` (${ev.status || "failed"}:${ev.failedStep})`
        : ev.next
          ? ` -> ${ev.next}`
          : "";
  console.error(`[publisher +${sec}s] ${ev.platform}: ${ev.event}${tail}`);
}

/**
 * 端到端异步抢跑流水线（--stage pipeline / auto，推荐默认通道）：
 * 5 平台并行起传 -> 谁先传完谁立刻拿前台填稿存草稿 -> 存完冷却几秒趁其余平台仍在上传直接复开总检 + 微信设标注 + 音频恢复。
 * 严守硬边界：不调用 finish()（仍须单独一步 --stage finish 留页交接），绝不点击任何发布/定时发布按钮。
 */
async function runPipeline(ctx, job) {
  const { task, pageMap, pageLabels, isImageMode, injectResults } = await prepareAndInject(ctx, job);
  const fillHandlers = getFillHandlers(isImageMode);
  const probeFallbackAfterMs = Math.round(calcUploadTimeoutMs(job.video?.sizeBytes, 120000, 360000) * 0.85);

  const runRes = await runReadyFirstPipeline({
    platforms: job.platforms,
    injectResults,
    verifyEnabled: true,
    needsVerify: (key) => !(isImageMode && (key === "bilibili" || key === "x")),
    probeUploadReady: (key) => probePlatformUploadReady(key, pageMap[key], job),
    fillAndSave: (key) => fillHandlers[key](pageMap[key], job),
    verify: (key) => runPlatformVerify(task, key, pageMap[key], job, isImageMode),
    afterVerify: (key) => restorePausedUnmuted(pageMap[key]),
    wakeUpPage: async (key) => {
      await bringToFront(pageMap[key]);
      await pageMap[key].waitForTimeout(1000);
      await muteAndPausePage(pageMap[key]);
    },
    pollIntervalMs: isImageMode ? 800 : 2000,
    verifyCooldownMs: isImageMode ? 2500 : 4000,
    probeFallbackAfterMs,
    onEvent: logPipelineEvent,
  });

  const results = {};
  const failedPlatforms = [];
  for (const key of job.platforms) {
    const f = runRes.fillResults[key];
    const v = runRes.verifyResults[key];
    if (f?.status !== "ok") {
      results[key] = { phase: "fill", ...f };
      failedPlatforms.push(key);
    } else if (v && v.status !== "ok") {
      results[key] = { phase: "verify", fill: f, ...v };
      failedPlatforms.push(key);
    } else {
      results[key] = {
        status: "ok",
        fill: f,
        verify: v || { status: "ok" },
      };
    }
  }

  const tabs = (await task.tabs()).map((t) => ({ label: t.label, title: t.title, url: t.url }));
  const allOk = failedPlatforms.length === 0;
  return {
    stage: "pipeline",
    spaceId: task.spaceId,
    taskName: job.taskName,
    pageLabels,
    allOk,
    failedPlatforms,
    elapsedSec: Number((runRes.elapsedMs / 1000).toFixed(1)),
    nextAction: allOk
      ? "全部平台已完成异步抢跑填稿、草稿复开总检与音频恢复！请写入 local/progress-*.json 后单独执行 --stage finish 留页交接。"
      : `部分平台未通过（${failedPlatforms.join(", ")}），其余绿灯平台已完成复开总检；请仅针对失败平台现场接管修补后运行 --stage pass2 --platforms ${failedPlatforms.join(",")}，全绿灯再执行 --stage finish。`,
    results,
    fillResults: runRes.fillResults,
    verifyResults: runRes.verifyResults,
    audioRestored: runRes.audioRestored,
    timeline: runRes.timeline,
    tabs,
  };
}

/**
 * Pass 1（向后兼容入口）：同样采用按上传就绪抢跑顺序填稿存草稿，但不自动执行复开总检。
 */
async function runPass1(ctx, job) {
  const { task, pageMap, pageLabels, isImageMode, injectResults } = await prepareAndInject(ctx, job);
  const fillHandlers = getFillHandlers(isImageMode);
  const probeFallbackAfterMs = Math.round(calcUploadTimeoutMs(job.video?.sizeBytes, 120000, 360000) * 0.85);

  const runRes = await runReadyFirstPipeline({
    platforms: job.platforms,
    injectResults,
    verifyEnabled: false,
    probeUploadReady: (key) => probePlatformUploadReady(key, pageMap[key], job),
    fillAndSave: (key) => fillHandlers[key](pageMap[key], job),
    wakeUpPage: async (key) => {
      await bringToFront(pageMap[key]);
      await pageMap[key].waitForTimeout(1000);
      await muteAndPausePage(pageMap[key]);
    },
    pollIntervalMs: isImageMode ? 800 : 2000,
    probeFallbackAfterMs,
    onEvent: logPipelineEvent,
  });

  const results = runRes.fillResults;
  const allOk = Object.values(results).every((r) => r.status === "ok");
  return {
    stage: "pass1",
    spaceId: task.spaceId,
    taskName: job.taskName,
    pageLabels,
    allOk,
    elapsedSec: Number((runRes.elapsedMs / 1000).toFixed(1)),
    nextAction: allOk
      ? "所有平台 Pass 1 均已绿灯存稿，可直接运行 --stage pass2 做统一复开总检。"
      : "存在非 ok 平台：请针对 needs_agent_fallback / needs_user_handoff 的平台单独接管修复后，再运行 --stage pass2。",
    results,
    timeline: runRes.timeline,
  };
}

/**
 * Pass 2（独立复开总检 / 单平台修补后复核入口）：五平台或指定平台复开核验 + 微信原页标注 + 音频恢复暂停未静音。
 */
async function runPass2(ctx, job) {
  const task = await resolveSpace(ctx, job, true);
  const pageLabels = job.pageLabels || {};
  const results = {};
  const audioRestored = {};
  const isImageMode = job.mode === "image";

  for (const key of job.platforms) {
    const label = pageLabels[key];
    if (!label) {
      results[key] = { status: "needs_agent_fallback", failedStep: "locate_tab", reason: `缺少 ${key} 的 pageLabel` };
      continue;
    }
    const page = task.page(label);
    results[key] = await runPlatformVerify(task, key, page, job, isImageMode);
    audioRestored[key] = await restorePausedUnmuted(page);
  }

  const tabs = (await task.tabs()).map((t) => ({ label: t.label, title: t.title, url: t.url }));
  const allOk = Object.values(results).every((r) => r.status === "ok");
  return {
    stage: "pass2",
    spaceId: task.spaceId,
    pageLabels,
    allOk,
    nextAction: allOk
      ? "全部验收绿灯且音频已恢复暂停未静音！请写入 local/progress-*.json 后执行 --stage finish 留页交接。"
      : "发现红灯项，请仅针对报错平台精准修补并复核后再执行 --stage finish。",
    results,
    audioRestored,
    tabs,
  };
}

/**
 * 独立 Finish 阶段：仅保留每平台最终编辑页并移交空间控制权给用户。
 */
async function runFinish(ctx, job) {
  const task = await resolveSpace(ctx, job, true);
  const keep = job.platforms.map((k) => job.pageLabels?.[k]).filter(Boolean);
  const tabsBefore = (await task.tabs()).map((t) => ({ label: t.label, title: t.title, url: t.url }));
  await task.finish({ keep });
  return {
    stage: "finish",
    finished: true,
    spaceId: task.spaceId,
    kept: keep,
    tabsBefore,
  };
}

export async function runStage(ctx, payload) {
  if (payload.stage === "offline") return runOfflineDrill(ctx, payload.skillRoot);
  if (payload.stage === "pipeline" || payload.stage === "auto") return runPipeline(ctx, payload.job);
  if (payload.stage === "pass1") return runPass1(ctx, payload.job);
  if (payload.stage === "pass2") return runPass2(ctx, payload.job);
  if (payload.stage === "finish") return runFinish(ctx, payload.job);
  throw new Error(`未知 stage: ${payload.stage}`);
}
