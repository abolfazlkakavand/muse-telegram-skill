// Minimal fake Chrome for relay tests: a DevTools HTTP endpoint plus a
// CDP WebSocket per target. It mimics Chrome 158 where it matters:
// PUT /json/new answers 200 but IGNORES the URL in the body and always
// opens about:blank, so a relay that trusts the PUT body creates a
// blank tab. The fake answers Page.navigate, Runtime.evaluate and the
// screencast/input methods the relay uses, and records every CDP call
// for assertions. Needs no real Chrome.
import http from "node:http";
import crypto from "node:crypto";
import { WebSocketServer } from "ws";

function titleFor(url) {
  if (url === "https://example.com") return "Example Domain";
  if (url === "https://www.google.com") return "Google";
  return url || "";
}

export async function startFakeChrome(opts = {}) {
  const targets = new Map();
  const calls = []; // {target, method, params} in arrival order
  const navigations = []; // URLs passed to Page.navigate, in order
  const touchEvents = []; // Input.dispatchTouchEvent params, in order
  let startScreencastCalls = 0;
  let stopScreencastCalls = 0;
  let failNextNavigate = false;
  let activeElementIsTextField = false;

  const wss = new WebSocketServer({ noServer: true });

  function handleCdpMessage(target, raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const { id, method, params } = msg;
    calls.push({ target: target.id, method, params: params || {} });
    let result = {};
    if (method === "Page.navigate") {
      navigations.push(params.url);
      if (failNextNavigate) {
        // The first navigation lands nowhere: the tab stays blank.
        failNextNavigate = false;
      } else {
        target.url = params.url;
        target.title = titleFor(params.url);
      }
    } else if (method === "Runtime.evaluate") {
      const expr = (params && params.expression) || "";
      if (expr.includes("activeElement")) {
        result = { result: { value: activeElementIsTextField } };
      } else {
        result = { result: { value: { url: target.url, title: target.title } } };
      }
    } else if (method === "Page.startScreencast") {
      startScreencastCalls++;
      target.screencastOn = true;
      if (opts.emitFrames) {
        setTimeout(() => emitFrame(target.id), 50);
      }
    } else if (method === "Page.stopScreencast") {
      stopScreencastCalls++;
      target.screencastOn = false;
    } else if (method === "Input.dispatchTouchEvent") {
      touchEvents.push({ type: params.type, touchPoints: params.touchPoints });
    } else if (method === "Page.captureScreenshot") {
      result = { data: "AAAA" };
    }
    if (id !== undefined && target.ws && target.ws.readyState === 1) {
      target.ws.send(JSON.stringify({ id, result }));
    }
  }

  function emitFrame(targetId) {
    const target = targets.get(targetId);
    if (!target || !target.ws || target.ws.readyState !== 1) return;
    target.ws.send(JSON.stringify({
      method: "Page.screencastFrame",
      params: { sessionId: "fake-session", data: "AAAA" },
    }));
  }

  function emitFrameToAll() {
    for (const target of targets.values()) {
      if (target.screencastOn) emitFrame(target.id);
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ Browser: "FakeChrome/158.0" }));
      return;
    }
    if (req.method === "PUT" && url.pathname === "/json/new") {
      // Drain the body, then ignore it: like Chrome 158, the URL in
      // the PUT body does not reach the new tab.
      req.resume();
      req.on("end", () => {
        const id = crypto.randomUUID();
        targets.set(id, {
          id, url: "about:blank", title: "", ws: null, screencastOn: false,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id,
          type: "page",
          url: "about:blank",
          webSocketDebuggerUrl:
            `ws://127.0.0.1:${server.address().port}/devtools/page/${id}`,
        }));
      });
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/json/close/")) {
      const id = url.pathname.replace("/json/close/", "");
      targets.delete(id);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const m = url.pathname.match(/^\/devtools\/page\/(.+)$/);
    if (!m || !targets.has(m[1])) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const target = targets.get(m[1]);
      target.ws = ws;
      ws.on("message", (raw) => handleCdpMessage(target, raw));
      ws.on("close", () => { if (target.ws === ws) target.ws = null; });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  return {
    port,
    calls,
    navigations,
    touchEvents,
    get startScreencastCalls() { return startScreencastCalls; },
    get stopScreencastCalls() { return stopScreencastCalls; },
    get targets() { return targets; },
    armFailNextNavigate() { failNextNavigate = true; },
    setActiveElementIsTextField(v) { activeElementIsTextField = Boolean(v); },
    emitFrame,
    emitFrameToAll,
    async close() {
      for (const target of targets.values()) {
        try { target.ws && target.ws.close(); } catch { /* ignore */ }
      }
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
