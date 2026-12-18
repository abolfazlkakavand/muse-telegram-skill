// Minimal local types for the `ws` package (language-exec stage
// 13). The package ships no declarations and this stage adds no
// new dependency, so only the slice the relay actually uses is
// declared here — enough for noImplicitAny to stay on. This is a
// type-only file: it emits nothing and changes no runtime code.
declare module "ws" {
  import type http from "node:http";
  import type https from "node:https";
  import type { RelayRequest } from "./types.js";

  export class WebSocket {
    static OPEN: number;
    readyState: number;
    bufferedAmount: number;
    constructor(url: string,
      options?: { maxPayload?: number; lookup?: unknown });
    on(event: string, fn: (...args: any[]) => void): this;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    ping(): void;
    terminate(): void;
    // The relay hangs its own fields off viewer sockets
    // (isAlive, sessionId, pendingInit, initTimer).
    [key: string]: any;
  }

  export class WebSocketServer {
    clients: Set<WebSocket>;
    constructor(options: {
      server: http.Server | https.Server;
      path: string;
      maxPayload: number;
    });
    on(event: "connection",
      fn: (ws: WebSocket, req: RelayRequest) => void): this;
    on(event: string, fn: (...args: any[]) => void): this;
  }

  export default WebSocket;
}
