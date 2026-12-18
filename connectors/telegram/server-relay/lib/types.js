// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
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
export {};
