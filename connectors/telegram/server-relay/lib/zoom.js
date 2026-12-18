// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Relay module (language-exec stages 11+13): page scale, pinch/slider gesture zoom.
// TypeScript source (stage 13); lib/zoom.js is generated from
// this file by scripts/build-ts.mjs — edit here, not there.
// See src/server.ts for the relay overview, security rules
// and environment docs.
import WebSocket from "ws";
import { tabViewport } from "./config.js";
import { sleep } from "./util.js";
import { activeTab } from "./tabs.js";
import { broadcastState } from "./screencast.js";
// The page's current zoom, from the page itself. Best-effort:
// any failure returns null and the caller decides what to do
// without it. Only the scale is read — NOT the visual viewport
// offset (pageLeft/pageTop). CDP touch points are CSS pixels
// relative to the VISUAL viewport's corner (protocol: "relative
// to the main frame's viewport in CSS pixels"; Browsentic's
// Android-phone browser: "Points are CSS pixels from the visual
// viewport's corner, never scaled by the pinch zoom"), so a frame
// point (ax, ay) maps to a CDP point (ax/scale, ay/scale) and
// Chrome adds the visual offset itself. Adding pageLeft/pageTop
// (the row-69 first attempt) turns the point into a PAGE
// coordinate: Chrome reads it as visual-viewport-relative, so
// the pinch lands off-screen / clamped whenever the view is
// panned — the "zoom goes top-left" the user reported. The
// offset is therefore deliberately NOT read here.
export async function readPageScale(tab) {
    try {
        const res = await tab.cdp.send("Runtime.evaluate", {
            expression: "window.visualViewport ? window.visualViewport.scale : 1",
            returnByValue: true,
        });
        const v = res.result && res.result.value;
        return Number.isFinite(v) && v > 0 ? v : null;
    }
    catch {
        return null;
    }
}
// Row 67: re-read the page's ACTUAL scale and make the relay's
// tracking + the client's slider agree with it. A fresh page loads
// at 1, but a back/forward restore (bfcache) keeps the page's old
// zoom — assuming 1 after a navigation leaves the slider at 0
// while the page is still zoomed (the video's f13). Always
// broadcasts the state, even when the read fails (the current
// tracking is the best guess then); a failed read on a restore is
// corrected by the next reconciliation pass below.
const SCALE_RECONCILE_MS = Number(process.env.SCALE_RECONCILE_MS || 3000);
const SCALE_READ_TIMEOUT_MS = 2000;
export async function resyncScale(session, tab) {
    if (!session || session.closed || !tab)
        return;
    try {
        const actual = await withTimeout(readPageScale(tab), SCALE_READ_TIMEOUT_MS, null);
        if (Number.isFinite(actual) && actual > 0) {
            session.lastPageScale = actual;
            session.confirmedScale = actual;
        }
    }
    catch { /* keep the current tracking; broadcast anyway */ }
    broadcastState(session);
}
// Periodic scale reconciliation (row 67): the slider and the page
// can drift apart if a zoom message is dropped in transit (the
// relay never sees it, so its tracking is right but the client's
// slider shows a value the page never reached) or if a navigation
// scale read fails. Every few seconds, when a viewer is attached
// and no gesture is in flight, re-read the actual scale and
// broadcast it, so the slider snaps back to the page's true scale
// instead of showing a value the page never reached. Skipped while
// a gesture is in flight so it never fights an active zoom, and
// skipped with no viewers (nothing to sync).
async function reconcileScale(session) {
    if (!session || session.closed)
        return;
    if (session.viewers.size === 0)
        return;
    const g = session.zoomGesture;
    if (g && g.inFlight)
        return;
    const tab = activeTab(session);
    if (!tab)
        return;
    await resyncScale(session, tab);
}
export function startScaleReconciler(session) {
    if (session.scaleReconciler)
        return;
    session.scaleReconciler = setInterval(() => {
        void reconcileScale(session);
    }, SCALE_RECONCILE_MS);
    if (typeof session.scaleReconciler.unref === "function") {
        session.scaleReconciler.unref();
    }
}
export function stopScaleReconciler(session) {
    if (session.scaleReconciler) {
        clearInterval(session.scaleReconciler);
        session.scaleReconciler = null;
    }
}
// After a pinch, set the scale the fingers asked for. The client's
// corrected move is only a gesture for immediate feedback — it can
// never land exactly, because the live probe (2026-12-09, real
// Chrome via Notte) proved the move's scale factor f(r) depends on
// Row 66: bounds on the gesture + the scale it is relative to.
// A zoom must never freeze. The row-65 gestureZoom could strand the
// zoom in two ways, and the user hit both: the slider stuck on 73,
// then a pinch stuck on 100 (max), and at 100 even touch died.
// (1) inFlight could stay true forever: the `session.closed` early
// return after the gesture skipped the clear, and a slow/hung CDP
// call stalled the pipeline while every later zoom (slider AND
// pinch — both go through here) was swallowed into `pending` and
// never applied. The client kept sending (the slider value moved
// to 0) but the page never moved. A new navigation reset it only
// because frameNavigated resets lastPageScale — it never touched
// zoomGesture. (2) The gesture factor drifted the anchor: it was
// computed from lastPageScale, which is set OPTIMISTICALLY to the
// target before the gesture lands. If the gesture undershoots (or
// the landing read fails and the optimistic value is never
// corrected), the next factor is relative to a scale Chrome never
// had, so the error compounds across a drag and the view goes
// crooked — and the `target === from` early return could drop a
// zoom the page still needed, because `from` was the optimistic
// guess. Touch is divided by the same optimistic scale, so at max
// zoom a wrong divisor makes taps land far off ("touch died").
// Fix: the factor is relative to confirmedScale (a scale a read
// actually confirmed); a failed read reverts lastPageScale to it;
// there is no "already there" early return (a stale confirmed scale
// would drop a zoom the page still needs — the freeze shape); the
// in-flight section is in try/finally so inFlight is ALWAYS cleared;
// the gesture and the landing read are bounded by timeouts; a landing
// that misses the target by >2% gets one correction gesture (same
// anchor); a timed-out/failed gesture clears any stuck Chrome touch
// state with an empty touchCancel so touch cannot die with the zoom.
// The ~30/sec fire-and-forget flow is unchanged (one in flight +
// latest pending, no per-move screenshot), so the smoothness the
// user praised stays.
// The pinch gesture is applied by the compositor ASYNCHRONOUSLY —
// real Chrome lands the zoom AFTER the CDP command returns, so a
// scale read immediately after the gesture can return the STALE
// pre-gesture scale. The relay used to trust that first read: it
// set confirmed/lastPageScale to the stale value, broadcast it (the
// client's slider snapped to the WRONG value), and fired a landing
// correction with a factor relative to a scale Chrome never had
// (the first gesture was still landing, so the correction could
// overshoot). The row-67 reconciler eventually corrected the slider,
// but only up to 3s later, and during a drag it skips (a gesture is
// in flight) — so the slider visibly jumped to the wrong value and
// the tracking diverged. Proven by the async-gesture experiment
// (zoom-delay-experiment.test.mjs): with the gesture landing 300ms
// after the CDP reply, a drag to 97 left the page at 2.90 but the
// relay broadcast 1 and the slider showed 0 until the reconciler
// corrected it 2s later.
// Fix: after a gesture, read the scale, and if it is still far from
// the target (it has not moved yet — a stale read — or the gesture
// genuinely undershot), wait one settle beat and re-read once, so
// the tracking, correction and broadcast use the TRUE settled
// scale. The fast path (gesture landed accurately) reads once and
// adds no delay, so smoothness is unchanged.
const GESTURE_SETTLE_MS = Number(process.env.GESTURE_SETTLE_MS || 120);
const GESTURE_TIMEOUT_MS = Number(process.env.GESTURE_TIMEOUT_MS || 5000);
const GESTURE_READ_TIMEOUT_MS = Number(process.env.GESTURE_READ_TIMEOUT_MS || 3000);
const GESTURE_CORRECTION_TOLERANCE = 0.02;
// Race a promise against a timeout; on timeout resolve to `fallback`
// (never reject), so a slow/hung CDP call cannot stall the caller.
function withTimeout(promise, ms, fallback) {
    let timer = null;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
        if (typeof timer.unref === "function")
            timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => {
        if (timer)
            clearTimeout(timer);
    });
}
// Row 69: zoom with REAL two-finger touch events, not
// Input.synthesizePinchGesture. Live proof (2026-12-11, real Chrome
// 158 on the owner's relay): the synthetic pinch zooms IN but NEVER
// zooms out — a factor < 1 (even a small step, e.g. 0.92) leaves the
// page scale unchanged on Google AND on example.com, so the slider
// drag back to 5 left the page at 97's zoom and the reconciler could
// only report the (correct) stuck scale, never fix it. Real touch
// events do zoom out: a two-finger pinch-in via dispatchTouchEvent
// took Google 2.90 -> 1.0 and example.com 2.41 -> 1.0, and a
// pinch-out took 2.90 -> 4.0. Chrome's own pinch handling anchors
// at the fingers' midpoint and pans the visual viewport, so the
// anchor stays fixed on both axes — the same reason row 65 chose
// the native pinch in the first place. The relay therefore drives
// every zoom (slider, live finger pinch, release correction) with
// real touch events; the synthetic gesture is not used for zoom.
// The touch points are CSS pixels relative to the VISUAL
// viewport's corner (CDP: "relative to the main frame's viewport
// in CSS pixels"): a frame point (ax, ay) maps to a CDP point
// (ax/scale, ay/scale), and Chrome adds the visual offset itself.
// The visual viewport is 1280/scale x 900/scale CSS px, so the
// points are clamped to that, not to the 1280x900 frame.
const TOUCH_PINCH_START_PX = 400; // max starting finger distance,
// CSS px (row 71: was 200 — see below; the actual start distance
// is also bounded by the room around the anchor).
const TOUCH_PINCH_MIN_PX = 30; // keep the end distance above the
// ~27.5-dip minimum scaling span so Chrome still recognises a pinch.
// 30 (not 40): a pinch at scale 3 has a small visual viewport, so
// halving its distance must not be clamped up — clamping distorts
// the ratio and the zoom lands short of its target (row 69).
// Row 71: the standalone pinch is SEVERAL touchMoves (6) with a
// LARGE starting distance and the fingers' midpoint FIXED in CDP
// coordinates. Live measurement on real Chrome 158 (2026-12-11,
// the owner's relay, Google, d0 = starting finger distance):
// a single short pinch applies only a FRACTION of the requested
// ratio, and small ratios do NOTHING — from scale 1.13 a 0.87
// ratio at d0=200 moved the scale by 0 (1, 4, 8 slow moves and a
// hold all did nothing), and from scale 1.0 a 1.15 ratio at
// d0=200 also did nothing. That dead zone is what stranded the
// row-70 zoom-out at slider 11-13: its converge loop requested
// factors near 1 (0.85, 0.88, ...) that Chrome ignored. Two
// things break the dead zone, both measured live:
// - More moves accumulate: ratio 1.30 at d0=200 landed 1.130
//   (1 move), 1.160 (8), 1.239 (20); ratio 1.93 landed 1.678
//   (1), 2.029 (4), 2.261 (8).
// - A larger starting distance (more finger travel): ratio 1.15
//   landed 1.000 (d0=200), 1.070 (d0=400), 1.120 (d0=600);
//   ratio 0.87 from scale 1.13 landed factor 1.000 (d0=200),
//   0.932 (d0=400, 4 moves), 0.913 (d0=400, 8 moves).
// The midpoint stays FIXED in CDP coordinates (anchor /
// scaleBefore) for every move: Chrome anchors at the fingers'
// midpoint, and a fixed midpoint kept the centre content centred
// in live screenshots (zoom-in to scale 1.82, logo/search/chips
// centred). Recomputing the midpoint per step from the EXPECTED
// scale drifted the anchor live (content shifted, search box
// focused) and in the fake (row 65: 640 -> 639.88) — do not
// re-try it. The remaining undershoot is closed by the
// compensation + converge loop below. The live finger pinch
// stays one move per gestureZoom call (the user's real fingers
// move continuously; he confirmed it works).
const TOUCH_PINCH_MOVES = 6;
const TOUCH_PINCH_STEP_MS = 16;
const TOUCH_PINCH_MAX_PX = 600; // live finger pinch only: cap the
// moved distance so a correction cannot throw the user's fingers
// across the viewport (the standalone pinch is bounded by the
// room around its anchor instead).
const TOUCH_PINCH_IDS = [9001, 9002]; // fresh ids for a relay-made
// pinch, far from the client's finger ids, so a slider zoom never
// collides with a real finger already down.
const ZOOM_NO_PROGRESS_MAX = 2; // bail-out (row 69, perf): if the
// scale does not move at all for this many consecutive attempts at
// the same target, stop retrying it — a zoom that cannot land must
// not spin the gesture + settle + correction loop forever and
// saturate the shared CDP connection (the lag / low-frame-rate the
// user reported). The true scale is broadcast instead, so the
// slider still agrees with the page.
// Row 71: converge loop at the end of a drag (landing) +
// over-request compensation. Even a multi-move, large-distance
// pinch undershoots small factors (live: ratio 1.15 at d0=400
// landed 1.070), so the requested ratio over-asks: the gain is
// largest for small factors (where Chrome's dead zone eats the
// step) and tapers to 1 for large factors (which already land
// at or past the request — live: ratio 1.93 at d0=200, 4 moves
// landed 2.029). For a target of exactly 1.0 (slider 0) the
// ratio is pushed to at most 0.70: the scale clamps at 1, so
// overshooting is safe, and 0.70 reached 1.0 live even from the
// old stall point (scale 1.13, d0=200, 1 move). The converge
// loop then repeats corrections from fresh reads until the
// scale is within tolerance; each correction is pushed at least
// ZOOM_CONVERGE_MIN_PUSH outside 1 so it cannot land in the dead
// zone and creep, and the push halves whenever a correction
// overshoots to the other side, so it converges instead of
// oscillating around an intermediate target. Only at the end of
// a drag (no pending zoom): mid-drag the lightweight path below
// skips it, so a drag stays fast.
const ZOOM_CONVERGE_MAX = 6;
const ZOOM_CONVERGE_MIN_PUSH = 0.08;
const ZOOM_OUT_TO_ONE_RATIO = 0.70;
function pinchRatioFor(factor, target) {
    if (!Number.isFinite(factor) || factor <= 0)
        return 1;
    if (target <= 1 && factor < 1) {
        return Math.min(factor, ZOOM_OUT_TO_ONE_RATIO);
    }
    const gap = Math.abs(factor - 1);
    // Large zoom-in factors land PAST the request (live: ratio
    // 1.9332, 6 moves, d0=400 landed factor 2.0847), so the gain
    // tapers below 1 there instead of over-asking; zoom-out keeps
    // gain >= 1 (the scale clamps at 1, so overshoot is safe for
    // the common slider-0 case and converge trims the rest).
    const gain = factor > 1 && gap > 0.5
        ? Math.max(0.85, 1 - 0.3 * (gap - 0.5))
        : 1 + 0.5 * Math.max(0, 1 - gap / 0.5);
    const ratio = 1 + (factor - 1) * gain;
    return Math.max(0.4, Math.min(2.8, ratio));
}
export async function gestureZoom(session, tab, target, ax, ay, opts = {}) {
    if (!session || session.closed || !tab)
        return;
    if (!Number.isFinite(target) || target <= 0)
        return;
    if (!Number.isFinite(ax) || !Number.isFinite(ay))
        return;
    if (!session.zoomGesture) {
        session.zoomGesture = { inFlight: false, pending: null };
    }
    const g = session.zoomGesture;
    // Row 71: a pinch-release correction is not a user zoom. It is
    // computed asynchronously after the release (baseline + settle
    // read), so a slider zoom the user sends right after releasing
    // can start first — the correction must then be dropped, not
    // queued behind the slider zoom to undo it when it lands.
    // User zooms bump zoomUserSeq; a correction carries the seq
    // from its release and is dropped if a user zoom came after.
    const correction = !!opts.correction;
    if (!correction)
        session.zoomUserSeq = (session.zoomUserSeq || 0) + 1;
    const userSeq = correction && Number.isFinite(opts.userSeq)
        ? opts.userSeq : (session.zoomUserSeq || 0);
    if (correction && userSeq !== (session.zoomUserSeq || 0))
        return;
    // Capture the latest target first: while a gesture is in flight
    // every zoom (slider or pinch) is kept as pending, even one whose
    // target equals the scale a read last confirmed — the in-flight
    // gesture may still move the scale, so dropping it here could
    // strand the page at the wrong zoom. A correction never
    // overwrites a queued user zoom.
    if (g.inFlight) {
        if (correction && g.pending && !g.pending.correction)
            return;
        // Row 69: stamp the queued zoom with the navigation generation
        // it belongs to — a drag's trailing zoom queued on the old page
        // must not fire after a navigation and re-zoom the new page.
        g.pending = {
            target, ax, ay, navSeq: session.navSeq || 0, correction, userSeq,
        };
        return;
    }
    // The scale to compute this gesture's factor from: the PREVIOUS
    // optimistic target (lastPageScale), not the last read. During a
    // drag the lightweight path below skips the scale read, so
    // confirmedScale is stale (pre-drag) — a factor relative to it
    // overshoots on zoom-in and undershoots on zoom-out. The
    // optimistic target is the best estimate of where the page is
    // (the multi-move pinch below lands nearly the full ratio, and
    // the end-of-drag converge loop corrects any residual with a
    // real read). Row 66's poisoning (factor relative to a scale
    // Chrome never had) is bounded the same way: a stale optimistic
    // value is corrected at landing, and a failed read reverts the
    // tracking below. There is deliberately NO "already there" early
    // return here: the base can be stale, and returning early on a
    // stale comparison would drop a zoom the page still needs — the
    // row-66 freeze shape. A ratio-1 pinch for a target we are
    // already at is a harmless no-op, so always attempting it is
    // safe.
    g.inFlight = true;
    if (session.zoomReadFailed) {
        // Row 71: the previous gesture's landing read failed, so the
        // tracking scale is stale (the gesture landed but its scale
        // was never confirmed). Re-read the true scale before
        // anchoring this gesture, or the pinch midpoint — computed
        // from the stale scale — drifts the centre. Only after a
        // failure, so the drag path stays read-free normally.
        session.zoomReadFailed = false;
        const fresh = await withTimeout(readPageScale(tab), GESTURE_READ_TIMEOUT_MS, null);
        if (Number.isFinite(fresh) && fresh > 0) {
            session.lastPageScale = fresh;
            session.confirmedScale = fresh;
        }
        if (session.closed) {
            g.inFlight = false;
            return;
        }
    }
    const prevScale = Number.isFinite(session.lastPageScale)
        && session.lastPageScale > 0
        ? session.lastPageScale
        : (Number.isFinite(session.confirmedScale)
            && session.confirmedScale > 0 ? session.confirmedScale : 1);
    const confirmed = Number.isFinite(session.confirmedScale)
        && session.confirmedScale > 0
        ? session.confirmedScale : prevScale;
    // Optimistic: keep the slider + coordinate division in sync while
    // the gesture is in flight. Only a display/tracking value — the
    // ratio above uses the previous scale, and a failed read reverts
    // this to the confirmed scale below.
    session.lastPageScale = target;
    let failed = false;
    try {
        // Send one real two-finger pinch with the given ratio (target /
        // scale-before) around the frame point (ax, ay). Two modes:
        // - Live finger pinch (session.pinch holds the two real fingers
        //   from the client's touchStart): move THOSE points (same ids)
        //   to the new distance — no new touchStart/touchEnd, so Chrome
        //   sees one continuous gesture. The points' current positions
        //   are kept on the pinch record and updated after each move.
        // - Standalone (slider zoom, release correction): no fingers
        //   down — a complete pinch: touchStart (fresh ids), moves,
        //   touchCancel.
        // Returns true when the dispatches were sent.
        //
        // COORDINATES (row 69, corrected): CDP touch points are CSS
        // pixels relative to the VISUAL viewport's corner — NOT page
        // coordinates. A frame point (ax, ay) maps to a CDP point
        // (ax/scale, ay/scale); Chrome adds the visual offset itself.
        // So the pinch is centred on (ax/scaleBefore, ay/scaleBefore)
        // with distances in visual-viewport CSS px, and the points are
        // clamped to the VISUAL viewport (1280/scale x 900/scale), not
        // the 1280x900 frame. Adding pageLeft/pageTop (the first row-69
        // attempt) sends a page coordinate that Chrome reads as
        // visual-viewport-relative — off-screen whenever the view is
        // panned, so the pinch anchors at the wrong place (the user's
        // "zoom goes top-left"). The live mode's stored points are
        // already CDP points (the client's touch handler divides by the
        // scale), so the same centred-on-(ax/scale) anchor applies.
        //
        // The anchor scale is PASSED IN (no read inside): the drag
        // path must not pay a CDP round-trip per gesture (row 70 lag).
        // Callers pass the best estimate (prevScale above).
        const sendTouchPinch = async (factor, px, py, scaleBefore, ratioOverride) => {
            if (!Number.isFinite(factor) || factor <= 0)
                return false;
            if (!Number.isFinite(scaleBefore) || scaleBefore <= 0) {
                scaleBefore = prevScale;
            }
            const anchorX = px / scaleBefore;
            const anchorY = py / scaleBefore;
            // The visual viewport in CSS px — the bounds the CDP points
            // must stay inside, so the pinch registers on-screen.
            const vp = tabViewport(tab);
            const vw = vp.width / scaleBefore;
            const vh = vp.height / scaleBefore;
            const live = session.pinch && Array.isArray(session.pinch.points)
                && session.pinch.points.length === 2;
            // Row 71: the standalone pinch over-requests the ratio
            // (pinchRatioFor) because Chrome undershoots small factors
            // into a dead zone; the converge loop passes an explicit
            // ratio when it needs a stronger push. The live finger
            // pinch never over-requests: it moves the user's real
            // fingers, and he confirmed that path works as-is.
            const ratio = live ? factor
                : (Number.isFinite(ratioOverride) && ratioOverride > 0
                    ? ratioOverride : pinchRatioFor(factor, target));
            const dispatch = (type, pts) => tab.cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts });
            try {
                if (live) {
                    const pts = session.pinch.points;
                    const curD = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 0;
                    if (curD <= 0)
                        return false;
                    const wantD = Math.max(TOUCH_PINCH_MIN_PX, Math.min(TOUCH_PINCH_MAX_PX, curD * ratio));
                    const dx = (pts[1].x - pts[0].x) / curD;
                    const dy = (pts[1].y - pts[0].y) / curD;
                    const moved = [
                        { x: anchorX - dx * wantD / 2, y: anchorY - dy * wantD / 2, id: pts[0].id },
                        { x: anchorX + dx * wantD / 2, y: anchorY + dy * wantD / 2, id: pts[1].id },
                    ];
                    await dispatch("touchMove", moved);
                    session.pinch.points = moved;
                    return true;
                }
                // Standalone (row 71): a complete pinch — touchStart,
                // TOUCH_PINCH_MOVES touchMoves interpolating the finger
                // distance geometrically, touchCancel — with the midpoint
                // FIXED in CDP coordinates at the anchor (see the
                // constants above for the live measurements: one short
                // move undershoots into a dead zone and stalls the
                // zoom-out; several moves with a large starting distance
                // land the ratio, and a fixed midpoint keeps the row-65
                // anchor). The start distance is as large as the room
                // around the anchor allows (more finger travel = less
                // dead zone), reduced for zoom-in so the END distance
                // also fits the room, and raised for a strong zoom-out
                // so the end distance stays above the minimum scaling
                // span.
                const room = Math.max(TOUCH_PINCH_MIN_PX, Math.min(anchorX, vw - anchorX) * 2);
                let d0 = Math.min(TOUCH_PINCH_START_PX, room);
                if (ratio > 1)
                    d0 = Math.min(d0, room / ratio);
                if (ratio < 1) {
                    d0 = Math.max(d0, Math.min(room, TOUCH_PINCH_MIN_PX / ratio));
                }
                const at = (d) => {
                    // Clamp the HALF-distance symmetrically around the
                    // anchor, not each point independently: clamping the
                    // points separately shifts the midpoint when one side
                    // hits the edge, while a symmetric half-distance keeps
                    // the midpoint exactly on the anchor.
                    const half = Math.max(0, Math.min(d / 2, anchorX, vw - anchorX));
                    const y = Math.max(0, Math.min(vh, anchorY));
                    return [
                        { x: anchorX - half, y, id: TOUCH_PINCH_IDS[0] },
                        { x: anchorX + half, y, id: TOUCH_PINCH_IDS[1] },
                    ];
                };
                await dispatch("touchStart", at(d0));
                for (let i = 1; i <= TOUCH_PINCH_MOVES; i++) {
                    await new Promise((r) => setTimeout(r, TOUCH_PINCH_STEP_MS));
                    if (session.closed)
                        return false;
                    // Fire-and-forget: the moves go over one CDP socket, so
                    // Chrome receives them in order; awaiting each reply
                    // would serialise the gesture behind the CDP round-trip
                    // (slow on a remote Chrome) for no ordering gain. The
                    // touchCancel below is awaited, so a dead socket still
                    // fails the gesture.
                    dispatch("touchMove", at(d0 * Math.pow(ratio, i / TOUCH_PINCH_MOVES)))
                        .catch(() => { });
                }
                // Row 70 (bug 2): end with touchCancel, NOT touchEnd. A
                // touchStart + touchEnd with barely-moved points is a TAP
                // in Chrome — during a drag each step's move is tiny, so
                // the slider pinch tapped whatever sat under the anchor
                // (the Gemini "Create" chip in the 71s video). touchCancel
                // ends the sequence without ever producing a tap, and the
                // zoom the moves already applied stays (live proof:
                // a raw pinch ending in touchCancel took Google 1.15 ->
                // 2.61 and back to 1.15).
                await dispatch("touchCancel", []);
                return true;
            }
            catch {
                return false;
            }
        };
        const sendGesture = (factor, scaleBefore, ratioOverride) => withTimeout(sendTouchPinch(factor, ax, ay, scaleBefore, ratioOverride), GESTURE_TIMEOUT_MS, false);
        const readScale = () => withTimeout(readPageScale(tab), GESTURE_READ_TIMEOUT_MS, null);
        // Read the scale AFTER a gesture, waiting for it to settle.
        // A read immediately after the gesture can return the stale
        // pre-gesture scale (the compositor has not landed it yet). If
        // the first read is already at the target, trust it (fast path,
        // no delay). If it is far from the target, it may be stale OR
        // the gesture may have undershot — wait one settle beat and
        // re-read once, so the caller uses the true settled scale
        // either way. A failed read (null) is returned as-is; the
        // caller handles it.
        const readSettledScale = async (targetScale) => {
            const first = await readScale();
            if (!Number.isFinite(first) || first <= 0)
                return first;
            if (Math.abs(first - targetScale) / targetScale <= GESTURE_CORRECTION_TOLERANCE)
                return first;
            await new Promise((r) => setTimeout(r, GESTURE_SETTLE_MS));
            const second = await readScale();
            return Number.isFinite(second) && second > 0 ? second : first;
        };
        if (session.closed)
            return;
        if (!(await sendGesture(target / prevScale, prevScale)))
            failed = true;
        if (session.closed)
            return;
        // Row 70 (bug 3, lag): the DRAG path is lightweight. If more
        // zoom messages arrived while this gesture ran (g.pending is
        // set), the drag is still going — skip the scale read, the
        // settle wait and the correction entirely and go straight to
        // the next pending target. Each drag step then costs only the
        // pinch dispatches (no CDP round-trips, no 120ms wait), so the
        // page tracks the slider at ~10 gestures/sec instead of
        // ~3-5, and the lag / steppiness goes away. The slider shows
        // the optimistic target meanwhile (set above). Accuracy is
        // recovered at the end of the drag (no pending) by the settle
        // read + converge loop below, and by the 3s reconciler — the
        // same safety net as before.
        if (g.pending) {
            // Mid-drag: nothing more to do here. The pending target is
            // honoured after this call (below); the optimistic
            // lastPageScale already shows the newest target.
        }
        else {
            // End of drag (or a single zoom): land exactly. Read the
            // settled scale, then converge: repeat the correction,
            // each time from a fresh read, until within tolerance or
            // the attempt cap is spent. One correction is not enough
            // when a pinch undershoots (live: a 0.85 ratio moves the
            // scale by only ~0.97); the loop closes the gap.
            let actual = await readSettledScale(target);
            if (Number.isFinite(actual) && actual > 0) {
                session.confirmedScale = actual;
                session.lastPageScale = actual;
            }
            else {
                // The read failed: the optimistic target is unproven —
                // revert to the last confirmed scale so the next factor
                // and the touch division both use a scale Chrome
                // actually had, not a guess. But the gesture itself
                // landed, so the confirmed scale is now stale too: mark
                // it, and the next gesture re-reads the true scale
                // before anchoring (row 71 — anchoring from the stale
                // scale drifts the centre).
                session.lastPageScale = confirmed;
                session.zoomReadFailed = true;
                failed = true;
                actual = confirmed;
            }
            // Row 69 bail-out: if the scale did not move at all AND is
            // still far from the target, this target is not landing.
            // Count consecutive no-progress attempts at the same
            // target; once it hits the cap, stop retrying it — a zoom
            // that cannot land must not spin the gesture + settle +
            // correction loop forever and saturate the shared CDP
            // connection (the lag / low frame rate). The true scale is
            // broadcast below, so the slider still agrees with the
            // page. Any movement resets it.
            const moved = Math.abs(actual - prevScale) > 0.001;
            let farFromTarget = Math.abs(actual - target) / target
                > GESTURE_CORRECTION_TOLERANCE;
            if (!moved && farFromTarget) {
                const np = session.zoomNoProgress;
                if (np && np.target === target)
                    np.count += 1;
                else
                    session.zoomNoProgress = { target, count: 1 };
                if (session.zoomNoProgress.count >= ZOOM_NO_PROGRESS_MAX) {
                    failed = true;
                    if (g.pending && g.pending.target === target)
                        g.pending = null;
                    session.zoomNoProgress = null;
                }
            }
            else {
                session.zoomNoProgress = null;
            }
            // Converge (row 71): while still far from the target (and
            // the gesture + read succeeded), close the gap with
            // correction pinches at the same anchor, each relative to
            // the scale just read. The requested ratio over-asks
            // (pinchRatioFor) and is pushed at least
            // ZOOM_CONVERGE_MIN_PUSH outside 1, because a ratio near 1
            // lands in Chrome's dead zone and does not move the scale
            // at all (live: 0.87 from scale 1.13 at d0=200 moved it by
            // 0) — that is what stranded the row-70 zoom-out at slider
            // 11-13. For target 1.0 the ratio is at most 0.70 and the
            // scale clamps at 1, so it always lands. If a correction
            // overshoots to the other side of the target, the push
            // halves, so the loop converges instead of oscillating
            // around an intermediate target; if a correction does not
            // move the scale at all, the push doubles once before
            // giving up, so a dead-zone hit cannot strand the zoom.
            let pushScale = 1;
            let prevErr = actual - target;
            // Best-error stop: small corrections near the target are
            // noisy on real Chrome (live: ratio 1.04 moved the scale by
            // 0.0006, ratio 1.08 jumped it 5%), so the loop can bounce
            // around the tolerance band. If two moved corrections in a
            // row fail to beat the best error so far, stop and broadcast
            // the true scale (slider and page agree) instead of
            // creeping for seconds after release.
            let bestErr = Math.abs(prevErr);
            let staleCorrections = 0;
            for (let i = 0; i < ZOOM_CONVERGE_MAX && !failed && farFromTarget; i++) {
                if (session.closed)
                    return;
                // A newer target queued while converging wins: stop
                // correcting toward the old one and let it run.
                if (g.pending)
                    break;
                const factor = target / actual;
                // pushScale scales the whole over-request, not just the
                // minimum push: after an overshoot the next correction
                // asks for less than the compensated ratio, so the loop
                // settles instead of bouncing across the target.
                let ratio = 1 + (pinchRatioFor(factor, target) - 1) * pushScale;
                // The minimum push shrinks quadratically after an
                // overshoot: once a correction has flipped the error
                // sign, the dead zone is clearly not the problem, and a
                // full push would bounce across the target again. If the
                // gentler push lands in the dead zone after all, the
                // no-move doubling below restores it.
                const minPush = Math.min(0.12, ZOOM_CONVERGE_MIN_PUSH * pushScale * pushScale);
                if (Math.abs(ratio - 1) < minPush) {
                    ratio = 1 + Math.sign(factor - 1) * minPush;
                }
                // A doubled push must not turn a small correction into a
                // huge one that slams past the target (or into the 1.0
                // clamp) — cap the correction ratio itself.
                ratio = Math.max(0.6, Math.min(1.6, ratio));
                if (!(await sendGesture(factor, actual, ratio))) {
                    failed = true;
                    break;
                }
                if (session.closed)
                    return;
                const corrected = await readSettledScale(target);
                if (Number.isFinite(corrected) && corrected > 0) {
                    const moved2 = Math.abs(corrected - actual) > 0.001;
                    // How much of the remaining gap this correction closed.
                    // A correction that closes under a quarter of it landed
                    // in/near the dead zone (live: ratio 1.04 moved the
                    // scale by 0.0006) — creeping like that exhausts the
                    // correction cap far from the target, so it counts as
                    // no progress and the push doubles below.
                    const gapBefore = Math.abs(target - actual);
                    const closedFrac = gapBefore > 0
                        ? Math.abs(corrected - actual) / gapBefore : 1;
                    session.confirmedScale = corrected;
                    session.lastPageScale = corrected;
                    actual = corrected;
                    farFromTarget = Math.abs(actual - target) / target
                        > GESTURE_CORRECTION_TOLERANCE;
                    const err = actual - target;
                    if (farFromTarget && Math.sign(err) !== Math.sign(prevErr)
                        && prevErr !== 0) {
                        pushScale *= 0.5; // overshot: push gentler next time
                    }
                    prevErr = err;
                    if (moved2 && farFromTarget) {
                        if (Math.abs(err) < bestErr) {
                            bestErr = Math.abs(err);
                            staleCorrections = 0;
                        }
                        else if (++staleCorrections >= 2) {
                            break; // bouncing around the band: rest here
                        }
                    }
                    if (farFromTarget && closedFrac < 0.25) {
                        if (pushScale < 2) {
                            pushScale *= 2; // dead zone: push harder
                        }
                        else if (!moved2) {
                            // Still not moving at double push: a genuine
                            // failure — stop so the loop cannot spin the CDP
                            // connection. The true scale is broadcast below.
                            failed = true;
                            break;
                        }
                    }
                }
                else {
                    session.lastPageScale = actual;
                    session.zoomReadFailed = true;
                    failed = true;
                    break;
                }
            }
        }
    }
    finally {
        // ALWAYS cleared — exception, early return, timeout, session
        // close. A stuck inFlight used to swallow every later zoom.
        g.inFlight = false;
    }
    if (failed) {
        // A gesture that did not land (or a read that never came back)
        // may have left Chrome's touch state stuck (a phantom finger),
        // which takes touch down with the zoom. Clear it the way the
        // reconnect freeze-recovery does: one empty touchCancel. The
        // pinch record goes with it (row 69): the fingers are no longer
        // down in Chrome, so a later zoom must start a fresh standalone
        // pinch — if the record stayed, the next zoom would move the
        // cancelled fingers (live mode) and Chrome would ignore it,
        // stranding the zoom after a freeze.
        session.pinch = null;
        try {
            await tab.cdp.send("Input.dispatchTouchEvent", {
                type: "touchCancel", touchPoints: [],
            });
        }
        catch { /* best-effort */ }
    }
    const pending = g.pending;
    g.pending = null;
    const scaleState = JSON.stringify({ type: "state", pageScale: session.lastPageScale });
    for (const viewer of session.viewers) {
        if (viewer.readyState === WebSocket.OPEN)
            viewer.send(scaleState);
    }
    // Always honour the pending target (row 66): do NOT skip it when
    // it equals the confirmed scale — the confirmed scale can be stale
    // (a failed read leaves it at the previous value), and skipping
    // would strand the page at the wrong zoom. A factor-1 gesture for
    // a target we are already at is a harmless no-op. EXCEPT a pending
    // zoom queued before a navigation (row 69): its target belongs to
    // the old page, and running it now would re-zoom the new page —
    // drop it (the navigation handler already cleared pending, but a
    // pending queued just before the navigation can be dequeued here
    // after it, so check the generation too).
    if (pending && Number.isFinite(pending.target) && pending.target > 0
        && (pending.navSeq === undefined
            || pending.navSeq === (session.navSeq || 0))) {
        void gestureZoom(session, tab, pending.target, pending.ax, pending.ay, { correction: !!pending.correction, userSeq: pending.userSeq });
    }
}
// the finger distance AND on the starting scale: from scale 1,
// f(1.5) = 1.15 at d0=100, 1.30 at d0=200, 1.36 at d0=300; from
// scale 2 the same ratios land 5-13% higher again. No constant
// correction factor can cover that, so the final scale is always set
// directly with Emulation.setPageScaleFactor (verified exact on
// real Chrome: 1.5 -> 1.5) — whenever the gesture-start baseline
// was actually read. Only when the baseline read failed (so `from`
// is the last known scale, possibly stale) does the old >5% rule
// apply: a clear error is corrected, a small one is left alone
// rather than setting a scale we are not sure about.
export async function correctPinchScale(session, tab, pinch, ratio, userSeq) {
    // Row 71: if the user zooms again after this release, their
    // zoom wins and this correction is dropped (see gestureZoom).
    // userSeq is captured when the release message arrives, before
    // any await, so a zoom sent right after the release is always
    // seen as newer.
    if (!Number.isFinite(userSeq))
        userSeq = session.zoomUserSeq || 0;
    const baseline = await Promise.race([
        pinch.baseline,
        sleep(500).then(() => null),
    ]);
    const baselineRead = baseline !== null && baseline !== undefined;
    const from = baselineRead ? baseline : pinch.fallback;
    if (!Number.isFinite(from) || from <= 0)
        return;
    const expected = from * ratio;
    if (!Number.isFinite(expected) || expected <= 0)
        return;
    const clamped = Math.max(1, expected);
    // The move takes a moment to land: read after a beat.
    await sleep(150);
    if (session.closed)
        return;
    if ((session.zoomUserSeq || 0) !== userSeq)
        return;
    const actual = await readPageScale(tab);
    if (actual === null)
        return;
    if ((session.zoomUserSeq || 0) !== userSeq)
        return;
    const needsSet = baselineRead
        || Math.abs(actual - clamped) / clamped > 0.05;
    if (needsSet) {
        // Row 69: correct with a real two-finger touch pinch (see
        // gestureZoom), not a bare setPageScaleFactor — the set anchors
        // at the scroll offset (top-left) and would undo the gesture's
        // anchor work, and not a synthesised pinch gesture either: the
        // synthetic pinch cannot zoom out on real Chrome (row 69). The
        // real-touch pinch keeps the fingers' midpoint (or the centre,
        // when no midpoint was ever sent) fixed while it lands the
        // scale. The gesture's ratio is relative to the scale Chrome
        // actually reached (just read), not to lastPageScale — a replay
        // move already changed the scale without updating
        // lastPageScale — so sync both the tracking scale and the
        // confirmed scale to the read scale first (row 66:
        // gestureZoom's ratio uses the confirmed one).
        const vp = tabViewport(tab);
        const ax = Number.isFinite(pinch.midX) ? pinch.midX : vp.width / 2;
        const ay = Number.isFinite(pinch.midY) ? pinch.midY : vp.height / 2;
        session.lastPageScale = actual;
        session.confirmedScale = actual;
        await gestureZoom(session, tab, clamped, ax, ay, { correction: true, userSeq });
    }
    else {
        session.lastPageScale = actual;
        session.confirmedScale = actual;
    }
}
