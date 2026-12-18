// Relay core types (language-exec stage 13): the shared shapes that
// cross module boundaries — a session, its tabs, a viewer socket and
// the CDP client. Type-only: this module emits no runtime behaviour
// beyond an empty export, and nothing here validates input. Runtime
// validation stays exactly where it was (auth/SSRF/input checks);
// these interfaces only let the compiler catch a renamed field or a
// wrong argument at a module boundary.
//
// Honest gradual-typing note: CDP replies and viewer messages are
// untyped protocol JSON, so their payloads stay `any` at the point
// of use (every field is still checked by the existing runtime
// code), and Session/Tab keep an index signature for the many
// ad-hoc fields the zoom/screencast/keyboard code hangs off them.
// The `ws` package ships no types and no new dependency is added in
// this stage: ws-types.d.ts declares the slice we use, and
// ViewerSocket is that same slice for session/viewer boundaries.

export type CdpParams = Record<string, unknown>;

// One CDP connection: a target socket, a browser socket, or a
// flattened child session multiplexed over a parent (see cdp.ts).
export interface CdpLike {
  send(method: string, params?: CdpParams): Promise<any>;
  on(method: string, fn: (params: any) => void): void;
  connect(): Promise<void>;
  attachSession(sessionId: string): CdpLike;
  detachSession(sessionId: string): void;
  close(): void;
  onClose: (() => void) | null;
  // The underlying socket (null on a flattened child); only its
  // readyState is ever read outside cdp.ts.
  ws?: any;
}

// The slice of a `ws` socket the relay uses for a WebApp viewer.
export interface ViewerSocket {
  readyState: number;
  bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  ping(): void;
  terminate(): void;
  isAlive?: boolean;
  sessionId?: string;
  [key: string]: any;
}

// One browser tab. `cdp` drives it; url/title mirror the page;
// viewportWidth/Height are the measured size when it differs from
// the standard viewport (see config.tabViewport).
export interface Tab {
  id: string;
  cdp: CdpLike;
  url: string;
  title: string;
  viewportWidth?: number;
  viewportHeight?: number;
  screencastOn?: boolean;
  screencastPaused?: boolean;
  remoteSessionId?: string;
  [key: string]: any;
}

export interface RemoteSessionInfo {
  cdpUrl: string;
  browserCdp: CdpLike | null;
}

// One viewer session. The url/title/cdp/targetId fields mirror the
// active tab so the driving code can treat the session as its page.
export interface Session {
  id: string;
  token: string;
  tokenIssuedAt: number;
  tabs: Tab[];
  activeTabId: string | null;
  targetId: string | null;
  cdp: CdpLike | null;
  control: string;
  createdAt: number;
  lastSeen: number;
  lastInputAt: number;
  viewers: Set<ViewerSocket>;
  url: string;
  title: string;
  remote: RemoteSessionInfo | null;
  browserCdp?: CdpLike | null;
  closed: boolean;
  lastPageScale: number;
  confirmedScale: number;
  [key: string]: any;
}

// A viewer input message after JSON.parse. Every field is validated
// by the handler that reads it; this only names the envelope.
export interface ViewerMessage {
  type?: string;
  [key: string]: any;
}

// An HTTP request as the relay sees it: the socket may be a TLS
// socket (direct-TLS mode), which is how `encrypted` appears.
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
export type RelayRequest = IncomingMessage & {
  socket: Socket & { encrypted?: boolean };
};

// Errors that carry an HTTP status for the API layer to answer with.
export interface StatusError extends Error {
  status?: number;
}

export interface CreateSessionOptions {
  cdpUrl?: string | null;
  [key: string]: any;
}
