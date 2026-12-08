/**
 * 五平台视频定时发布预填与回读模块（2026-12-07 实测固化）
 *
 * 设计铁律：
 * 1. 只负责在 Pass 2 复开草稿总检完成之后，在交接原页预填定时开关与目标时间并严格回读确认；
 * 2. 绝不点击任何最终发布、提交排期或确认入队按钮（含小红书「定时发布」、抖音「发布」、B 站「立即投稿」、
 *    微信视频号「发表」、X 右下角主提交按钮 `button.tweetbtn` /「完成」）；
 * 3. 各平台控件差异（小红书失焦防关开关、抖音防静默回弹、B 站 5 分钟步长与先时后分顺序锁、
 *    微信视频号 wujie shadowRoot + `<ol>` 滚轮、X 12 小时制与气泡内前端「保存」）均按实测封装。
 */
import { bringToFront, collectLightDiagnostics, makeFallback, muteAndPausePage } from "./utils.mjs";

/**
 * 小红书：打开定时开关 -> fill("YYYY-MM-DD HH:mm") + Enter -> 点击安全标题失焦 -> 严格回读。
 * 踩坑防护：绝不可点击 `.has-tips`（「定时发布」文字），其位于 `.custom-switch-card` 内会反手关闭开关。
 */
export async function applyXhsSchedule(page, spec) {
  let step = "schedule_xhs_toggle";
  try {
    await bringToFront(page);
    await muteAndPausePage(page);

    const before = await page.evaluate(() => {
      const wrap = document.querySelector(".post-time-wrapper");
      wrap?.scrollIntoView({ block: "center", behavior: "instant" });
      const inp = wrap?.querySelector('input[type="checkbox"]');
      return { found: !!wrap, checked: !!inp?.checked };
    });
    if (!before.found) {
      return makeFallback(step, "小红书编辑页未找到 .post-time-wrapper 定时区块", await collectLightDiagnostics(page));
    }
    await page.waitForTimeout(250);

    if (!before.checked) {
      await page.click(".post-time-wrapper .d-switch", { label: "toggle xhs schedule switch" });
      await page.waitForTimeout(600);
    }

    step = "schedule_xhs_fill";
    const inputSel = ".post-time-wrapper .date-picker-container input.d-text";
    await page.waitForSelector(inputSel, { state: "visible", timeout: 5000 });
    await page.fill(inputSel, spec.formatted);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);

    // 点击外层「更多设置」标题失焦关闭日期弹窗，绝不点 `.has-tips` 以免误关开关
    const safeBlurSel = ".publish-page-content-settings-header .title";
    const hasSafeBlur = await page.evaluate((sel) => !!document.querySelector(sel), safeBlurSel);
    if (hasSafeBlur) {
      await page.click(safeBlurSel, { label: "blur xhs schedule picker" });
      await page.waitForTimeout(400);
    }

    step = "schedule_xhs_verify";
    const verified = await page.evaluate(() => {
      const wrap = document.querySelector(".post-time-wrapper");
      return {
        checked: !!wrap?.querySelector('input[type="checkbox"]')?.checked,
        value: wrap?.querySelector(".date-picker-container input.d-text")?.value?.trim() || "",
      };
    });

    if (!verified.checked || verified.value !== spec.formatted) {
      return makeFallback(
        step,
        `小红书定时回读不符：期望开启且为「${spec.formatted}」，实际 checked=${verified.checked}、value="${verified.value}"`,
        await collectLightDiagnostics(page)
      );
    }
    return { status: "ok", expected: spec.formatted, actual: verified.value, persistsInDraft: true };
  } catch (err) {
    return makeFallback(step, err, await collectLightDiagnostics(page));
  }
}

/**
 * 抖音：切换定时单选 -> fill("YYYY-MM-DD HH:mm") + Enter -> 点安全区失焦 -> 严格回读防静默回弹。
 * 踩坑防护：
 * 1. 抖音草稿不留存定时，必须在复开草稿后最后一步执行；
 * 2. 填 <2 小时时间时不会弹 toast 报错，而是静默回弹到最早合法值，必须严格比对回读值；
 * 3. 原生 checkbox 的 checked 属性失真，必须以 `<label data-checked="true">` 为准。
 */
export async function applyDouyinSchedule(page, spec) {
  let step = "schedule_douyin_toggle";
  try {
    await bringToFront(page);
    await muteAndPausePage(page);

    const toggleInfo = await page.evaluate(() => {
      const part = document.querySelector(".schedule-part-V615Zn");
      if (!part) return { found: false };
      part.scrollIntoView({ block: "center", behavior: "instant" });
      const labels = [...part.querySelectorAll("label")];
      const target = labels.find((l) => (l.innerText || "").includes("定时"));
      if (!target) return { found: true, hasTarget: false };
      const r = target.getBoundingClientRect();
      return {
        found: true,
        hasTarget: true,
        alreadyChecked: target.getAttribute("data-checked") === "true",
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
      };
    });
    if (!toggleInfo.found || !toggleInfo.hasTarget) {
      return makeFallback(step, "抖音编辑页未找到 .schedule-part-V615Zn 定时选项", await collectLightDiagnostics(page));
    }
    await page.waitForTimeout(250);

    if (!toggleInfo.alreadyChecked) {
      await page.mouse.click(toggleInfo.x, toggleInfo.y, { label: "select douyin schedule radio" });
      await page.waitForTimeout(600);
    }

    step = "schedule_douyin_fill";
    const inputSel = ".schedule-part-V615Zn input.semi-input";
    await page.waitForSelector(inputSel, { state: "visible", timeout: 5000 });
    await page.fill(inputSel, spec.formatted);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);

    // 定位「发布设置」标题安全失焦
    const blurPos = await page.evaluate(() => {
      const h = [...document.querySelectorAll(".title-bu2hyo")].find((el) => (el.innerText || "").includes("发布设置"));
      if (!h) return null;
      const r = h.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    });
    if (blurPos) {
      await page.mouse.click(blurPos.x, blurPos.y, { label: "blur douyin schedule picker" });
      await page.waitForTimeout(450);
    }

    step = "schedule_douyin_verify";
    const verified = await page.evaluate(() => {
      const part = document.querySelector(".schedule-part-V615Zn");
      const target = [...(part?.querySelectorAll("label") || [])].find((l) => (l.innerText || "").includes("定时"));
      return {
        checked: target?.getAttribute("data-checked") === "true",
        value: part?.querySelector("input.semi-input")?.value?.trim() || "",
      };
    });

    if (!verified.checked || verified.value !== spec.formatted) {
      return makeFallback(
        step,
        `抖音定时回读不符（可能触发 ≥2 小时静默回弹）：期望「${spec.formatted}」，实际 checked=${verified.checked}、value="${verified.value}"`,
        await collectLightDiagnostics(page)
      );
    }
    return {
      status: "ok",
      expected: spec.formatted,
      actual: verified.value,
      persistsInDraft: false,
      note: "抖音草稿不保存定时，已于复开编辑页直接设好（切勿再点暂存离开）。",
    };
  } catch (err) {
    return makeFallback(step, err, await collectLightDiagnostics(page));
  }
}

/**
 * B 站：打开开关 -> 按需切日期面板 -> 点开时间面板先选小时等解禁再选 5 分钟步长分钟 -> 回读。
 */
export async function applyBilibiliSchedule(page, spec) {
  let step = "schedule_bilibili_toggle";
  try {
    await bringToFront(page);
    await muteAndPausePage(page);

    const swInfo = await page.evaluate(() => {
      const sw = document.querySelector(".time-container .switch-container");
      if (!sw) return { found: false };
      sw.scrollIntoView({ block: "center", behavior: "instant" });
      const r = sw.getBoundingClientRect();
      return {
        found: true,
        active: sw.className.includes("active"),
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
      };
    });
    if (!swInfo.found) {
      return makeFallback(step, "B 站投稿页未找到 .time-container .switch-container 定时开关", await collectLightDiagnostics(page));
    }
    await page.waitForTimeout(250);

    if (!swInfo.active) {
      await page.mouse.click(swInfo.x, swInfo.y, { label: "toggle bilibili schedule switch" });
      await page.waitForTimeout(600);
    }

    // 按需切换日期（跨天/跨月）
    step = "schedule_bilibili_date";
    const curDate = await page.evaluate(
      () => document.querySelector(".d-time-container .date-picker-date .date-show")?.innerText?.trim() || ""
    );
    if (curDate !== spec.date) {
      await page.click(".d-time-container .date-picker-date", { label: "open bilibili schedule date picker" });
      await page.waitForTimeout(450);

      // 最多翻 2 次下个月（B 站最晚 15 天，至多跨 1 个月）
      for (let hop = 0; hop < 3; hop++) {
        const headerText = await page.evaluate(() => {
          const panel = document.querySelector(".d-time-container .date-picker-date-wrp .date-picker-panel") ||
            document.querySelector(".d-time-container .date-picker-body-wrp")?.parentElement;
          return panel?.innerText?.slice(0, 80) || "";
        });
        const wantYM = `${spec.year}`;
        const wantM = `${spec.month}月`;
        if (headerText.includes(wantYM) && (headerText.includes(wantM) || headerText.includes(`${String(spec.month).padStart(2, "0")}月`))) {
          break;
        }
        const nextBtn = await page.evaluate(() => {
          const panel = document.querySelector(".d-time-container .date-picker-body-wrp")?.parentElement;
          const icons = [...(panel?.querySelectorAll("i, button, span") || [])].filter((el) =>
            /next|right|arrow/i.test(el.className || "")
          );
          const btn = icons[icons.length - 1];
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
        });
        if (!nextBtn) break;
        await page.mouse.click(nextBtn.x, nextBtn.y, { label: "next month in bilibili calendar" });
        await page.waitForTimeout(300);
      }

      const dayClicked = await page.evaluate((targetDay) => {
        const body = document.querySelector(".d-time-container .date-picker-body-wrp");
        if (!body) return false;
        const candidates = [...body.querySelectorAll("*")].filter((el) => {
          if (el.children.length > 0) return false;
          const t = (el.innerText || "").trim();
          if (t !== String(targetDay)) return false;
          const cls = `${el.className || ""} ${el.parentElement?.className || ""}`;
          return !/disabled|other|prev|next|gray/i.test(cls);
        });
        if (!candidates.length) return false;
        candidates[0].click();
        return true;
      }, spec.day);
      if (!dayClicked) {
        return makeFallback(step, `B 站日期面板未能选中目标日期 ${spec.date}`, await collectLightDiagnostics(page));
      }
      await page.waitForTimeout(400);
    }

    // 选时间：必须先点小时等待分钟列解除 time-select-disabled，再点分钟（5 分钟步长）
    step = "schedule_bilibili_time";
    await page.click(".d-time-container .date-picker-timer", { label: "open bilibili schedule time picker" });
    await page.waitForTimeout(450);

    const hourStr = String(spec.hour).padStart(2, "0");
    const minStr = String(spec.minute).padStart(2, "0");

    const hRes = await page.evaluate((h) => {
      const cols = [...document.querySelectorAll(".d-time-container .time-picker-panel-select-wrp")];
      if (cols.length < 2) return { ok: false, reason: "missing_time_columns" };
      const item = [...cols[0].querySelectorAll(".time-picker-panel-select-item")].find(
        (x) => (x.innerText || "").trim() === h && !x.className.includes("disabled")
      );
      if (!item) return { ok: false, reason: `hour_${h}_unavailable` };
      item.scrollIntoView({ block: "center", behavior: "instant" });
      item.click();
      return { ok: true };
    }, hourStr);
    if (!hRes.ok) {
      return makeFallback(step, `B 站小时选择失败: ${hRes.reason}`, await collectLightDiagnostics(page));
    }
    await page.waitForTimeout(350);

    const mRes = await page.evaluate((m) => {
      const cols = [...document.querySelectorAll(".d-time-container .time-picker-panel-select-wrp")];
      const item = [...(cols[1]?.querySelectorAll(".time-picker-panel-select-item") || [])].find(
        (x) => (x.innerText || "").trim() === m && !x.className.includes("disabled")
      );
      if (!item) return { ok: false, reason: `minute_${m}_unavailable` };
      item.scrollIntoView({ block: "center", behavior: "instant" });
      item.click();
      return { ok: true };
    }, minStr);
    if (!mRes.ok) {
      return makeFallback(step, `B 站分钟选择失败: ${mRes.reason}`, await collectLightDiagnostics(page));
    }
    await page.waitForTimeout(350);

    // 点定时区块标题安全收起下拉
    const closePos = await page.evaluate(() => {
      const h3 = document.querySelector(".time-container h3.section-title-content-main");
      if (!h3) return null;
      const r = h3.getBoundingClientRect();
      return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    });
    if (closePos) {
      await page.mouse.click(closePos.x, closePos.y, { label: "close bilibili schedule dropdown" });
      await page.waitForTimeout(350);
    }

    step = "schedule_bilibili_verify";
    const verified = await page.evaluate(() => ({
      active: !!document.querySelector(".time-container .switch-container")?.className?.includes("active"),
      date: document.querySelector(".d-time-container .date-picker-date .date-show")?.innerText?.trim() || "",
      time: document.querySelector(".d-time-container .date-picker-timer .date-show")?.innerText?.trim() || "",
      timezone: document.querySelector(".d-time-container .date-picker-timezone-wrp input.bcc-select-input-inner")?.value || "",
    }));

    if (!verified.active || verified.date !== spec.date || verified.time !== spec.time) {
      return makeFallback(
        step,
        `B 站定时回读不符：期望 ${spec.date} ${spec.time}，实际 active=${verified.active}、${verified.date} ${verified.time}`,
        await collectLightDiagnostics(page)
      );
    }
    return {
      status: "ok",
      expected: spec.formatted,
      actual: `${verified.date} ${verified.time}`,
      timezone: verified.timezone,
      persistsInDraft: true,
    };
  } catch (err) {
    return makeFallback(step, err, await collectLightDiagnostics(page));
  }
}

/**
 * 微信视频号：在原编辑页最后一步设置（草稿复核与视频标注之后，设完绝不再点保存草稿）。
 * 踩坑防护：
 * 1. 位于 `wujie-app` shadowRoot，外层主框为 readonly；
 * 2. 时/分滚轮是 `<ol class="weui-desktop-picker__time__panel">` 而非 `<ul>`；
 * 3. 开启定时后底部「保存草稿」会加 `weui-desktop-btn_disabled` 禁存，且不会冲掉已设好的视频标注。
 */
export async function applyWechatSchedule(page, spec) {
  let step = "schedule_wechat_toggle";
  try {
    await bringToFront(page);
    await muteAndPausePage(page);

    const radioInfo = await page.evaluate(() => {
      const root = document.querySelector("wujie-app")?.shadowRoot || document;
      const wrap = root.querySelector(".post-time-wrap");
      if (!wrap) return { found: false };
      wrap.scrollIntoView({ block: "center", behavior: "instant" });
      const target = [...wrap.querySelectorAll("label")].find((l) => (l.innerText || "").trim() === "定时");
      if (!target) return { found: true, hasTarget: false };
      const r = target.getBoundingClientRect();
      return {
        found: true,
        hasTarget: true,
        alreadyChecked: !!target.querySelector("input")?.checked,
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
      };
    });
    if (!radioInfo.found || !radioInfo.hasTarget) {
      return makeFallback(step, "微信视频号原页未找到 .post-time-wrap 定时单选", await collectLightDiagnostics(page, true));
    }
    await page.waitForTimeout(250);

    if (!radioInfo.alreadyChecked) {
      await page.mouse.click(radioInfo.x, radioInfo.y, { label: "select wechat schedule radio" });
      await page.waitForTimeout(600);
    }

    // 点开日期时间面板
    step = "schedule_wechat_open_picker";
    const dtPos = await page.evaluate(() => {
      const root = document.querySelector("wujie-app")?.shadowRoot || document;
      const dt = root.querySelector(".post-time-wrap .weui-desktop-picker__dt");
      if (!dt) return null;
      dt.scrollIntoView({ block: "center", behavior: "instant" });
      const r = dt.getBoundingClientRect();
      return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    });
    if (!dtPos) {
      return makeFallback(step, "微信视频号未展开 .weui-desktop-picker__dt 发表时间控件", await collectLightDiagnostics(page, true));
    }
    await page.mouse.click(dtPos.x, dtPos.y, { label: "open wechat schedule picker" });
    await page.waitForTimeout(450);

    // 按需切换日期（跨天/跨月，最多 30 天）
    step = "schedule_wechat_date";
    const curDateVal = await page.evaluate(() => {
      const root = document.querySelector("wujie-app")?.shadowRoot || document;
      return (root.querySelector('.post-time-wrap input[placeholder="请选择发表时间"]')?.value || "").split(/\s+/)[0] || "";
    });
    if (curDateVal !== spec.date) {
      for (let hop = 0; hop < 3; hop++) {
        const hdText = await page.evaluate(() => {
          const root = document.querySelector("wujie-app")?.shadowRoot || document;
          return root.querySelector(".post-time-wrap .weui-desktop-picker__panel__hd")?.innerText || "";
        });
        if (hdText.includes(`${spec.year}年`) && hdText.includes(`${spec.month}月`)) break;
        const nextBtn = await page.evaluate(() => {
          const root = document.querySelector("wujie-app")?.shadowRoot || document;
          const btn = root.querySelector(".post-time-wrap .weui-desktop-btn__icon__right");
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
        });
        if (!nextBtn) break;
        await page.mouse.click(nextBtn.x, nextBtn.y, { label: "next month in wechat calendar" });
        await page.waitForTimeout(300);
      }

      const dayPicked = await page.evaluate((targetDay) => {
        const root = document.querySelector("wujie-app")?.shadowRoot || document;
        const table = root.querySelector(".post-time-wrap .weui-desktop-picker__table");
        if (!table) return false;
        const cells = [...table.querySelectorAll("td a, td span")].filter((el) => {
          if ((el.innerText || "").trim() !== String(targetDay)) return false;
          const cls = `${el.className || ""} ${el.parentElement?.className || ""}`;
          return !/disabled|not-current/i.test(cls);
        });
        if (!cells.length) return false;
        cells[0].click();
        return true;
      }, spec.day);
      if (!dayPicked) {
        return makeFallback(step, `微信视频号日历面板未能选中日期 ${spec.date}`, await collectLightDiagnostics(page, true));
      }
      await page.waitForTimeout(350);
    }

    // 点开内层时间框并从 <ol> 列表先选小时、再选分钟
    step = "schedule_wechat_time";
    const tPos = await page.evaluate(() => {
      const root = document.querySelector("wujie-app")?.shadowRoot || document;
      const inp = root.querySelector('.post-time-wrap input[placeholder="请选择时间"]');
      if (!inp) return null;
      const r = inp.getBoundingClientRect();
      return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    });
    if (!tPos) {
      return makeFallback(step, "微信视频号日历面板内未找到「请选择时间」输入框", await collectLightDiagnostics(page, true));
    }
    await page.mouse.click(tPos.x, tPos.y, { label: "open wechat hour minute wheel" });
    await page.waitForTimeout(400);

    const hourStr = String(spec.hour).padStart(2, "0");
    const minStr = String(spec.minute).padStart(2, "0");

    const hOk = await page.evaluate((h) => {
      const root = document.querySelector("wujie-app")?.shadowRoot || document;
      const ols = [...root.querySelectorAll(".post-time-wrap ol.weui-desktop-picker__time__panel")];
      if (ols.length < 2) return false;
      const li = [...ols[0].querySelectorAll("li")].find(
        (x) => (x.innerText || "").trim() === h && !x.className.includes("disabled")
      );
      if (!li) return false;
      li.scrollIntoView({ block: "center", behavior: "instant" });
      li.click();
      return true;
    }, hourStr);
    if (!hOk) {
      return makeFallback(step, `微信视频号小时滚轮未能选中 ${hourStr}`, await collectLightDiagnostics(page, true));
    }
    await page.waitForTimeout(300);

    const mOk = await page.evaluate((m) => {
      const root = document.querySelector("wujie-app")?.shadowRoot || document;
      const ols = [...root.querySelectorAll(".post-time-wrap ol.weui-desktop-picker__time__panel")];
      const li = [...(ols[1]?.querySelectorAll("li") || [])].find(
        (x) => (x.innerText || "").trim() === m && !x.className.includes("disabled")
      );
      if (!li) return false;
      li.scrollIntoView({ block: "center", behavior: "instant" });
      li.click();
      return true;
    }, minStr);
    if (!mOk) {
      return makeFallback(step, `微信视频号分钟滚轮未能选中 ${minStr}`, await collectLightDiagnostics(page, true));
    }
    await page.waitForTimeout(300);

    // 点标签安全收起面板
    const lblPos = await page.evaluate(() => {
      const root = document.querySelector("wujie-app")?.shadowRoot || document;
      const lbl = root.querySelector(".post-time-wrap .label");
      if (!lbl) return null;
      const r = lbl.getBoundingClientRect();
      return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    });
    if (lblPos) {
      await page.mouse.click(lblPos.x, lblPos.y, { label: "close wechat schedule picker" });
      await page.waitForTimeout(400);
    }

    step = "schedule_wechat_verify";
    const verified = await page.evaluate(() => {
      const root = document.querySelector("wujie-app")?.shadowRoot || document;
      const mainVal = root.querySelector('.post-time-wrap input[placeholder="请选择发表时间"]')?.value?.trim() || "";
      const timeVal = root.querySelector('.post-time-wrap input[placeholder="请选择时间"]')?.value?.trim() || "";
      const checked = !![...root.querySelectorAll(".post-time-wrap label")]
        .find((l) => (l.innerText || "").trim() === "定时")
        ?.querySelector("input")?.checked;
      return { checked, mainVal, timeVal };
    });

    if (!verified.checked || verified.mainVal !== spec.formatted) {
      return makeFallback(
        step,
        `微信视频号定时回读不符：期望「${spec.formatted}」，实际 checked=${verified.checked}、mainVal="${verified.mainVal}"`,
        await collectLightDiagnostics(page, true)
      );
    }
    return {
      status: "ok",
      expected: spec.formatted,
      actual: verified.mainVal,
      persistsInDraft: false,
      note: "微信视频号开启定时后「保存草稿」将变灰禁用，已于原编辑页最后一步完成设置并直接留页交接。",
    };
  } catch (err) {
    return makeFallback(step, err, await collectLightDiagnostics(page, true));
  }
}

/**
 * X (Media Studio)：在 `/library/<mediaKey>/compose` 撰写弹窗内展开排期气泡、设日期与 12 小时制时间并点气泡内前端「保存」。
 * 安全铁律：仅点击与「清除」并排的气泡内「保存」按钮，绝不触碰右下角主提交按钮（点击保存后其文案由「帖子」变为「完成」）。
 */
export async function applyXSchedule(page, spec) {
  let step = "schedule_x_open";
  try {
    await bringToFront(page);
    await muteAndPausePage(page);

    // 使用 page.click 自动滚入视口（避免矮视口下排期按钮位于折线外导致坐标空点）
    await page.click("button.iOWTLxsI", { label: "open x schedule popover" });
    await page.waitForTimeout(600);

    step = "schedule_x_date";
    // 在排期气泡内调整年月 select（若存在）与目标日期
    const selects = await page.evaluate(() => {
      const picker = document.querySelector(".DatePicker");
      if (!picker) return { found: false };
      const sels = [...picker.querySelectorAll("select")];
      return {
        found: true,
        count: sels.length,
        values: sels.map((s) => s.value),
      };
    });
    if (!selects.found) {
      return makeFallback(step, "X 撰写弹窗未展开 .DatePicker 排期面板", await collectLightDiagnostics(page));
    }

    // 若年月与目标不同，通过年份与月份 select 切换
    await page.evaluate(
      ({ targetYear, targetMonthIdx }) => {
        const picker = document.querySelector(".DatePicker");
        if (!picker) return;
        const sels = [...picker.querySelectorAll("select")];
        const yearSel = sels.find((s) => [...s.options].some((o) => o.value === String(targetYear)));
        if (yearSel && yearSel.value !== String(targetYear)) {
          yearSel.value = String(targetYear);
          yearSel.dispatchEvent(new Event("change", { bubbles: true }));
        }
        const monthSel = sels.find((s) => s !== yearSel && [...s.options].some((o) => o.value === String(targetMonthIdx)));
        if (monthSel && monthSel.value !== String(targetMonthIdx)) {
          monthSel.value = String(targetMonthIdx);
          monthSel.dispatchEvent(new Event("change", { bubbles: true }));
        }
      },
      { targetYear: spec.year, targetMonthIdx: spec.month - 1 }
    );
    await page.waitForTimeout(300);

    // 选中日历中对应的目标日期（非禁用且属于当前月）
    await page.evaluate((targetDay) => {
      const body = document.querySelector(".Calendar-body");
      if (!body) return;
      const cells = [...body.querySelectorAll("td, button")].filter((el) => {
        if ((el.innerText || "").trim() !== String(targetDay)) return false;
        const cls = `${el.className || ""} ${el.parentElement?.className || ""}`;
        return !el.disabled && !/disabled|outside|adjacent|other/i.test(cls);
      });
      if (cells.length) cells[0].click();
    }, spec.day);
    await page.waitForTimeout(300);

    step = "schedule_x_time";
    await page.waitForSelector("input.KwmPsjZt", { state: "visible", timeout: 5000 });
    await page.fill("input.KwmPsjZt", spec.time12);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(450);

    step = "schedule_x_save_popover";
    // 严格限定气泡内与「清除」并排的前端「保存」按钮，绝不碰主提交按钮
    const savePos = await page.evaluate(() => {
      const btn = [...document.querySelectorAll("button")].find(
        (b) => (b.innerText || "").trim() === "保存" && (b.parentElement?.innerText || "").includes("清除")
      );
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, disabled: !!btn.disabled };
    });
    if (!savePos) {
      return makeFallback(step, "未找到 X 排期气泡内的「保存」按钮", await collectLightDiagnostics(page));
    }
    if (savePos.disabled) {
      return makeFallback(step, `X 排期气泡内「保存」按钮处于禁用状态（时间=${spec.time12}）`, await collectLightDiagnostics(page));
    }
    await page.mouse.click(savePos.x, savePos.y, { label: "save x schedule in popover" });
    await page.waitForTimeout(600);

    step = "schedule_x_verify";
    const verified = await page.evaluate(() => ({
      schedBtn: document.querySelector("button.iOWTLxsI")?.innerText?.trim() || "",
      popoverStillOpen: !!document.querySelector(".DatePicker"),
    }));
    if (!verified.schedBtn || verified.schedBtn === "定时发送排期") {
      return makeFallback(
        step,
        `X 排期未生效：当前按钮文案仍为「${verified.schedBtn}」`,
        await collectLightDiagnostics(page)
      );
    }
    return {
      status: "ok",
      expected: `${spec.formatted} (${spec.time12})`,
      actual: verified.schedBtn,
      persistsInDraft: false,
      note: "已于 X 撰写弹窗内保存前端排期（刷新页面会重置）；右下角主提交按钮已自动变为「完成」，留待作者写完推文后手动确认。",
    };
  } catch (err) {
    return makeFallback(step, err, await collectLightDiagnostics(page));
  }
}

export async function applyPlatformSchedule(platformKey, page, spec) {
  if (!spec) return null;
  if (platformKey === "xhs") return applyXhsSchedule(page, spec);
  if (platformKey === "douyin") return applyDouyinSchedule(page, spec);
  if (platformKey === "bilibili") return applyBilibiliSchedule(page, spec);
  if (platformKey === "wechat") return applyWechatSchedule(page, spec);
  if (platformKey === "x") return applyXSchedule(page, spec);
  return { status: "skipped", reason: `平台 ${platformKey} 暂未接入定时预填` };
}
