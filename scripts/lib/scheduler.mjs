/**
 * 事件驱动「谁传完谁先填、存完即趁间隙复查」抢跑流水线调度器（Ready-First Pipeline Scheduler）。
 *
 * 核心原则：
 * 1. 无头/浏览器解耦：所有 IO 均通过回调注入，便于纯 Node.js 单元测试覆盖所有调度边界；
 * 2. 前台 UI 严格互斥：任何时刻只允许 1 个平台占用浏览器前台执行 fillAndSave 或 verify；
 * 3. 非侵入式并发探测：所有处于 uploading 的平台并行执行只读 probe，零阻塞发现最快就绪者；
 * 4. 调度优先级（最大化利用上传/转码等待间隙）：
 *    P1. 已存稿且满落盘冷却期的平台 -> 立即执行复开验收（verifyEnabled=true 时）；
 *    P2. 探针判定已上传/转码就绪的平台 -> 立即执行填稿与存草稿（0 秒等待直存）；
 *    P3. 若仅剩最后 1 个未填稿平台（且无待复查平台），或某平台超过软探测超时/卡 0% -> 主动降级进入其自身 fillAndSave 兜底；
 *    P4. 全员均在上传且暂无可复查平台 -> 按需轻唤醒视频号后台页，再短休眠下一轮探测。
 * 5. 彻底故障隔离：单平台返回 needs_agent_fallback / needs_user_handoff 或抛异常时仅终结该平台，绝不阻断其余平台。
 */

export const DEFAULT_PLATFORM_PRIORITY = ["xhs", "douyin", "bilibili", "wechat", "wechat_mp", "x"];

function sortByPriority(keys, priorityOrder = DEFAULT_PLATFORM_PRIORITY) {
  const rank = (k) => {
    const idx = priorityOrder.indexOf(k);
    return idx >= 0 ? idx : 999;
  };
  return [...keys].sort((a, b) => rank(a) - rank(b));
}

export async function runReadyFirstPipeline({
  platforms,
  injectResults,
  verifyEnabled = false,
  needsVerify = () => true,
  probeUploadReady,
  fillAndSave,
  verify,
  afterVerify = null,
  wakeUpPage = null,
  pollIntervalMs = 2000,
  verifyCooldownMs = 4000,
  probeFallbackAfterMs = 240000,
  probeUnknownFallbackMs = 45000,
  stuckZeroFallbackMs = 42000,
  wakeupIntervalMs = 15000,
  maxWakeupsPerPlatform = 2,
  priorityOrder = DEFAULT_PLATFORM_PRIORITY,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onEvent = null,
}) {
  const startAt = now();
  const ordered = sortByPriority(platforms, priorityOrder);
  const timeline = [];

  const emit = (platform, event, extra = {}) => {
    const entry = {
      atMs: Math.max(0, now() - startAt),
      platform,
      event,
      ...extra,
    };
    timeline.push(entry);
    if (typeof onEvent === "function") {
      try {
        onEvent(entry);
      } catch {}
    }
  };

  // 初始化每个平台状态
  // states: "uploading" | "saved" | "done" | "failed"
  const state = {};
  const fillResults = {};
  const verifyResults = {};
  const audioRestored = {};

  for (const key of ordered) {
    const inj = injectResults?.[key];
    if (inj?.status !== "injected") {
      state[key] = {
        phase: "failed",
        injectedAt: startAt,
        savedAt: null,
        readyAt: null,
        stuckZeroSince: null,
        lastWakeupAt: startAt,
        wakeups: 0,
      };
      fillResults[key] = { inject: inj, status: inj?.status || "needs_agent_fallback" };
      emit(key, "inject_skipped", { status: fillResults[key].status });
    } else {
      state[key] = {
        phase: "uploading",
        injectedAt: startAt,
        savedAt: null,
        readyAt: null,
        stuckZeroSince: null,
        unknownSince: null,
        lastWakeupAt: startAt,
        wakeups: 0,
      };
    }
  }

  const executeFill = async (key, triggerReason) => {
    emit(key, "fill_start", { triggerReason });
    let res;
    try {
      res = await fillAndSave(key);
    } catch (err) {
      res = {
        status: "needs_agent_fallback",
        failedStep: "fill_exception",
        reason: err?.message || String(err),
      };
    }
    fillResults[key] = { inject: injectResults[key], ...res };
    if (res?.status === "ok") {
      const savedNow = now();
      state[key].savedAt = savedNow;
      if (verifyEnabled && needsVerify(key)) {
        state[key].phase = "saved";
        emit(key, "fill_ok", { next: "cooldown_verify", cooldownMs: verifyCooldownMs });
      } else {
        state[key].phase = "done";
        if (verifyEnabled && !needsVerify(key)) {
          verifyResults[key] = { status: "ok", note: "无需草稿箱复开，已保留原发布页交接。" };
          if (typeof afterVerify === "function") {
            audioRestored[key] = await afterVerify(key).catch(() => []);
          }
        }
        emit(key, "fill_ok", { next: "done" });
      }
    } else {
      state[key].phase = "failed";
      emit(key, "fill_failed", { status: res?.status || "needs_agent_fallback", failedStep: res?.failedStep || null });
    }
  };

  const executeVerify = async (key) => {
    emit(key, "verify_start");
    let res;
    try {
      res = await verify(key);
    } catch (err) {
      res = {
        status: "needs_agent_fallback",
        failedStep: "verify_exception",
        reason: err?.message || String(err),
      };
    }
    verifyResults[key] = res;
    if (typeof afterVerify === "function") {
      audioRestored[key] = await afterVerify(key).catch(() => []);
    }
    if (res?.status === "ok") {
      state[key].phase = "done";
      emit(key, "verify_ok");
    } else {
      state[key].phase = "failed";
      emit(key, "verify_failed", { status: res?.status || "needs_agent_fallback", failedStep: res?.failedStep || null });
    }
  };

  // 主调度循环：直到所有平台均进入 done 或 failed
  while (true) {
    const uploadingKeys = ordered.filter((k) => state[k].phase === "uploading");
    const savedKeys = ordered.filter((k) => state[k].phase === "saved");
    if (uploadingKeys.length === 0 && savedKeys.length === 0) {
      break;
    }

    const currentTs = now();

    // P1: 优先处理已存稿且满冷却时间的平台（趁其他慢平台还在上传，立刻完成复开总检）
    if (verifyEnabled && savedKeys.length > 0) {
      const readyToVerify = savedKeys
        .filter((k) => currentTs - state[k].savedAt >= verifyCooldownMs)
        .sort((a, b) => state[a].savedAt - state[b].savedAt);
      if (readyToVerify.length > 0) {
        await executeVerify(readyToVerify[0]);
        continue;
      }
    }

    // P2: 并行非侵入式探测全部 uploading 平台，谁先传完谁立刻填稿存草稿
    let probeMap = {};
    if (uploadingKeys.length > 0) {
      const entries = await Promise.all(
        uploadingKeys.map(async (key) => {
          const p = await probeUploadReady(key).catch((err) => ({
            ready: false,
            reason: "probe_exception",
            error: err?.message || String(err),
          }));
          return [key, p || { ready: false }];
        })
      );
      probeMap = Object.fromEntries(entries);

      const readyNow = [];
      const stuckFallback = [];
      const unknownFallback = [];
      const nowAfterProbe = now();

      for (const key of uploadingKeys) {
        const pr = probeMap[key];
        if (pr?.ready) {
          if (state[key].readyAt == null) {
            state[key].readyAt = nowAfterProbe;
            emit(key, "upload_ready", { reason: pr.reason || "ready" });
          }
          state[key].stuckZeroSince = null;
          state[key].unknownSince = null;
          readyNow.push(key);
        } else if (pr?.stuckZero) {
          state[key].unknownSince = null;
          if (state[key].stuckZeroSince == null) state[key].stuckZeroSince = nowAfterProbe;
          if (nowAfterProbe - state[key].stuckZeroSince >= stuckZeroFallbackMs) {
            stuckFallback.push(key);
          }
        } else {
          state[key].stuckZeroSince = null;
          if (pr?.activelyUploading || pr?.needsWakeup) {
            state[key].unknownSince = null;
          } else {
            if (state[key].unknownSince == null) state[key].unknownSince = nowAfterProbe;
            if (nowAfterProbe - state[key].unknownSince >= probeUnknownFallbackMs) {
              unknownFallback.push(key);
            }
          }
        }
      }

      if (readyNow.length > 0) {
        await executeFill(readyNow[0], probeMap[readyNow[0]]?.reason || "upload_ready");
        continue;
      }

      // 若某平台连续卡 0% 超过阈值，立即送入其 fillAndSave 产出明确兜底建议（不拖累其他平台）
      if (stuckFallback.length > 0) {
        await executeFill(stuckFallback[0], "stuck_zero_fallback");
        continue;
      }

      // P3a: 场上没有待复查的 saved 平台，且只剩最后 1 个 uploading 平台 -> 直接进入它自身的 fillAndSave（可预填并复用到期诊断）
      if (savedKeys.length === 0 && uploadingKeys.length === 1) {
        await executeFill(uploadingKeys[0], "last_remaining_platform");
        continue;
      }

      // P3b: 探针状态长期不明（疑似前端改版）或达到总体软探测超时 -> 主动降级进 fillAndSave 防止死等
      if (unknownFallback.length > 0 && savedKeys.length === 0) {
        await executeFill(unknownFallback[0], "probe_unknown_fallback");
        continue;
      }
      const overdue = uploadingKeys.filter((k) => nowAfterProbe - state[k].injectedAt >= probeFallbackAfterMs);
      if (overdue.length > 0 && savedKeys.length === 0) {
        await executeFill(overdue[0], "probe_soft_timeout_fallback");
        continue;
      }

      // P4a: 空闲期间如视频号因后台页签卡住 readyState===0，轻切前台唤醒一次
      if (typeof wakeUpPage === "function") {
        const wakeTarget = uploadingKeys.find(
          (k) =>
            probeMap[k]?.needsWakeup &&
            state[k].wakeups < maxWakeupsPerPlatform &&
            nowAfterProbe - state[k].lastWakeupAt >= wakeupIntervalMs
        );
        if (wakeTarget) {
          state[wakeTarget].wakeups += 1;
          state[wakeTarget].lastWakeupAt = nowAfterProbe;
          emit(wakeTarget, "wakeup_tab", { count: state[wakeTarget].wakeups });
          await wakeUpPage(wakeTarget).catch(() => {});
          continue;
        }
      }
    }

    // P4b: 计算精准休眠步长（若某 saved 平台很快到冷却期，不等满整个 pollIntervalMs）
    let waitMs = pollIntervalMs;
    if (verifyEnabled && savedKeys.length > 0) {
      const minRemainingCooldown = Math.min(
        ...savedKeys.map((k) => Math.max(0, verifyCooldownMs - (now() - state[k].savedAt)))
      );
      waitMs = Math.min(waitMs, minRemainingCooldown);
    }
    if (waitMs > 0) {
      await sleep(waitMs);
    }
  }

  return {
    ordered,
    fillResults,
    verifyResults,
    audioRestored,
    timeline,
    elapsedMs: Math.max(0, now() - startAt),
  };
}
