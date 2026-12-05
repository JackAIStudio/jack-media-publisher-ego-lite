import test from "node:test";
import assert from "node:assert/strict";
import { runReadyFirstPipeline } from "../scripts/lib/scheduler.mjs";

/**
 * 构建确定性虚拟时钟，确保调度器单测毫秒级跑完且 100% 可复现。
 */
function createVirtualClock() {
  let t = 0;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
    sleep: async (ms) => {
      t += ms;
    },
  };
}

test("抢跑填稿 + 趁慢平台上传间隙提前完成快平台复开总检（消除队头阻塞）", async () => {
  const clock = createVirtualClock();
  const readyAt = { xhs: 50000, douyin: 30000, bilibili: 5000, wechat: 40000, x: 1000 };
  const platforms = ["xhs", "douyin", "bilibili", "wechat", "x"];
  const injectResults = Object.fromEntries(platforms.map((k) => [k, { status: "injected" }]));

  const order = [];
  let activeUi = 0;
  let maxConcurrentUi = 0;

  const res = await runReadyFirstPipeline({
    platforms,
    injectResults,
    verifyEnabled: true,
    pollIntervalMs: 1000,
    verifyCooldownMs: 3000,
    probeFallbackAfterMs: 120000,
    now: clock.now,
    sleep: clock.sleep,
    probeUploadReady: async (key) => {
      const done = clock.now() >= readyAt[key];
      return { ready: done, activelyUploading: !done };
    },
    fillAndSave: async (key) => {
      activeUi++;
      maxConcurrentUi = Math.max(maxConcurrentUi, activeUi);
      order.push({ op: "fill", key, at: clock.now() });
      clock.advance(2000);
      activeUi--;
      return { status: "ok" };
    },
    verify: async (key) => {
      activeUi++;
      maxConcurrentUi = Math.max(maxConcurrentUi, activeUi);
      order.push({ op: "verify", key, at: clock.now() });
      clock.advance(1000);
      activeUi--;
      return { status: "ok" };
    },
    afterVerify: async () => [{ tag: "VIDEO", paused: true, muted: false }],
  });

  // 1. 严守前台 UI 单线程互斥
  assert.equal(maxConcurrentUi, 1, "UI operations must never overlap");

  // 2. X 最快传完（1s），必须第一个填稿且远在最慢的 xhs（50s）就绪前就已完成复开总检
  const xFill = order.find((e) => e.op === "fill" && e.key === "x");
  const xVerify = order.find((e) => e.op === "verify" && e.key === "x");
  const biliFill = order.find((e) => e.op === "fill" && e.key === "bilibili");
  const biliVerify = order.find((e) => e.op === "verify" && e.key === "bilibili");
  const xhsFill = order.find((e) => e.op === "fill" && e.key === "xhs");

  assert.equal(order[0].key, "x");
  assert.equal(order[0].op, "fill");
  assert.ok(xVerify.at < readyAt.xhs, `Expected x verify (${xVerify.at}) before xhs ready (${readyAt.xhs})`);
  assert.ok(biliVerify.at < readyAt.xhs, `Expected bilibili verify (${biliVerify.at}) before xhs ready (${readyAt.xhs})`);
  assert.ok(biliFill.at < xhsFill.at, "Expected bilibili fill before slow xhs fill");

  // 3. 冷却时间严格满足（verify.at - savedAt >= 3000）
  assert.ok(xVerify.at - (xFill.at + 2000) >= 3000);
  assert.ok(biliVerify.at - (biliFill.at + 2000) >= 3000);

  // 4. 全部平台均完成验收并恢复音频
  for (const k of platforms) {
    assert.equal(res.fillResults[k].status, "ok");
    assert.equal(res.verifyResults[k].status, "ok");
    assert.equal(res.audioRestored[k][0].muted, false);
  }
});

test("单平台失败或需登录交接时彻底隔离，不阻断其余平台跑完填稿与复开验收", async () => {
  const clock = createVirtualClock();
  const platforms = ["xhs", "douyin", "bilibili", "wechat", "x"];
  const injectResults = {
    xhs: { status: "injected" },
    douyin: { status: "needs_user_handoff", failedStep: "login", reason: "未登录" },
    bilibili: { status: "injected" },
    wechat: { status: "injected" },
    x: { status: "injected" },
  };

  const verified = [];
  const res = await runReadyFirstPipeline({
    platforms,
    injectResults,
    verifyEnabled: true,
    pollIntervalMs: 500,
    verifyCooldownMs: 1000,
    now: clock.now,
    sleep: clock.sleep,
    probeUploadReady: async () => ({ ready: true }),
    fillAndSave: async (key) => {
      clock.advance(500);
      if (key === "xhs") {
        return { status: "needs_agent_fallback", failedStep: "cover", reason: "模拟封面弹窗改版" };
      }
      return { status: "ok" };
    },
    verify: async (key) => {
      clock.advance(500);
      verified.push(key);
      return { status: "ok" };
    },
  });

  assert.equal(res.fillResults.douyin.status, "needs_user_handoff");
  assert.equal(res.fillResults.xhs.status, "needs_agent_fallback");
  assert.equal(res.verifyResults.xhs, undefined);
  assert.deepEqual(verified.sort(), ["bilibili", "wechat", "x"]);
});

test("微信视频号 needsWakeup 空闲唤醒 + 小红书卡 0% 自动早退兜底", async () => {
  const clock = createVirtualClock();
  let wechatAwoken = false;
  let wakeupCalls = 0;
  const triggers = {};

  const res = await runReadyFirstPipeline({
    platforms: ["xhs", "wechat"],
    injectResults: { xhs: { status: "injected" }, wechat: { status: "injected" } },
    verifyEnabled: true,
    pollIntervalMs: 5000,
    verifyCooldownMs: 2000,
    stuckZeroFallbackMs: 20000,
    wakeupIntervalMs: 10000,
    maxWakeupsPerPlatform: 2,
    now: clock.now,
    sleep: clock.sleep,
    probeUploadReady: async (key) => {
      if (key === "xhs") return { ready: false, stuckZero: true, activelyUploading: false };
      if (key === "wechat") {
        return wechatAwoken
          ? { ready: true, reason: "wechat_unlocked" }
          : { ready: false, needsWakeup: true, activelyUploading: false };
      }
      return { ready: false };
    },
    wakeUpPage: async (key) => {
      assert.equal(key, "wechat");
      wakeupCalls++;
      clock.advance(1000);
      wechatAwoken = true;
    },
    fillAndSave: async (key) => {
      clock.advance(1000);
      if (key === "xhs") return { status: "needs_agent_fallback", failedStep: "wait_upload", reason: "卡0%" };
      return { status: "ok" };
    },
    verify: async () => {
      clock.advance(500);
      return { status: "ok" };
    },
    onEvent: (ev) => {
      if (ev.event === "fill_start") triggers[ev.platform] = ev.triggerReason;
    },
  });

  assert.equal(wakeupCalls, 1);
  assert.equal(triggers.wechat, "wechat_unlocked");
  assert.equal(res.verifyResults.wechat.status, "ok");
  assert.equal(res.fillResults.xhs.status, "needs_agent_fallback");
});

test("前端改版导致探针状态不明时触发 unknownFallback 软降级，绝不死等", async () => {
  const clock = createVirtualClock();
  const triggers = {};

  const res = await runReadyFirstPipeline({
    platforms: ["xhs", "douyin"],
    injectResults: { xhs: { status: "injected" }, douyin: { status: "injected" } },
    verifyEnabled: false,
    pollIntervalMs: 5000,
    probeUnknownFallbackMs: 15000,
    probeFallbackAfterMs: 200000,
    now: clock.now,
    sleep: clock.sleep,
    probeUploadReady: async () => ({ ready: false, activelyUploading: false, reason: "probe_error" }),
    fillAndSave: async () => {
      clock.advance(1000);
      return { status: "ok" };
    },
    verify: async () => {
      throw new Error("pass1 mode (verifyEnabled=false) must not call verify");
    },
    onEvent: (ev) => {
      if (ev.event === "fill_start") triggers[ev.platform] = ev.triggerReason;
    },
  });

  assert.equal(triggers.xhs, "probe_unknown_fallback");
  assert.equal(triggers.douyin, "last_remaining_platform");
  assert.equal(res.fillResults.xhs.status, "ok");
  assert.equal(res.fillResults.douyin.status, "ok");
  assert.deepEqual(res.verifyResults, {});
});
