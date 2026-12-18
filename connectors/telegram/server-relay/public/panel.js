// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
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
//
// Refresh feedback (owner request): a successful refresh shows a
// centered animated checkmark with the refresh time; a failed one
// shows a centered error mark and KEEPS the previous data on screen
// instead of replacing it with an error page.
(function () {
    "use strict";
    var tg = window.Telegram && window.Telegram.WebApp;
    if (tg) {
        try {
            tg.ready();
            tg.expand();
        }
        catch (e) { /* older client */ }
    }
    var params = new URLSearchParams(location.search);
    var panelToken = params.get("t") || "";
    if (panelToken && window.history && history.replaceState) {
        // Keep the token out of the visible URL/history after first read.
        try {
            history.replaceState(null, "", location.pathname);
        }
        catch (e) { }
    }
    var initData = (tg && tg.initData) || "";
    var els = {};
    ["today", "refresh", "state", "state-title", "state-note", "content",
        "conn", "usage", "alarms", "browser", "update", "versions", "age",
        "hero-status", "feedback", "feedback-title", "feedback-note",
        "feedback-mark"]
        .forEach(function (id) { els[id] = document.getElementById(id); });
    var FA_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
    function fa(value) {
        return String(value).replace(/[0-9]/g, function (d) {
            return FA_DIGITS[Number(d)];
        });
    }
    function el(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls)
            node.className = cls;
        if (text !== undefined && text !== null)
            node.textContent = String(text);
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
    function pillRow(parent, key, text, kind) {
        var r = el("div", "row");
        r.appendChild(el("span", "k", key));
        var v = el("span", "v");
        v.appendChild(el("span", "pill " + kind, text));
        r.appendChild(v);
        parent.appendChild(r);
        return v;
    }
    function clear(node) { while (node.firstChild)
        node.removeChild(node.firstChild); }
    function showState(title, note) {
        els["state-title"].textContent = title;
        els["state-note"].textContent = note || "";
        els.state.classList.remove("hidden");
        els.content.classList.add("hidden");
    }
    // ---- centered refresh feedback -----------------------------------
    var feedbackTimer = null;
    function haptic(kind) {
        try {
            if (tg && tg.HapticFeedback) {
                tg.HapticFeedback.notificationOccurred(kind);
            }
        }
        catch (e) { /* older client */ }
    }
    function showFeedback(ok, title, note) {
        var box = els.feedback;
        box.classList.remove("show", "ok", "err");
        // Restart the stroke-draw animation from zero every time.
        void box.offsetWidth;
        els["feedback-mark"].setAttribute("d", ok ? "M25 41 L36 52 L56 29" : "M29 29 L51 51 M51 29 L29 51");
        els["feedback-title"].textContent = title;
        els["feedback-note"].textContent = note || "";
        box.classList.add(ok ? "ok" : "err", "show");
        haptic(ok ? "success" : "error");
        if (feedbackTimer)
            clearTimeout(feedbackTimer);
        feedbackTimer = setTimeout(function () {
            box.classList.remove("show");
        }, ok ? 1500 : 2100);
    }
    function clockFa(date) {
        var h = String(date.getHours()).padStart(2, "0");
        var m = String(date.getMinutes()).padStart(2, "0");
        var s = String(date.getSeconds()).padStart(2, "0");
        return fa(h + ":" + m + ":" + s);
    }
    function ageText(iso) {
        var t = Date.parse(iso || "");
        if (!isFinite(t))
            return "";
        var secs = Math.max(0, Math.round((Date.now() - t) / 1000));
        if (secs < 60)
            return "همین الان به‌روز شد";
        var mins = Math.round(secs / 60);
        if (mins < 60)
            return fa(mins) + " دقیقه پیش به‌روز شد";
        var hours = Math.round(mins / 60);
        return fa(hours) + " ساعت پیش به‌روز شد";
    }
    function checkAgeText(iso) {
        var t = Date.parse(iso || "");
        if (!isFinite(t))
            return null;
        var mins = Math.round((Date.now() - t) / 60000);
        if (mins < 2)
            return "همین الان";
        if (mins < 60)
            return fa(mins) + " دقیقه پیش";
        var hours = Math.round(mins / 60);
        if (hours < 48)
            return fa(hours) + " ساعت پیش";
        return fa(Math.round(hours / 24)) + " روز پیش";
    }
    // Client-side guard (defense in depth, also covers an older skill
    // snapshot): a cached "latest" older than the installed version is
    // stale by definition and must never be shown as the latest
    // published release.
    function parseVer(v) {
        var m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || ""));
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    }
    function verCmp(a, b) {
        var pa = parseVer(a), pb = parseVer(b);
        if (!pa || !pb)
            return 0;
        for (var i = 0; i < 3; i++) {
            if (pa[i] !== pb[i])
                return pa[i] < pb[i] ? -1 : 1;
        }
        return 0;
    }
    function renderUpdate(s) {
        var upd = s.update || {};
        var current = upd.current_version || s.skill_version || "";
        var latest = upd.latest_version || null;
        var state = upd.state || null;
        if (latest && current && verCmp(latest, current) < 0) {
            latest = null;
            state = "ahead_of_cache";
        }
        var available = state === "available"
            || (!state && latest && current && verCmp(latest, current) > 0);
        var checked = checkAgeText(upd.last_check);
        if (available && latest) {
            pillRow(els.update, "نسخهٔ جدید", latest, "warn");
            els.update.appendChild(el("div", "note", upd.pending
                ? "سؤال نصبش توی چت ربات منتظر جوابته."
                : "برای نصب، توی چت ربات /checkupdate رو بزن."));
        }
        else if (state === "up_to_date" || (latest && current
            && verCmp(latest, current) === 0)) {
            pillRow(els.update, "وضعیت", "آخرین نسخه نصبه ✅", "ok");
            if (latest)
                row(els.update, "آخرین نسخهٔ منتشرشده", latest, true);
        }
        else if (state === "ahead_of_cache") {
            pillRow(els.update, "وضعیت", "آخرین نسخه نصبه ✅", "ok");
            els.update.appendChild(el("div", "note", "نسخهٔ نصبی از آخرین بررسی جدیدتره"
                + (checked ? " (بررسی " + checked + ")" : "")
                + "؛ بررسی بعدی خودکار انجام می‌شه."));
        }
        else {
            pillRow(els.update, "وضعیت", "هنوز بررسی نشده", "info");
            els.update.appendChild(el("div", "note", "برای بررسی فوری، توی چت ربات /checkupdate رو بزن."));
        }
        if (checked && state !== "ahead_of_cache") {
            row(els.update, "آخرین بررسی", checked);
        }
    }
    function render(data) {
        var s = data.snapshot || {};
        els.today.textContent = s.today_fa || "";
        clear(els.conn);
        clear(els.usage);
        clear(els.alarms);
        clear(els.browser);
        clear(els.update);
        clear(els.versions);
        var w = s.watchman || {};
        var hero = els["hero-status"];
        clear(hero);
        hero.appendChild(el("span", "dot " + (w.running ? "on" : "off")));
        hero.appendChild(document.createTextNode(w.running ? "متصل و در حال اجرا" : "واچمن متوقفه"));
        hero.classList.remove("hidden");
        var connRow = el("div", "row");
        connRow.appendChild(el("span", "k", "واچمن"));
        var connVal = el("span", "v");
        connVal.appendChild(el("span", "dot " + (w.running ? "on" : "off")));
        connVal.appendChild(document.createTextNode(w.running ? "در حال اجرا" : "متوقف"));
        connRow.appendChild(connVal);
        els.conn.appendChild(connRow);
        if (w.running && typeof w.heartbeat_age_s === "number") {
            row(els.conn, "آخرین ضربان", fa(Math.round(w.heartbeat_age_s)) + " ثانیه پیش");
        }
        if (w.consecutive_errors) {
            pillRow(els.conn, "خطاهای پیاپی", fa(w.consecutive_errors), "bad");
        }
        var paired = s.paired || {};
        row(els.conn, "چت‌های وصل‌شده", fa(paired.total || 0) + " (" + fa(paired.private || 0)
            + " خصوصی، " + fa(paired.groups || 0) + " گروه)");
        if (typeof w.pending_unacked === "number") {
            row(els.conn, "پیام در انتظار", fa(w.pending_unacked));
        }
        var session = s.session || {};
        if (typeof session.handled === "number") {
            row(els.conn, "پیام‌های این چت", fa(session.handled) + " از " + fa(session.rotate_after || "—"));
        }
        if (s.bot_username)
            row(els.conn, "ربات", "@" + s.bot_username, true);
        var u = s.usage || {};
        if (typeof u.weekly_pct === "number") {
            row(els.usage, "مصرف هفتگی", "٪" + fa(Math.round(u.weekly_pct)));
            var bar = el("div", "bar" + (u.weekly_pct >= 95 ? " full"
                : u.weekly_pct >= 80 ? " hot" : ""));
            var fill = el("div");
            fill.style.width = "0%";
            bar.appendChild(fill);
            els.usage.appendChild(bar);
            requestAnimationFrame(function () {
                fill.style.width = Math.max(0, Math.min(100, u.weekly_pct)) + "%";
            });
            if (u.weekly_reset)
                row(els.usage, "ریست هفتگی", u.weekly_reset, true);
        }
        else {
            els.usage.appendChild(el("div", "empty", "هنوز عدد مصرفی ثبت نشده — بعد از اولین جواب میوز اینجا میاد."));
        }
        if (u.tokens_left)
            row(els.usage, "توکن باقی‌مانده", u.tokens_left, true);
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
            if (a.telegram_delivery)
                when += " · 📩 تلگرام هم";
            box.appendChild(el("div", "when", when));
            els.alarms.appendChild(box);
        });
        if (typeof s.alarms_total === "number" && s.alarms_total > alarms.length) {
            els.alarms.appendChild(el("div", "empty", "و " + fa(s.alarms_total - alarms.length) + " آلارم دیگه…"));
        }
        var b = s.browser || {};
        var kindFa = { server: "🌐 مرورگر سرور", notte: "☁️ مرورگر Notte",
            muse: "📸 مرورگر میوز" }[b.active_kind] || "انتخاب نشده";
        row(els.browser, "مرورگر فعال", kindFa);
        pillRow(els.browser, "جلسهٔ سرور", b.server_open ? "باز است" : "بسته است", b.server_open ? "ok" : "info");
        if (b.server_open && b.control) {
            row(els.browser, "کنترل", b.control === "user" ? "دست توست" : "دست میوز است");
        }
        pillRow(els.browser, "جلسهٔ Notte", b.notte_open ? "باز است" : "بسته است", b.notte_open ? "ok" : "info");
        if (b.notte_open && b.notte_country) {
            row(els.browser, "کشور Notte", b.notte_country, true);
        }
        renderUpdate(s);
        row(els.versions, "اسکیل تلگرام", s.skill_version || "—", true);
        row(els.versions, "رلهٔ سرور", data.relay_version || "—", true);
        if (s.timezone)
            row(els.versions, "منطقهٔ زمانی", s.timezone, true);
        els.age.textContent = "عکس لحظه‌ای وضعیت — " + ageText(s.generated_at)
            + " · دکمهٔ تازه‌سازی آخرین وضعیت رو می‌گیره (بدون مصرف توکن).";
        els.state.classList.add("hidden");
        els.content.classList.remove("hidden");
    }
    var loading = false;
    var hasData = false;
    function postJson(path) {
        return fetch(path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ init_data: initData, panel_token: panelToken }),
        }).then(function (res) {
            return res.json().catch(function () { return {}; })
                .then(function (body) { return { status: res.status, body: body }; });
        });
    }
    function sleep(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }
    // Refresh = genuinely fresh data, end to end:
    // 1) POST /panel/refresh records the tap on the relay;
    // 2) the watchman sees it on its next loop (seconds while the
    //    panel is in use) and pushes a brand-new snapshot;
    // 3) we poll /panel/data until snapshot_at is newer than our
    //    request, then render and show the checkmark.
    // If no fresh snapshot lands in time (skill/watchman down), we
    // say so honestly and keep the previous data on screen.
    function refreshFresh() {
        return postJson("/panel/refresh").then(function (r) {
            if (r.status === 429) {
                showFeedback(false, "چند دقیقه صبر کن", "تلاش‌های ناموفق زیاد شده؛ کمی بعد دوباره بزن.");
                return null;
            }
            if (r.status !== 200 || !r.body || !r.body.ok) {
                showFeedback(false, "تازه‌سازی نشد", "شاید رله هنوز آپدیت نشده یا لینک پنل تموم شده؛ "
                    + "توی چت ربات دوباره /panel رو بزن.");
                return null;
            }
            var requestedAt = Date.parse(r.body.requested_at || "");
            var deadline = Date.now() + 45000;
            function poll() {
                return postJson("/panel/data").then(function (d) {
                    if (d.status === 200 && d.body && d.body.ok) {
                        var snapAt = Date.parse(d.body.snapshot_at || "");
                        if (isFinite(requestedAt) && isFinite(snapAt)
                            && snapAt > requestedAt) {
                            render(d.body);
                            hasData = true;
                            showFeedback(true, "به‌روز شد", "ساعت " + clockFa(new Date()) + " · دادهٔ تازه رسید");
                            return null;
                        }
                    }
                    else if (d.status === 401 || d.status === 429) {
                        showFeedback(false, "تازه‌سازی نشد", "لینک پنل تموم شده؛ توی چت ربات دوباره /panel رو بزن.");
                        return null;
                    }
                    if (Date.now() >= deadline) {
                        showFeedback(false, "دادهٔ تازه نرسید", "میوز جواب نداد؛ داده‌های قبلی هنوز روی صفحه‌ست. "
                            + "کمی بعد دوباره بزن.");
                        return null;
                    }
                    return sleep(1500).then(poll);
                }).catch(function () {
                    if (Date.now() >= deadline) {
                        showFeedback(false, "به سرور وصل نشدم", "داده‌های قبلی هنوز روی صفحه‌ست؛ اینترنت رو چک کن.");
                        return null;
                    }
                    return sleep(1500).then(poll);
                });
            }
            return sleep(600).then(poll);
        }).catch(function () {
            showFeedback(false, "به سرور وصل نشدم", "داده‌های قبلی هنوز روی صفحه‌ست؛ اینترنت رو چک کن.");
            return null;
        });
    }
    function load(isRefresh) {
        if (loading)
            return; // double-tap joins the running refresh
        if (!panelToken || !initData) {
            showState("این پنل فقط از داخل تلگرام باز می‌شه", "توی چت خصوصی ربات /panel رو بزن و از دکمه‌ای که می‌فرسته وارد شو.");
            return;
        }
        loading = true;
        els.refresh.disabled = true;
        els.refresh.classList.add("loading");
        var done = function () {
            loading = false;
            els.refresh.disabled = false;
            els.refresh.classList.remove("loading");
        };
        if (isRefresh && hasData) {
            refreshFresh().then(done, done);
            return;
        }
        postJson("/panel/data").then(function (r) {
            if (r.status === 200 && r.body && r.body.ok) {
                render(r.body);
                hasData = true;
            }
            else if (r.status === 404) {
                showState("هنوز وضعیتی ثبت نشده", "یه بار توی چت ربات /panel رو بزن تا وضعیت تازه فرستاده بشه.");
            }
            else if (r.status === 429) {
                showState("چند دقیقه صبر کن", "تلاش‌های ناموفق زیاد شده؛ کمی بعد دوباره از /panel وارد شو.");
            }
            else {
                showState("دسترسی پنل تموم شده", "لینک پنل دو ساعت اعتبار داره. توی چت ربات دوباره /panel رو بزن.");
            }
        }).catch(function () {
            showState("به سرور وصل نشدم", "اینترنت یا سرور رو چک کن و دکمهٔ تازه‌سازی رو بزن.");
        }).then(done, done);
    }
    els.refresh.addEventListener("click", function () { load(true); });
    load(false);
})();
