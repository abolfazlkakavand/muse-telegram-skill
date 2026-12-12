// Mini-app dashboard client (capability stage 6, item 17).
//
// The page itself holds no data and no secrets. The owner opens it
// from the /panel WebApp button, which carries a short-lived panel
// token in the URL; the token is read once, stripped from the URL,
// and sent (with Telegram's initData) in the POST body to
// /panel/data — never in a URL again. The relay authorizes both
// (see lib/panel.js) and returns the last snapshot the skill pushed.
// Refresh re-fetches the newest pushed snapshot; nothing ticks live
// and no model tokens are spent. All snapshot strings are rendered
// with textContent only, never innerHTML.
(function () {
  "use strict";
  var tg = window.Telegram && window.Telegram.WebApp;
  if (tg) {
    try { tg.ready(); tg.expand(); } catch (e) { /* older client */ }
  }

  var params = new URLSearchParams(location.search);
  var panelToken = params.get("t") || "";
  if (panelToken && window.history && history.replaceState) {
    // Keep the token out of the visible URL/history after first read.
    try { history.replaceState(null, "", location.pathname); } catch (e) {}
  }
  var initData = (tg && tg.initData) || "";

  var els = {};
  ["today", "refresh", "state", "state-title", "state-note", "content",
   "conn", "usage", "alarms", "browser", "update", "versions", "age"]
    .forEach(function (id) { els[id] = document.getElementById(id); });

  var FA_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
  function fa(value) {
    return String(value).replace(/[0-9]/g, function (d) {
      return FA_DIGITS[Number(d)];
    });
  }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function row(parent, key, value, ltr) {
    var r = el("div", "row");
    r.appendChild(el("span", "k", key));
    var v = el("span", ltr ? "v ltr" : "v", value);
    r.appendChild(v);
    parent.appendChild(r);
    return v;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  function showState(title, note) {
    els["state-title"].textContent = title;
    els["state-note"].textContent = note || "";
    els.state.classList.remove("hidden");
    els.content.classList.add("hidden");
  }

  function ageText(iso) {
    var t = Date.parse(iso || "");
    if (!isFinite(t)) return "";
    var secs = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (secs < 60) return "همین الان به‌روز شد";
    var mins = Math.round(secs / 60);
    if (mins < 60) return fa(mins) + " دقیقه پیش به‌روز شد";
    var hours = Math.round(mins / 60);
    return fa(hours) + " ساعت پیش به‌روز شد";
  }

  function render(data) {
    var s = data.snapshot || {};
    els.today.textContent = s.today_fa || "";
    clear(els.conn); clear(els.usage); clear(els.alarms);
    clear(els.browser); clear(els.update); clear(els.versions);

    var w = s.watchman || {};
    var connRow = el("div", "row");
    connRow.appendChild(el("span", "k", "واچمن"));
    var connVal = el("span", "v");
    var dot = el("span", "dot " + (w.running ? "on" : "off"));
    connVal.appendChild(dot);
    connVal.appendChild(document.createTextNode(
      w.running ? "در حال اجرا" : "متوقف"));
    connRow.appendChild(connVal);
    els.conn.appendChild(connRow);
    if (w.running && typeof w.heartbeat_age_s === "number") {
      row(els.conn, "آخرین ضربان", fa(Math.round(w.heartbeat_age_s)) + " ثانیه پیش");
    }
    if (w.consecutive_errors) {
      row(els.conn, "خطاهای پیاپی", fa(w.consecutive_errors));
    }
    var paired = s.paired || {};
    row(els.conn, "چت‌های وصل‌شده",
        fa(paired.total || 0) + " (" + fa(paired.private || 0)
        + " خصوصی، " + fa(paired.groups || 0) + " گروه)");
    if (typeof w.pending_unacked === "number") {
      row(els.conn, "پیام در انتظار", fa(w.pending_unacked));
    }
    var session = s.session || {};
    if (typeof session.handled === "number") {
      row(els.conn, "پیام‌های این چت",
          fa(session.handled) + " از " + fa(session.rotate_after || "—"));
    }
    if (s.bot_username) row(els.conn, "ربات", "@" + s.bot_username, true);

    var u = s.usage || {};
    if (typeof u.weekly_pct === "number") {
      row(els.usage, "مصرف هفتگی", "٪" + fa(Math.round(u.weekly_pct)));
      var bar = el("div", "bar" + (u.weekly_pct >= 95 ? " full"
                                   : u.weekly_pct >= 80 ? " hot" : ""));
      var fill = el("div");
      fill.style.width = Math.max(0, Math.min(100, u.weekly_pct)) + "%";
      bar.appendChild(fill);
      els.usage.appendChild(bar);
      if (u.weekly_reset) row(els.usage, "ریست هفتگی", u.weekly_reset, true);
    } else {
      els.usage.appendChild(el("div", "empty",
        "هنوز عدد مصرفی ثبت نشده — بعد از اولین جواب میوز اینجا میاد."));
    }
    if (u.tokens_left) row(els.usage, "توکن باقی‌مانده", u.tokens_left, true);
    if (typeof u.token_pct === "number") {
      row(els.usage, "توکن مصرف‌شده", "٪" + fa(Math.round(u.token_pct)));
    }

    var alarms = Array.isArray(s.alarms) ? s.alarms : [];
    if (!alarms.length) {
      els.alarms.appendChild(el("div", "empty", "آلارم فعالی نیست."));
    }
    alarms.forEach(function (a) {
      var box = el("div", "alarm");
      box.appendChild(el("div", "", a.text || "یادآوری"));
      var when = [a.display_fa, a.repeat_fa].filter(Boolean).join(" · ");
      if (a.telegram_delivery) when += " · 📩 تلگرام هم";
      box.appendChild(el("div", "when", when));
      els.alarms.appendChild(box);
    });
    if (typeof s.alarms_total === "number" && s.alarms_total > alarms.length) {
      els.alarms.appendChild(el("div", "empty",
        "و " + fa(s.alarms_total - alarms.length) + " آلارم دیگه…"));
    }

    var b = s.browser || {};
    var kindFa = { server: "🌐 مرورگر سرور", notte: "☁️ مرورگر Notte",
                   muse: "📸 مرورگر میوز" }[b.active_kind] || "انتخاب نشده";
    row(els.browser, "مرورگر فعال", kindFa);
    row(els.browser, "جلسهٔ سرور", b.server_open ? "باز است" : "بسته است");
    if (b.server_open && b.control) {
      row(els.browser, "کنترل", b.control === "user" ? "دست توست" : "دست میوز است");
    }
    row(els.browser, "جلسهٔ Notte", b.notte_open ? "باز است" : "بسته است");
    if (b.notte_open && b.notte_country) {
      row(els.browser, "کشور Notte", b.notte_country, true);
    }

    var upd = s.update || {};
    if (upd.available) {
      row(els.update, "نسخهٔ جدید", upd.latest_version || "", true);
      els.update.appendChild(el("div", "empty", upd.pending
        ? "سؤال نصبش توی چت ربات منتظر جوابته."
        : "برای نصب، توی چت ربات /checkupdate رو بزن."));
    } else {
      row(els.update, "وضعیت", "آخرین نسخه نصبه ✅");
      if (upd.latest_version) {
        row(els.update, "آخرین نسخهٔ منتشرشده", upd.latest_version, true);
      }
    }

    row(els.versions, "اسکیل تلگرام", s.skill_version || "—", true);
    row(els.versions, "رلهٔ سرور", data.relay_version || "—", true);
    if (s.timezone) row(els.versions, "منطقهٔ زمانی", s.timezone, true);

    els.age.textContent = "عکس لحظه‌ای وضعیت — " + ageText(s.generated_at)
      + " · دکمهٔ تازه‌سازی آخرین وضعیت رو می‌گیره (بدون مصرف توکن).";
    els.state.classList.add("hidden");
    els.content.classList.remove("hidden");
  }

  var loading = false;
  function load() {
    if (loading) return;
    if (!panelToken || !initData) {
      showState("این پنل فقط از داخل تلگرام باز می‌شه",
        "توی چت خصوصی ربات /panel رو بزن و از دکمه‌ای که می‌فرسته وارد شو.");
      return;
    }
    loading = true;
    els.refresh.disabled = true;
    fetch("/panel/data", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ init_data: initData, panel_token: panelToken }),
    }).then(function (res) {
      return res.json().catch(function () { return {}; })
        .then(function (body) { return { status: res.status, body: body }; });
    }).then(function (r) {
      if (r.status === 200 && r.body && r.body.ok) {
        render(r.body);
      } else if (r.status === 404) {
        showState("هنوز وضعیتی ثبت نشده",
          "یه بار توی چت ربات /panel رو بزن تا وضعیت تازه فرستاده بشه.");
      } else if (r.status === 429) {
        showState("چند دقیقه صبر کن",
          "تلاش‌های ناموفق زیاد شده؛ کمی بعد دوباره از /panel وارد شو.");
      } else {
        showState("دسترسی پنل تموم شده",
          "لینک پنل دو ساعت اعتبار داره. توی چت ربات دوباره /panel رو بزن.");
      }
    }).catch(function () {
      showState("به سرور وصل نشدم",
        "اینترنت یا سرور رو چک کن و دکمهٔ تازه‌سازی رو بزن.");
    }).finally(function () {
      loading = false;
      els.refresh.disabled = false;
    });
  }

  els.refresh.addEventListener("click", load);
  load();
})();
